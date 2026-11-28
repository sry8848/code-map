import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractMethodGraph } from "../dist/analyzers/java/scip-extractor.js";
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
      methods: [
        {
          methodId: "demo/OrderService#place().",
          name: "place",
          filePath: "src/main/java/demo/OrderService.java",
          range: { startLine: 2, startCol: 2, endLine: 2, endCol: 26 },
          signature: "String place(String sku)",
          hasBody: false,
          digest: null,
        },
        {
          methodId: "demo/OrderServiceImpl#place().",
          name: "place",
          filePath: "src/main/java/demo/OrderServiceImpl.java",
          range: { startLine: 5, startCol: 2, endLine: 9, endCol: 3 },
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
    const cachedJson = JSON.stringify({ meaning: "下单主逻辑" });
    store.saveExplanation("digest-place-v1", cachedJson);

    assert.deepEqual(store.getStats(), {
      methods: 2,
      callEdges: 0,
      implEdges: 1,
      explanations: 1,
    });

    // 全量刷新静态底图（只剩 1 个方法且行号平移），AI 缓存必须保留
    store.rebuildStaticGraph({
      methods: [
        {
          ...sampleGraphV1.methods[1],
          range: { startLine: 25, startCol: 2, endLine: 29, endCol: 3 },
        },
      ],
      callEdges: [],
      implEdges: [],
      skippedMissingFiles: [],
    });

    assert.deepEqual(store.getStats(), {
      methods: 1,
      callEdges: 0,
      implEdges: 0,
      explanations: 1,
    });
    assert.equal(store.getExplanation("digest-place-v1"), cachedJson);

    // 主键冲突异常自动回滚
    assert.throws(() => {
      store.rebuildStaticGraph({
        methods: [sampleGraphV1.methods[0], sampleGraphV1.methods[0]],
        callEdges: [],
        implEdges: [],
        skippedMissingFiles: [],
      });
    });
    assert.equal(store.getStats().methods, 1);
  } finally {
    store.close();
    rmSync(projectDir, { recursive: true, force: true });
  }
});
