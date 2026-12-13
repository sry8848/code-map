import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computeBlockDigest } from "../dist/graph/block-source.js";
import { ExplainService } from "../dist/explain/explain-service.js";
import { MethodGraphStore } from "../dist/storage/sqlite-store.js";

function setupFixture() {
  const dir = mkdtempSync(join(tmpdir(), "codemap-step7-"));
  const ctrlPath = "src/main/java/demo/OrderController.java";
  const mapperPath = "src/main/java/demo/OrderMapper.java";

  const ctrlSource = [
    "package demo;",
    "public class OrderController {",
    "  public OrderVO create(String sku) {",
    "    validate(sku);",
    "    return mapper.selectBySku(sku);",
    "  }",
    "  private void validate(String sku) {",
    "    if (sku == null) throw new IllegalArgumentException();",
    "  }",
    "}",
  ].join("\n");

  const mapperSource = [
    "package demo;",
    "public interface OrderMapper {",
    "  OrderVO selectBySku(String sku);",
    "}",
  ].join("\n");

  for (const [rel, text] of [
    [ctrlPath, ctrlSource],
    [mapperPath, mapperSource],
  ]) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
  }

  const createBody = [
    "  public OrderVO create(String sku) {",
    "    validate(sku);",
    "    return mapper.selectBySku(sku);",
    "  }",
  ].join("\n");
  const validateBody = [
    "  private void validate(String sku) {",
    "    if (sku == null) throw new IllegalArgumentException();",
    "  }",
  ].join("\n");
  const selectDecl = "  OrderVO selectBySku(String sku);";

  const idCreate = "scip-java maven demo 1.0 demo/OrderController#create().";
  const idValidate = "scip-java maven demo 1.0 demo/OrderController#validate().";
  const idSelect = "scip-java maven demo 1.0 demo/OrderMapper#selectBySku().";

  const createCalls = [
    {
      callerBlockId: idCreate,
      edgeIndex: 0,
      calleeBlockId: idValidate,
      rangeIndex: 0, relLine: 1,
      line: 3,
      startCol: 4,
      endCol: 12,
    },
    {
      callerBlockId: idCreate,
      edgeIndex: 1,
      calleeBlockId: idSelect,
      rangeIndex: 0, relLine: 2,
      line: 4,
      startCol: 18,
      endCol: 29,
    },
  ];

  const digestCreate = computeBlockDigest(idCreate, [createBody], createCalls);
  const digestValidate = computeBlockDigest(idValidate, [validateBody], []);
  const digestSelect = computeBlockDigest(idSelect, [selectDecl], []);

  const store = new MethodGraphStore(":memory:");
  store.rebuildStaticGraph({
    blocks: [
      {
        kind: "method",
        blockId: idCreate,
        name: "create",
        filePath: ctrlPath,
        ranges: [{ startLine: 2, startCol: 0, endLine: 5, endCol: 3 }],
        signature: "public OrderVO create(String sku)",
        hasBody: true,
        digest: digestCreate,
      },
      {
        kind: "method",
        blockId: idValidate,
        name: "validate",
        filePath: ctrlPath,
        ranges: [{ startLine: 6, startCol: 0, endLine: 8, endCol: 3 }],
        signature: "private void validate(String sku)",
        hasBody: true,
        digest: digestValidate,
      },
      {
        kind: "method",
        blockId: idSelect,
        name: "selectBySku",
        filePath: mapperPath,
        ranges: [{ startLine: 2, startCol: 0, endLine: 2, endCol: 34 }],
        signature: "OrderVO selectBySku(String sku)",
        hasBody: false,
        digest: digestSelect,
      },
    ],
    callEdges: createCalls,
    implEdges: [],
    skippedMissingFiles: [],
  });

  return {
    dir,
    ctrlPath,
    mapperPath,
    store,
    idCreate,
    idValidate,
    idSelect,
    digestCreate,
    digestValidate,
    digestSelect,
  };
}

