import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computeBlockDigest } from "../dist/graph/block-source.js";
import { extractMethodGraph } from "../dist/analyzers/java/scip-extractor.js";
import { BlockGraphQueryService } from "../dist/graph/query-service.js";
import { BlockGraphStore } from "../dist/storage/sqlite-store.js";

test("Step 3 unit: complete IDs, Chinese search, and stale source detection when file is modified after rebuild", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemap-step3-"));
  const filePath = "src/main/java/demo/Calc.java";
  const absFile = join(dir, filePath);
  mkdirSync(dirname(absFile), { recursive: true });

  const initialSource = [
    "package demo;",
    "public class Calc {",
    "  public int run(int x) {",
    "    return x + 1;",
    "  }",
    "  public int run(int x, int y) {",
    "    return x + y;",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(absFile, initialSource, "utf8");

  const run1Body = ["  public int run(int x) {", "    return x + 1;", "  }"].join("\n");
  const run2Body = ["  public int run(int x, int y) {", "    return x + y;", "  }"].join("\n");

  const store = new BlockGraphStore(":memory:");
  try {
    const id1 = "scip-java maven demo 1.0 demo/Calc#run().";
    const id2 = "scip-java maven demo 1.0 demo/Calc#run(+1).";
    const digest1 = computeBlockDigest(id1, [run1Body], []);
    const digest2 = computeBlockDigest(id2, [run2Body], []);

    store.rebuildStaticGraph({
      blocks: [
        {
          kind: "method",
          blockId: id1,
          name: "run",
          filePath,
          ranges: [{ startLine: 2, startCol: 0, endLine: 4, endCol: 3 }],
          signature: "public int run(int x)",
          hasBody: true,
          digest: digest1,
        },
        {
          kind: "method",
          blockId: id2,
          name: "run",
          filePath,
          ranges: [{ startLine: 5, startCol: 0, endLine: 7, endCol: 3 }],
          signature: "public int run(int x, int y)",
          hasBody: true,
          digest: digest2,
        },
      ],
      callEdges: [],
      implEdges: [],
      skippedMissingFiles: [],
    });
    store.saveExplanation(store.getBlockById(id1), { meaning: "加一", steps: [] });

    const svc = new BlockGraphQueryService(store, dir);

    // 1. 搜索可以匹配两个同名重载，节点查询使用完整 ID。
    assert.deepEqual(svc.search("run").blocks.map(({ blockId }) => blockId), [id1, id2]);
    assert.deepEqual(svc.search("加一").blocks.map(({ blockId }) => blockId), [id1]);
    assert.throws(() => svc.getNodes(["Calc#run"]), /Block not found for ID/);

    // 2. 重复 ID 只返回一个块，并保留索引的精确源码范围。
    const { blocks: [sliceFresh, duplicate] } = svc.getNodes([id1, id1], "full");
    assert.equal(duplicate, undefined);
    assert.equal(sliceFresh.cached, true);
    assert.equal(sliceFresh.stale, false);
    assert.deepEqual(sliceFresh.ranges, store.getBlockById(id1).ranges);

    // 3. 外部改动了磁盘源码但未跑 rebuild -> node 现场检出 stale: true
    writeFileSync(absFile, initialSource.replace("x + 1", "x + 99"), "utf8");
    const [sliceStale] = svc.getNodes([id1], "full").blocks;
    assert.equal(sliceStale.stale, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Step 3 BizEdu real query service: search, directional subgraph with interfaces, and full node",
  { skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource) },
  () => {
    const store = new BlockGraphStore(":memory:");
    try {
      store.rebuildStaticGraph(extractMethodGraph(readFileSync(bizeduIndex), bizeduSource));
      const svc = new BlockGraphQueryService(store, bizeduSource);

      // 1. findMethods：搜路由字符串 "/mobile/home" 直接命中入口方法
      const found = svc.search("/mobile/home").blocks;
      assert.equal(found.length, 1);
      assert.equal(found[0].name, "mobileHome");

      // 2. getSubgraph(depth=4)：从 CmsPortalController#mobileHome 一把拉出完整 11 个可达方法（含接口实现与自递归 buildChildren）
      const sub = svc.getSubgraph(found[0].blockId, "down", 4);
      assert.equal(sub.blocks.length, 11);
      assert.equal(sub.implEdges.length, 4);
      // 7 条调用边：mobileHome 4 条 + tree->makeTree + makeTree->buildChildren + buildChildren->buildChildren 自递归
      assert.equal(sub.callEdges.length, 7);

      // 验证反向调用者查询：查 CmsBannerService#listEnabledByClientType 能看到 banners 和 mobileHome 两个上游
      const [banner] = svc.search("CmsBannerService#listEnabledByClientType").blocks;
      const bannerSub = svc.getSubgraph(banner.blockId, "up", 1);
      assert.equal(bannerSub.callEdges.length, 2);

      // 3. 完整节点包含 1-based 调用位置和定位原始文件的范围。
      const [home] = svc.getNodes([found[0].blockId], "full").blocks;
      assert.equal(home.stale, false);
      assert.equal(home.ranges[0].startLine, 115);
      assert.equal(home.ranges[0].endLine, 137);
      assert.equal(home.calls.length, 4);
      assert.ok(home.calls.every(({ line }) => line > home.ranges[0].startLine));
    } finally {
      store.close();
    }
  },
);
