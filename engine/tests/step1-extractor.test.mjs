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
import { extractMethodGraph } from "../dist/analyzers/java/scip-extractor.js";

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

test("Step 1 unit: extracts types/methods/edges, filters Lombok, and keeps digest invariant under line shifts & CRLF", () => {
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

    const svcType = "scip-java maven demo 1.0 demo/OrderService#";
    const svcPlace = "scip-java maven demo 1.0 demo/OrderService#place().";
    const implType = "scip-java maven demo 1.0 demo/OrderServiceImpl#";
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
            occurrences: [
              occ(svcType, [1, 17, 29], SymbolRole.Definition, [1, 0, 3, 1]),
              occ(svcPlace, [2, 9, 14], SymbolRole.Definition, [2, 2, 2, 27]),
            ],
            symbols: [
              symInfo(svcType, "public interface OrderService"),
              symInfo(svcPlace, "String place(String sku)"),
            ],
          }),
          create(DocumentSchema, {
            relativePath: "src/main/java/demo/OrderServiceImpl.java",
            positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
            occurrences: [
              occ(implType, [s(3), 13, 29], SymbolRole.Definition, [s(1), 0, s(12), 1]),
              // Lombok 合成方法：enclosingRange 落在 @Data 或字段名上，不包含方法名位置
              occ(lombokGetter, [s(1), 0, 5], SymbolRole.Definition, [s(1), 0, s(1), 5]),
              // 默认隐式构造器：无 enclosingRange
              occ(defaultCtor, [s(3), 13, 29], SymbolRole.Definition, []),
              // 真实方法
              occ(implPlace, [s(6), 16, 21], SymbolRole.Definition, [s(5), 2, s(8), 3]),
              occ(implFormat, [s(9), 17, 23], SymbolRole.Definition, [s(9), 2, s(11), 3]),
              // implPlace 内部第 s(7) 行调用 implFormat，另有一处调用被过滤的 lombokGetter
              occ(implFormat, [s(7), 11, 17], 0),
              occ(lombokGetter, [s(7), 4, 10], 0),
            ],
            symbols: [
              symInfo(implType, "@Data\n@Service\npublic class OrderServiceImpl implements OrderService", [svcType]),
              symInfo(implPlace, "@Override\npublic String place(String sku)", [svcPlace, extSave]),
              symInfo(implFormat, "private String format(String s)"),
            ],
          }),
          // 模拟缺失的生成源码文件：应容错记入 skippedMissingFiles
          create(DocumentSchema, {
            relativePath: "target/generated-sources/annotations/demo/GenMapperImpl.java",
            positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
            occurrences: [],
            symbols: [],
          }),
          // 模拟测试文件：默认排除
          create(DocumentSchema, {
            relativePath: "src/test/java/demo/OrderServiceTest.java",
            positionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
            occurrences: [],
            symbols: [],
          }),
        ],
      });
      return toBinary(IndexSchema, indexMsg);
    };

    const g1 = extractMethodGraph(buildScip(0, "\n"), dir);
    assert.equal(g1.types.length, 2);
    assert.equal(g1.types.find((t) => t.typeId === svcType)?.kind, "interface");
    assert.equal(g1.types.find((t) => t.typeId === implType)?.kind, "class");
    assert.deepEqual(g1.skippedMissingFiles, [
      "target/generated-sources/annotations/demo/GenMapperImpl.java",
    ]);

    // 只保留 3 个真实方法（OrderService#place 无方法体 + OrderServiceImpl 2 个有方法体方法），Lombok 与隐式构造器均被剔除
    assert.equal(g1.methods.length, 3);
    const mDecl = g1.methods.find((m) => m.methodId === svcPlace);
    const mPlace = g1.methods.find((m) => m.methodId === implPlace);
    const mFormat = g1.methods.find((m) => m.methodId === implFormat);
    assert.ok(mDecl && !mDecl.hasBody && mDecl.digest === null);
    assert.ok(mPlace && mPlace.hasBody && typeof mPlace.digest === "string");
    assert.ok(mFormat && mFormat.hasBody && typeof mFormat.digest === "string");

    // 调用边只保留指向真实方法的 format 调用
    assert.equal(g1.callEdges.length, 1);
    assert.equal(g1.callEdges[0].callerMethodId, implPlace);
    assert.equal(g1.callEdges[0].calleeMethodId, implFormat);
    assert.equal(g1.callEdges[0].relLine, 2);

    // 实现关系准确区分项目内接口与第三方接口
    assert.equal(g1.implEdges.length, 2);
    assert.equal(g1.implEdges.find((e) => e.baseMethodId === svcPlace)?.isProjectBase, true);
    assert.equal(g1.implEdges.find((e) => e.baseMethodId === extSave)?.isProjectBase, false);

    // 上方插入 15 行 + 切换为 CRLF 后，方法源码和相对行偏移不变 -> digest 必须 100% 一致！
    const g2 = extractMethodGraph(buildScip(15, "\r\n"), dir);
    const mPlaceShifted = g2.methods.find((m) => m.methodId === implPlace);
    assert.equal(mPlaceShifted?.range.startLine, mPlace.range.startLine + 15);
    assert.equal(mPlaceShifted?.digest, mPlace.digest);

    // 修改方法体内 1 个字符 -> digest 必须改变！
    const modifiedImpl = implJavaV1.replace("s.trim()", "s.strip()");
    writeFiles(dir, { "src/main/java/demo/OrderServiceImpl.java": modifiedImpl });
    const g3 = extractMethodGraph(buildScip(0, "\n"), dir);
    const mFormatModified = g3.methods.find((m) => m.methodId === implFormat);
    assert.notEqual(mFormatModified?.digest, mFormat.digest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Step 1 BizEdu real index.scip verification",
  { skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource) },
  () => {
    const bytes = readFileSync(bizeduIndex);
    const graph = extractMethodGraph(bytes, bizeduSource);

    // 校验缺失的 4 个注解生成文件被安全跳过而不崩
    assert.equal(graph.skippedMissingFiles.length, 4);
    assert.ok(graph.types.length > 100);
    assert.ok(graph.methods.length > 200);

    // 校验 CmsPortalController 类型头含 @SaIgnore 与 @RequestMapping
    const ctrlType = graph.types.find((t) =>
      t.typeId.endsWith("net/jiastudy/module/cms/controller/CmsPortalController#"),
    );
    assert.ok(ctrlType);
    assert.equal(ctrlType.kind, "class");
    assert.match(ctrlType.header, /@SaIgnore/);
    assert.match(ctrlType.header, /@RequestMapping\("\/cms\/portal"\)/);

    // 校验 mobileHome 方法节点与 4 条项目内接口调用
    const mobileHome = graph.methods.find((m) =>
      m.methodId.endsWith("CmsPortalController#mobileHome()."),
    );
    assert.ok(mobileHome);
    assert.equal(mobileHome.hasBody, true);
    assert.equal(mobileHome.range.startLine, 115);
    assert.equal(mobileHome.range.endLine, 137);
    assert.ok(mobileHome.digest && mobileHome.digest.length === 64);

    const mobileCalls = graph.callEdges.filter((e) => e.callerMethodId === mobileHome.methodId);
    assert.equal(mobileCalls.length, 4);

    // 校验这 4 个接口目标都有 isProjectBase=true 的实现边指向 *ServiceImpl
    for (const call of mobileCalls) {
      const impls = graph.implEdges.filter((i) => i.baseMethodId === call.calleeMethodId);
      assert.equal(impls.length, 1);
      assert.equal(impls[0].isProjectBase, true);
      assert.match(impls[0].implMethodId, /ServiceImpl#/);
    }

    // 校验第三方 MyBatis-Flex IService#save 的实现边被准确标为 isProjectBase=false
    const iServiceSaves = graph.implEdges.filter((i) =>
      i.baseMethodId.endsWith("com/mybatisflex/core/service/IService#save()."),
    );
    assert.ok(iServiceSaves.length >= 2);
    for (const edge of iServiceSaves) {
      assert.equal(edge.isProjectBase, false);
    }
  },
);
