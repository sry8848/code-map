import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeBlockDigest } from "../dist/graph/block-source.js";
import { DatabaseSync } from "node:sqlite";
import { MethodGraphStore, resolveDefaultDbPath } from "../dist/storage/sqlite-store.js";

test("Step 2 unit: creates .code-map/.gitignore, preserves AI cache across full rebuilds, and rolls back on failure", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "codemap-step2-"));
  const dbPath = resolveDefaultDbPath(projectDir);
  const store = new MethodGraphStore(dbPath);

  try {
    const gitignorePath = join(projectDir, ".code-map", ".gitignore");
    assert.ok(existsSync(gitignorePath));
    assert.equal(readFileSync(gitignorePath, "utf8"), "*\n");

    const sampleGraphV1 = {
      blocks: [
        {
          kind: "method",
          blockId: "demo/OrderService#place().",
          name: "place",
          filePath: "src/main/java/demo/OrderService.java",
          ranges: [{ startLine: 2, startCol: 2, endLine: 2, endCol: 26 }],
          signature: "String place(String sku)",
          hasBody: false,
          digest: "decl",
        },
        {
          kind: "method",
          blockId: "demo/OrderServiceImpl#place().",
          name: "place",
          filePath: "src/main/java/demo/OrderServiceImpl.java",
          ranges: [{ startLine: 5, startCol: 2, endLine: 9, endCol: 3 }],
          signature: "public String place(String sku)",
          hasBody: true,
          digest: "digest-place-v1",
        },
      ],
      callEdges: [],
      implEdges: [
        {
          baseMethodId: "demo/OrderService#place().",
          implMethodId: "demo/OrderServiceImpl#place().",
        },
      ],
      skippedMissingFiles: [],
    };

    store.rebuildStaticGraph(sampleGraphV1);
    const explanation = { meaning: "下单主逻辑", steps: [] };
    store.saveExplanation(sampleGraphV1.blocks[1], explanation);

    assert.deepEqual(store.getStats(), {
      blocks: 2,
      callEdges: 0,
      implEdges: 1,
      explanations: 1,
    });

    // 全量刷新静态底图（只剩 1 个方法且行号平移），AI 缓存必须保留
    store.rebuildStaticGraph({
      blocks: [
        {
          ...sampleGraphV1.blocks[1],
          ranges: [{ startLine: 25, startCol: 2, endLine: 29, endCol: 3 }],
        },
      ],
      callEdges: [],
      implEdges: [],
      skippedMissingFiles: [],
    });

    assert.deepEqual(store.getStats(), {
      blocks: 1,
      callEdges: 0,
      implEdges: 0,
      explanations: 1,
    });
    assert.deepEqual(store.getExplanation(store.getBlockById(sampleGraphV1.blocks[1].blockId)), explanation);

    // 主键冲突异常自动回滚
    assert.throws(() => {
      store.rebuildStaticGraph({
        blocks: [sampleGraphV1.blocks[0], sampleGraphV1.blocks[0]],
        callEdges: [],
        implEdges: [],
        skippedMissingFiles: [],
      });
    });
    assert.equal(store.getStats().blocks, 1);
  } finally {
    store.close();
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("顶层片段独立平移时复用解释，源码、调用目标或块身份变化时不复用", (t) => {
  const store = new MethodGraphStore(":memory:");
  t.after(() => store.close());
  const blockId = "app.ts";
  const sources = ["init();", "start();"];
  const edge = {
    callerBlockId: blockId, calleeBlockId: "start", edgeIndex: 0,
    rangeIndex: 1, relLine: 0, line: 9, startCol: 0, endCol: 5,
  };
  const block = {
    kind: "code", blockId, filePath: "app.ts", name: "启动",
    ranges: [
      { startLine: 0, startCol: 0, endLine: 0, endCol: 7 },
      { startLine: 9, startCol: 0, endLine: 9, endCol: 8 },
    ],
    digest: computeBlockDigest(blockId, sources, [edge]),
  };
  const graph = { blocks: [block], callEdges: [edge], implEdges: [], skippedMissingFiles: [] };
  store.rebuildStaticGraph(graph);
  const steps = [
    { text: "初始化", tone: "normal", startLine: 1, endLine: 1 },
    { text: "启动", tone: "normal", startLine: 10, endLine: 10 },
  ];
  store.saveExplanation(block, { meaning: "启动应用", steps });
  assert.throws(() => store.saveExplanation(block, { steps: [{ startLine: 1, endLine: 10 }] }), RangeError);

  const movedEdge = { ...edge, line: 109 };
  const moved = {
    ...block,
    ranges: [block.ranges[0], { ...block.ranges[1], startLine: 109, endLine: 109 }],
    digest: computeBlockDigest(blockId, sources, [movedEdge]),
  };
  store.rebuildStaticGraph({ ...graph, blocks: [moved], callEdges: [movedEdge] });
  const current = store.getBlockById(blockId);
  assert.equal(current.cached, true);
  assert.equal(current.kind, "code");
  assert.deepEqual(store.getOutgoingCalls(blockId), [movedEdge]);
  assert.deepEqual(store.getExplanation(current).steps, [steps[0], { ...steps[1], startLine: 110, endLine: 110 }]);

  assert.notEqual(computeBlockDigest("other.ts", sources, [edge]), block.digest);
  assert.notEqual(computeBlockDigest(blockId, sources, [{ ...edge, calleeBlockId: "other" }]), block.digest);
  const changed = { ...block, digest: computeBlockDigest(blockId, ["setup();", "start();"], [edge]) };
  store.rebuildStaticGraph({ ...graph, blocks: [changed] });
  assert.equal(store.getBlockById(blockId).cached, false);
  assert.equal(store.getExplanation(changed), null);
});

test("新库使用独立路径，指定旧库时保留原表和内容", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(resolveDefaultDbPath(root), join(root, ".code-map", "blocks.sqlite"));
  const path = join(root, "graph.sqlite");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE methods (name TEXT); INSERT INTO methods VALUES ('run');");
  old.close();
  const before = readFileSync(path);
  assert.throws(() => new MethodGraphStore(path), /Legacy/);
  assert.deepEqual(readFileSync(path), before);
});

