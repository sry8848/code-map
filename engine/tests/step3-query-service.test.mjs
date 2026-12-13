import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computeBlockDigest } from "../dist/graph/block-source.js";
import { extractMethodGraph } from "../dist/analyzers/java/scip-extractor.js";
import { MethodGraphQueryService } from "../dist/graph/query-service.js";
import { MethodGraphStore } from "../dist/storage/sqlite-store.js";

test("Step 3 unit: ambiguity check & stale source detection when file is modified after rebuild", () => {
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

  const store = new MethodGraphStore(":memory:");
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

    const svc = new MethodGraphQueryService(store, dir);

    // 1. 同名重载用简写 Calc#run 必须明确报错列出两个候选 ID，绝不盲猜
    assert.throws(() => svc.resolveMethod("Calc#run"), /Ambiguous method selector/);

    // 2. 精确 ID 读取源码：cached=true, stale=false，行号从 3 到 5（1-based）
    const [sliceFresh] = svc.getMethodSources([id1]);
    assert.equal(sliceFresh.cached, true);
    assert.equal(sliceFresh.stale, false);
    assert.equal(sliceFresh.startLine, 3);
    assert.equal(sliceFresh.endLine, 5);
    assert.match(sliceFresh.numberedSource, /3:   public int run\(int x\)/);

    // 3. 外部改动了磁盘源码但未跑 rebuild -> getMethodSources 现场检出 stale: true
    writeFileSync(absFile, initialSource.replace("x + 1", "x + 99"), "utf8");
    const [sliceStale] = svc.getMethodSources([id1]);
    assert.equal(sliceStale.stale, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Step 3 BizEdu real query service: findMethods, multi-hop getSubgraph (with interface penetration & recursion), and getMethodSources",
  { skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource) },
  () => {
    const store = new MethodGraphStore(":memory:");
    try {
      store.rebuildStaticGraph(extractMethodGraph(readFileSync(bizeduIndex), bizeduSource));
      const svc = new MethodGraphQueryService(store, bizeduSource);

      // 1. findMethods：搜路由字符串 "/mobile/home" 直接命中入口方法
      const found = svc.findMethods("/mobile/home");
      assert.equal(found.length, 1);
      assert.equal(found[0].name, "mobileHome");

      // 2. getSubgraph(depth=4)：从 CmsPortalController#mobileHome 一把拉出完整 11 个可达方法（含接口实现与自递归 buildChildren）
      const sub = svc.getSubgraph("CmsPortalController#mobileHome", 4);
      assert.equal(sub.blocks.length, 11);
      assert.equal(sub.implEdges.length, 4);
      // 7 条调用边：mobileHome 4 条 + tree->makeTree + makeTree->buildChildren + buildChildren->buildChildren 自递归
      assert.equal(sub.callEdges.length, 7);

      // 验证反向调用者查询：查 CmsBannerService#listEnabledByClientType 能看到 banners 和 mobileHome 两个上游
      const bannerSub = svc.getSubgraph("CmsBannerService#listEnabledByClientType", 1);
      assert.equal(bannerSub.callers.length, 2);

      // 3. getMethodSources：批量切取源码，stale=false 且包含真实行号与有序局部调用
      const [mhSource] = svc.getMethodSources(["CmsPortalController#mobileHome"]);
      assert.equal(mhSource.stale, false);
      assert.equal(mhSource.startLine, 116);
      assert.equal(mhSource.endLine, 138);
      assert.equal(mhSource.calls.length, 4);
      assert.match(mhSource.numberedSource, /116:.*@GetMapping\("\/mobile\/home"\)/);
    } finally {
      store.close();
    }
  },
);