test("Stage 2 unit: prepare splits pending/cached (returning full original explanation), supports force & deduplication", () => {
  const fx = setupFixture();
  try {
    const svc = new ExplainService(fx.store, fx.dir);

    // 1. 初始状态全部未缓存，重复传入的选择器自动去重
    const prep1 = svc.prepare([
      "OrderController#create",
      fx.idCreate,
      "OrderMapper#selectBySku",
    ]);
    assert.equal(prep1.cached.length, 0);
    assert.equal(prep1.pending.length, 2);
    assert.equal(prep1.pending[0].blockId, fx.idCreate);
    assert.equal(prep1.pending[0].calls.length, 2);
    assert.match(prep1.pending[0].numberedSource, /3:\s+public OrderVO create/);
    assert.equal(prep1.pending[1].blockId, fx.idSelect);
    assert.equal(prep1.pending[1].hasBody, false);

    // 2. 保存 create（含 3 层对称 DTO 嵌套与 1 条未引用 edgeIndex 提醒）和纯声明 Mapper 方法
    const createExplanation = {
      meaning: "校验 SKU 并查询返回订单视图",
      input: {
        summary: "接收商品 SKU 编码",
        items: [{ name: "sku", type: "String", desc: "商品唯一编码" }],
      },
      output: {
        summary: "返回订单视图 OrderVO",
        items: [
          {
            name: "OrderVO",
            type: "OrderVO",
            desc: "订单主视图",
            fields: [
              {
                name: "item",
                type: "OrderItemVO",
                desc: "明细项（第 2 层）",
                fields: [{ name: "sku", type: "String", desc: "明细商品编码（第 3 层）" }],
              },
            ],
          },
        ],
      },
      steps: [
        {
          text: "1. 校验 SKU 非空。",
          tone: "condition",
          calls: [{ edgeIndex: 0, kind: "certain", label: "参数校验" }],
        },
        {
          text: "2. 触发异步查询或由上层处理。",
          tone: "normal",
        },
      ],
    };

    const mapperExplanation = {
      meaning: "按 SKU 查询数据库订单记录",
      input: {
        summary: "查询条件 SKU",
        items: [{ name: "sku", type: "String", desc: "商品编码" }],
      },
      output: { summary: "返回匹配的订单视图，无记录返回 null" },
      steps: [{ text: "1. 执行 OrderMapper SQL 按 sku 查询订单。", tone: "normal" }],
    };

    const saveRes = svc.save([
      { method: "OrderController#create", digest: fx.digestCreate, explanation: createExplanation },
      { method: "OrderMapper#selectBySku", explanation: mapperExplanation },
    ]);
    assert.equal(saveRes.failed.length, 0);
    assert.equal(saveRes.saved.length, 2);
    assert.deepEqual(saveRes.saved[0].unreferencedEdgeIndexes, [1]);
    assert.deepEqual(saveRes.saved[1].unreferencedEdgeIndexes, []);

    // 3. 再次 prepare：已缓存方法直接原样返回完整 explanation，不再吐源码
    const prep2 = svc.prepare([
      "OrderController#create",
      "OrderController#validate",
      "OrderMapper#selectBySku",
    ]);
    assert.equal(prep2.cached.length, 2);
    assert.equal(prep2.pending.length, 1);
    assert.equal(prep2.pending[0].blockId, fx.idValidate);
    assert.deepEqual(prep2.cached[0].explanation, createExplanation);
    assert.deepEqual(prep2.cached[1].explanation, mapperExplanation);

    // 4. force: true 时忽略已有缓存，全部进入 pending
    const prepForce = svc.prepare(["OrderController#create"], { force: true });
    assert.equal(prepForce.cached.length, 0);
    assert.equal(prepForce.pending.length, 1);
    assert.equal(prepForce.pending[0].blockId, fx.idCreate);
  } finally {
    fx.store.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("Stage 2 unit: save reports exact field-path errors for invalid schema, edgeIndex, depth > 3, digest mismatch, and saves valid items in the same batch", () => {
  const fx = setupFixture();
  try {
    const svc = new ExplainService(fx.store, fx.dir);

    const validValidateExp = {
      meaning: "校验 SKU 参数不能为空",
      input: { summary: "待校验 SKU" },
      output: { summary: "无返回值；为空时抛出 IllegalArgumentException" },
      steps: [{ text: "1. 判空并抛出非法参数异常。", tone: "error" }],
    };

    const badCreateExp = {
      meaning: "   ",
      input: { summary: "" },
      output: {
        summary: "超过 3 层嵌套测试",
        items: [
          {
            name: "level1",
            desc: "第1层",
            fields: [
              {
                name: "level2",
                desc: "第2层",
                fields: [
                  {
                    name: "level3",
                    desc: "第3层",
                    fields: [{ name: "level4", desc: "第4层非法" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      steps: [
        {
          text: "1. 重复和越界调用测试",
          tone: "bad-tone",
          calls: [
            { edgeIndex: 0, kind: "certain", label: "首次引用 0" },
            { edgeIndex: 0, kind: "wrong-kind", label: "" },
            { edgeIndex: 9, kind: "bridge", label: "越界编号" },
          ],
        },
      ],
    };

    const res = svc.save([
      { method: "OrderController#validate", digest: fx.digestValidate, explanation: validValidateExp },
      { method: "OrderController#create", digest: "wrong-digest", explanation: badCreateExp },
    ]);

    // 合法的第 1 条已落库，非法的第 2 条被拦截并列出所有精确错误路径
    assert.equal(res.saved.length, 1);
    assert.equal(res.saved[0].blockId, fx.idValidate);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].index, 1);

    const joined = res.failed[0].errors.join("\n");
    assert.match(joined, /digest.*mismatch/i);
    assert.match(joined, /meaning/);
    assert.match(joined, /input\.summary/);
    assert.match(joined, /output\.items\[0\]\.fields\[0\]\.fields\[0\]\.fields.*max nesting depth/i);
    assert.match(joined, /steps\[0\]\.tone/);
    assert.match(joined, /steps\[0\]\.calls\[1\]\.edgeIndex.*duplicate/i);
    assert.match(joined, /steps\[0\]\.calls\[1\]\.kind/);
    assert.match(joined, /steps\[0\]\.calls\[1\]\.label/);
    assert.match(joined, /steps\[0\]\.calls\[2\]\.edgeIndex.*out of range \[0, 1\]/i);

    // 确认 validate 确实已存入 SQLite，而 create 未写入脏数据
    assert.ok(fx.store.getExplanation(fx.store.getBlockById(fx.idValidate)));
    assert.equal(fx.store.getExplanation(fx.store.getBlockById(fx.idCreate)), null);
  } finally {
    fx.store.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("Stage 2 unit: prepare and save both surface clear stale error when disk source changed without rebuild", () => {
  const fx = setupFixture();
  try {
    const svc = new ExplainService(fx.store, fx.dir);
    const ctrlAbs = join(fx.dir, fx.ctrlPath);
    const oldText = readFileSync(ctrlAbs, "utf8");
    writeFileSync(ctrlAbs, oldText.replace("validate(sku);", "validate(sku.trim());"), "utf8");

    assert.throws(
      () => svc.prepare(["OrderController#create"]),
      /Stale methods detected.*rebuild.*OrderController\.java/is,
    );

    const saveRes = svc.save([
      {
        method: "OrderController#create",
        digest: fx.digestCreate,
        explanation: {
          meaning: "下单",
          input: { summary: "sku" },
          output: { summary: "OrderVO" },
          steps: [{ text: "1. 执行下单", tone: "normal" }],
        },
      },
    ]);
    assert.equal(saveRes.saved.length, 0);
    assert.equal(saveRes.failed.length, 1);
    assert.match(saveRes.failed[0].errors[0], /stale.*rebuild/i);
  } finally {
    fx.store.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