test("Drizzle 直接读写原有 blocks.sqlite，保留布尔值和分段 JSON", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-drizzle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "blocks.sqlite");

  // 1. 用原生驱动写入改造前的存储格式。
  const original = new DatabaseSync(path);
  original.exec(`CREATE TABLE blocks (
    block_id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, file_path TEXT NOT NULL,
    ranges_json TEXT NOT NULL, signature TEXT, has_body INTEGER, digest TEXT NOT NULL, explanation_json TEXT
  )`);
  const ranges = [{ startLine: 9, startCol: 0, endLine: 9, endCol: 12 }];
  const step = { text: "查询", tone: "normal", rangeIndex: 0, startOffset: 0, endOffset: 0 };
  original.prepare("INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "query", "method", "query", "Repo.java", JSON.stringify(ranges), "int query();", 0, "v1",
    JSON.stringify({ meaning: "查询", steps: [step] }),
  );
  original.close();

  // 2. 验证旧解释可以直接读取，更新后仍使用同一份 JSON 格式。
  const store = new MethodGraphStore(path);
  try {
    const block = store.getBlockById("query");
    assert.equal(block.hasBody, false);
    assert.deepEqual(block.ranges, ranges);
    const explanation = store.getExplanation(block);
    assert.equal(explanation.steps[0].startLine, 10);
    store.saveExplanation(block, { ...explanation, meaning: "查询订单" });
  } finally {
    store.close();
  }
  const reopened = new DatabaseSync(path, { readOnly: true });

  const row = reopened.prepare("SELECT explanation_json FROM blocks").get();
  reopened.close();
  assert.deepEqual(JSON.parse(row.explanation_json), { meaning: "查询订单", steps: [step] });
});
