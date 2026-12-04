import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  DocumentSchema,
  IndexSchema,
  MetadataSchema,
  OccurrenceSchema,
  PositionEncoding,
  SymbolInformation_Kind,
  SymbolInformationSchema,
  SymbolRole,
  ToolInfoSchema,
} from "@scip-code/scip";
import { extractMethodGraph } from "../dist/analyzers/java/scip-extractor.js";
import { MethodGraphQueryService } from "../dist/graph/query-service.js";
import { MethodGraphStore } from "../dist/storage/sqlite-store.js";

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function occ(symbol, range, symbolRoles = 0, enclosingRange = []) {
  return create(OccurrenceSchema, { symbol, range, symbolRoles, enclosingRange });
}

function sym(symbol, kind, displayName, signatureText) {
  return create(SymbolInformationSchema, {
    symbol,
    kind,
    displayName,
    signatureDocumentation: create(DocumentSchema, { text: signatureText }),
  });
}

test("Stage 1 unit: bodyless interface methods (e.g. Mapper/Feign) compute stable digest, support cache & stale checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemap-stage1-digest-"));
  try {
    const mapperPath = "src/main/java/demo/OrderMapper.java";
    const mapperV1 = [
      "package demo;",
      "public interface OrderMapper {",
      '  @Select("SELECT * FROM t_order WHERE order_no = #{orderNo}")',
      "  OrderVO selectByNo(String orderNo);",
      "}",
    ].join("\n");

    writeFiles(dir, { [mapperPath]: mapperV1 });

    const symSelectByNo = "scip-java maven demo 1.0 demo/OrderMapper#selectByNo().";

    const buildScip = (lineOffset = 0, lineEnding = "\n") => {
      if (lineOffset > 0 || lineEnding !== "\n") {
        const prefix = Array.from({ length: lineOffset }, () => "// header");
        writeFiles(dir, {
          [mapperPath]: [...prefix, ...mapperV1.split("\n")].join(lineEnding),
        });
      }
      const s = (line) => line + lineOffset;
      return toBinary(
        IndexSchema,
        create(IndexSchema, {
          metadata: create(MetadataSchema, {
            toolInfo: create(ToolInfoSchema, { name: "scip-java", version: "test" }),
          }),
          documents: [
            create(DocumentSchema, {
              relativePath: mapperPath,
              positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
              occurrences: [
                occ(symSelectByNo, [s(3), 10, 20], SymbolRole.Definition, [s(2), 2, s(3), 37]),
              ],
              symbols: [
                sym(
                  symSelectByNo,
                  SymbolInformation_Kind.AbstractMethod,
                  "selectByNo",
                  '@Select("SELECT * FROM t_order WHERE order_no = #{orderNo}")\nOrderVO selectByNo(String orderNo)',
                ),
              ],
            }),
          ],
        }),
      );
    };

    const g1 = extractMethodGraph(buildScip(0, "\n"), dir);
    assert.equal(g1.methods.length, 1);
    const m1 = g1.methods[0];
    assert.equal(m1.hasBody, false);
    assert.match(m1.digest ?? "", /^[0-9a-f]{64}$/);

    // 行号平移与 CRLF 切换时，纯声明方法的 digest 保持不变
    const g2 = extractMethodGraph(buildScip(10, "\r\n"), dir);
    assert.equal(g2.methods[0].digest, m1.digest);

    // 写入 SQLite 并按 digest 缓存解释后，cached 为 true、stale 为 false
    const store = new MethodGraphStore(":memory:");
    try {
      store.rebuildStaticGraph(g2);
      store.saveExplanation(m1.digest, JSON.stringify({ meaning: "按订单号查询订单" }));
      const svc = new MethodGraphQueryService(store, dir);

      const [fresh] = svc.getMethodSources([symSelectByNo]);
      assert.equal(fresh.cached, true);
      assert.equal(fresh.stale, false);
      assert.match(fresh.numberedSource, /@Select/);

      // 磁盘上修改声明注解但未重跑 rebuild，立即检出 stale: true
      const shiftedPath = join(dir, mapperPath);
      const currentText = readFileSync(shiftedPath, "utf8");
      writeFileSync(shiftedPath, currentText.replace("t_order", "t_order_v2"), "utf8");
      const [staleSlice] = svc.getMethodSources([symSelectByNo]);
      assert.equal(staleSlice.stale, true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const bizeduIndex =
  process.env.CODE_MAP_BIZEDU_INDEX ??
  "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Stage 1 BizEdu real index.scip: all 302 methods including 20 interface declarations get valid digest & pass stale check",
  { skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource) },
  () => {
    const graph = extractMethodGraph(readFileSync(bizeduIndex), bizeduSource);
    assert.equal(graph.methods.length, 302);
    const bodyless = graph.methods.filter((m) => !m.hasBody);
    assert.equal(bodyless.length, 20);
    assert.equal(
      graph.methods.every((m) => typeof m.digest === "string" && m.digest.length === 64),
      true,
    );

    const store = new MethodGraphStore(":memory:");
    try {
      store.rebuildStaticGraph(graph);
      const svc = new MethodGraphQueryService(store, bizeduSource);
      const [ifaceSlice] = svc.getMethodSources([bodyless[0].methodId]);
      assert.equal(ifaceSlice.stale, false);
      assert.ok(ifaceSlice.numberedSource && ifaceSlice.numberedSource.length > 0);
    } finally {
      store.close();
    }
  },
);
