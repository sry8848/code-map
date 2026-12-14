import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  RelationshipSchema,
  SymbolInformationSchema,
  SymbolRole,
  ToolInfoSchema,
} from "@scip-code/scip";
import { extractJavaGraphs, extractMethodGraph } from "../dist/analyzers/java/scip-extractor.js";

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

function symInfo(symbol, signatureText, implTargets = []) {
  return create(SymbolInformationSchema, {
    symbol,
    signatureDocumentation: signatureText
      ? create(DocumentSchema, { text: signatureText })
      : undefined,
    relationships: implTargets.map((target) =>
      create(RelationshipSchema, { symbol: target, isImplementation: true }),
    ),
  });
}

test("Step 1 unit: extracts methods/edges, drops Lombok & third-party impls, keeps digest invariant under line shifts", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemap-step1-"));
  try {
    const svcJava = [
      "package demo;",
      "public interface OrderService {",
      "  String place(String sku);",
      "}",
    ].join("\n");

    const implJavaV1 = [
      "package demo;",
      "@Data",
      "@Service",
      "public class OrderServiceImpl implements OrderService {",
      "  private String code;",
      "  @Override",
      "  public String place(String sku) {",
      "    return format(sku);",
      "  }",
      "  private String format(String s) {",
      "    return s.trim();",
      "  }",
      "}",
    ].join("\n");

    writeFiles(dir, {
      "src/main/java/demo/OrderService.java": svcJava,
      "src/main/java/demo/OrderServiceImpl.java": implJavaV1,
    });

    const svcPlace = "scip-java maven demo 1.0 demo/OrderService#place().";
    const implPlace = "scip-java maven demo 1.0 demo/OrderServiceImpl#place().";
    const implFormat = "scip-java maven demo 1.0 demo/OrderServiceImpl#format().";
    const lombokGetter = "scip-java maven demo 1.0 demo/OrderServiceImpl#getCode().";
    const defaultCtor = "scip-java maven demo 1.0 demo/OrderServiceImpl#`<init>`().";
    const extSave = "scip-java maven thirdparty 1.0 ext/IService#save().";

    const buildScip = (lineOffset = 0, lineEnding = "\n") => {
      if (lineOffset > 0 || lineEnding !== "\n") {
        const prefix = Array.from({ length: lineOffset }, () => "// header comment");
        const shifted = [...prefix, ...implJavaV1.split("\n")].join(lineEnding);
        writeFiles(dir, { "src/main/java/demo/OrderServiceImpl.java": shifted });
      }
      const s = (line) => line + lineOffset;
      const indexMsg = create(IndexSchema, {
        metadata: create(MetadataSchema, {
          toolInfo: create(ToolInfoSchema, { name: "scip-java", version: "test" }),
        }),
        documents: [
          create(DocumentSchema, {
            relativePath: "src/main/java/demo/OrderService.java",
            positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
            occurrences: [occ(svcPlace, [2, 9, 14], SymbolRole.Definition, [2, 2, 2, 27])],
            symbols: [symInfo(svcPlace, "String place(String sku)")],
          }),
          create(DocumentSchema, {
            relativePath: "src/main/java/demo/OrderServiceImpl.java",
            positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
            occurrences: [
              occ(lombokGetter, [s(1), 0, 5], SymbolRole.Definition, [s(1), 0, s(1), 5]),
              occ(defaultCtor, [s(3), 13, 29], SymbolRole.Definition, []),
              occ(implPlace, [s(6), 16, 21], SymbolRole.Definition, [s(5), 2, s(8), 3]),
              occ(implFormat, [s(9), 17, 23], SymbolRole.Definition, [s(9), 2, s(11), 3]),
              occ(implFormat, [s(7), 11, 17], 0),
              occ(lombokGetter, [s(7), 4, 10], 0),
            ],
            symbols: [
              symInfo(implPlace, "@Override\npublic String place(String sku)", [svcPlace, extSave]),
              symInfo(implFormat, "private String format(String s)"),
            ],
          }),
          create(DocumentSchema, {
            relativePath: "target/generated-sources/annotations/demo/GenMapperImpl.java",
            positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
            occurrences: [],
            symbols: [],
          }),
        ],
      });
      return toBinary(IndexSchema, indexMsg);
    };

    const g1 = extractMethodGraph(buildScip(0, "\n"), dir);
    assert.equal(g1.blocks.length, 3);
    assert.equal(g1.callEdges.length, 1);
    // 第三方 extSave 在源头直接被丢弃，只剩项目自有接口实现边 1 条
    assert.deepEqual(g1.implEdges, [{ baseMethodId: svcPlace, implMethodId: implPlace }]);

    const mPlace = g1.blocks.find((m) => m.blockId === implPlace);
    const mFormat = g1.blocks.find((m) => m.blockId === implFormat);

    const g2 = extractMethodGraph(buildScip(15, "\r\n"), dir);
    assert.equal(
      g2.blocks.find((m) => m.blockId === implPlace)?.digest,
      mPlace.digest,
    );

    writeFiles(dir, {
      "src/main/java/demo/OrderServiceImpl.java": implJavaV1.replace("s.trim()", "s.strip()"),
    });
    const g3 = extractMethodGraph(buildScip(0, "\n"), dir);
    assert.notEqual(
      g3.blocks.find((m) => m.blockId === implFormat)?.digest,
      mFormat.digest,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Step 1 BizEdu real index.scip verification (lean schema)",
  { skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource) },
  () => {
    const graph = extractMethodGraph(readFileSync(bizeduIndex), bizeduSource);
    assert.equal(graph.blocks.length, 302);
    assert.equal(graph.callEdges.length, 207);
    // 第三方实现边与 scip-java 反向镜像边均在源头剔除，只剩 20 条单向“项目接口 -> 实现方法”边
    assert.equal(graph.implEdges.length, 20);
    assert.equal(
      graph.implEdges.some((e) => e.baseMethodId.includes("IService#save")),
      false,
    );
  },
);

test("合并独立 Java SCIP 时先读取所有模块的定义", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-java-modules-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apiId = "scip-java maven api 1.0 demo/Api#run().";
  const libId = "scip-java maven lib 1.0 demo/Lib#save().";

  // 1. 模拟两个真实索引分别持有调用方与目标的定义。
  writeFiles(root, {
    "api/Api.java": "void run() { save(); }",
    "lib/Lib.java": "void save() {}",
  });
  const indexes = [
    { module: "api", file: "Api.java", occurrences: [
      occ(apiId, [0, 5, 8], SymbolRole.Definition, [0, 0, 22]),
      occ(libId, [0, 13, 17]),
    ] },
    { module: "lib", file: "Lib.java", occurrences: [
      occ(libId, [0, 5, 9], SymbolRole.Definition, [0, 0, 14]),
    ] },
  ].map(({ module, file, occurrences }) => ({
    moduleRoot: join(root, module),
    bytes: toBinary(IndexSchema, create(IndexSchema, {
      documents: [create(DocumentSchema, {
        relativePath: file,
        positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        occurrences,
      })],
    })),
  }));

  // 2. API 模块排在库模块之前，方法引用仍能链接到稍后读入的定义。
  const graph = extractJavaGraphs(indexes, root);
  assert.deepEqual(graph.blocks.map(({ filePath }) => filePath), ["api/Api.java", "lib/Lib.java"]);
  assert.deepEqual(graph.callEdges.map(({ callerBlockId, calleeBlockId }) => [callerBlockId, calleeBlockId]), [[apiId, libId]]);
});

test("Java 测试源码被全部过滤时报告失败", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-java-filter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "src/test/java/demo/Example.java";
  writeFiles(root, { [file]: "void run() {}" });
  const bytes = toBinary(IndexSchema, create(IndexSchema, {
    documents: [create(DocumentSchema, {
      relativePath: file,
      positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
      occurrences: [occ("scip-java maven demo 1.0 demo/Example#run().", [0, 5, 8], SymbolRole.Definition, [0, 0, 13])],
    })],
  }));
  assert.throws(() => extractMethodGraph(bytes, root), /no indexed source files.*--include-tests/s);
  assert.throws(() => extractJavaGraphs([{ bytes, moduleRoot: root }], root), /no indexed source files.*--include-tests/s);
  assert.equal(extractMethodGraph(bytes, root, { includeTests: true }).blocks.length, 1);
});
