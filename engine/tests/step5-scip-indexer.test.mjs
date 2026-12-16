import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  generateScipIndex,
  BlockGraphStore,
  resolveDefaultDbPath,
  getLanguageAnalyzer,
  resolveDefaultScipPath,
  runCli,
} from "../dist/app/index.js";

test("Step 5 multi-language registry: rejects unsupported language cleanly", () => {
  assert.throws(
    () => getLanguageAnalyzer("python"),
    /Unsupported language "python"\. Supported languages: java/,
  );

  const tempDir = mkdtempSync(join(tmpdir(), "codemap-lang-err-"));
  try {
    const errLogs = [];
    const exitCode = runCli(["index", "--project", tempDir, "--lang", "python"], {
      stderr: (s) => errLogs.push(s),
    });
    assert.equal(exitCode, 1);
    assert.match(errLogs[0], /Unsupported language "python"/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Step 5 indexer error handling: creates .code-map/.gitignore and surfaces command failure (with or without pom.xml)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "codemap-idx-err-"));
  try {
    const scipPath = resolveDefaultScipPath(tempDir);
    assert.throws(
      () =>
        generateScipIndex("java", tempDir, scipPath, {
          command: "nonexistent-scip-indexer-cmd-xyz",
        }),
      /nonexistent-scip-indexer-cmd-xyz/,
    );
    assert.equal(readFileSync(join(tempDir, ".code-map", ".gitignore"), "utf8"), "*\n");

    // 即使目录中存在 pom.xml（命中 Windows Maven 兼容分支），自定义命令无效也应立即前置报错而非跳过分支
    writeFileSync(join(tempDir, "pom.xml"), "<project/>", "utf8");
    assert.throws(
      () =>
        generateScipIndex("java", tempDir, scipPath, {
          command: "nonexistent-custom-scip-bin-abc",
        }),
      /nonexistent-custom-scip-bin-abc/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Step 5 real Maven -> scip-java -> SQLite end-to-end (rebuild without --scip)", () => {
  // 故意包含空格与中文字符，验证 Windows 子进程路径转义与 SCIP 编码兼容性
  const root = mkdtempSync(join(tmpdir(), "codemap 中文 maven "));
  const projectDir = join(root, "server");
  mkdirSync(projectDir);
  try {
    writeFileSync(
      join(projectDir, "pom.xml"),
      `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>mini-order</artifactId>
  <version>1.0.0</version>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <maven.compiler.source>17</maven.compiler.source>
    <maven.compiler.target>17</maven.compiler.target>
  </properties>
</project>
`,
      "utf8",
    );

    const pkgDir = join(projectDir, "src", "main", "java", "com", "example", "order");
    mkdirSync(pkgDir, { recursive: true });

    writeFileSync(
      join(pkgDir, "OrderService.java"),
      `package com.example.order;

public interface OrderService {
  String placeOrder(String item);
}
`,
      "utf8",
    );

    writeFileSync(
      join(pkgDir, "OrderServiceImpl.java"),
      `package com.example.order;

public class OrderServiceImpl implements OrderService {
  @Override
  public String placeOrder(String item) {
    return normalizeItem(item);
  }

  private String normalizeItem(String item) {
    return item.trim();
  }
}
`,
      "utf8",
    );

    writeFileSync(
      join(pkgDir, "OrderController.java"),
      `package com.example.order;

public class OrderController {
  private final OrderService orderService;

  public OrderController(OrderService orderService) {
    this.orderService = orderService;
  }

  public String create(String item) {
    return orderService.placeOrder(item);
  }
}
`,
      "utf8",
    );

    // 1. 直接运行 rebuild（不传 --scip），同时验证显式指定 CODE_MAP_SCIP_JAVA_BIN 时在 Windows Maven 下正常生效
    const prevCustomBin = process.env.CODE_MAP_SCIP_JAVA_BIN;
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      const explicitBat = join(process.env.LOCALAPPDATA, "Coursier", "data", "bin", "scip-java.bat");
      if (existsSync(explicitBat)) {
        process.env.CODE_MAP_SCIP_JAVA_BIN = explicitBat;
      }
    }
    const outLogs = [];
    const errLogs = [];
    let rebuildCode;
    let mixedCode;
    const mixedOut = [];
    try {
      rebuildCode = runCli(["index", "--project", projectDir], {
        stdout: (s) => outLogs.push(s),
        stderr: (s) => errLogs.push(s),
      });

      // 同一份真实 Java 工程作为混合项目的子模块，与 TS 一起入库。
      const apiDir = join(root, "api");
      mkdirSync(apiDir);
      writeFileSync(join(apiDir, "package.json"), '{"name":"mini-api","version":"1.0.0"}');
      writeFileSync(join(apiDir, "index.ts"), "export function start() {}\nstart();\n");
      mixedCode = runCli(["index", "--project", root, "--module", "java:server", "--module", "typescript:api"], {
        stdout: (line) => mixedOut.push(line),
        stderr: (line) => errLogs.push(line),
      });
    } finally {
      if (prevCustomBin === undefined) delete process.env.CODE_MAP_SCIP_JAVA_BIN;
      else process.env.CODE_MAP_SCIP_JAVA_BIN = prevCustomBin;
    }
    assert.equal(rebuildCode, 0, `rebuild failed: ${errLogs.join("\n")}`);

    const rebuildRes = JSON.parse(outLogs.join("\n"));
    assert.equal(rebuildRes.language, "java");
    assert.equal(rebuildRes.generatedScip, true);
    assert.equal(existsSync(join(projectDir, ".code-map", "index.scip")), true);
    assert.equal(existsSync(join(projectDir, ".code-map", "blocks.sqlite")), true);
    assert.equal(readFileSync(join(projectDir, ".code-map", ".gitignore"), "utf8"), "*\n");
    // OrderService#placeOrder, OrderServiceImpl#<init> (隐式构造器会被过滤), OrderServiceImpl#placeOrder, OrderServiceImpl#normalizeItem, OrderController#<init>, OrderController#create
    assert.equal(rebuildRes.stats.blocks, 5);
    assert.equal(rebuildRes.stats.implEdges, 1);
    assert.equal(rebuildRes.stats.callEdges, 2);

    const controller = new BlockGraphStore(resolveDefaultDbPath(projectDir));
    const [entry] = controller.findBlocks("OrderController#create");
    controller.close();
    // 2. 验证从 Controller 穿透接口到 ServiceImpl 再到内部私有方法的完整子图
    outLogs.length = 0;
    const subCode = runCli(
      [
        "subgraph",
        "--project",
        projectDir,
        "--id",
        entry.blockId,
        "--depth",
        "3",
      ],
      { stdout: (s) => outLogs.push(s), stderr: (s) => errLogs.push(s) },
    );
    assert.equal(subCode, 0, `subgraph failed: ${errLogs.join("\n")}`);
    const subRes = JSON.parse(outLogs.join("\n"));
    const methodNames = subRes.blocks.map((m) => `${m.filePath}:${m.name}`).sort();
    assert.deepEqual(methodNames, [
      "src/main/java/com/example/order/OrderController.java:create",
      "src/main/java/com/example/order/OrderService.java:placeOrder",
      "src/main/java/com/example/order/OrderServiceImpl.java:normalizeItem",
      "src/main/java/com/example/order/OrderServiceImpl.java:placeOrder",
    ]);
    assert.equal(subRes.implEdges.length, 1);

    // 3. 验证源码切片新鲜度
    outLogs.length = 0;
    const srcCode = runCli(
      ["node", "--project", projectDir, "--id", entry.blockId, "--view", "full"],
      { stdout: (s) => outLogs.push(s), stderr: (s) => errLogs.push(s) },
    );
    assert.equal(srcCode, 0);
    const srcRes = JSON.parse(outLogs.join("\n"));
    assert.equal(srcRes.blocks[0].stale, false);
    assert.equal(srcRes.blocks[0].calls.length, 1);
    // 4. 混合库中可同时定位两种语言，Java 路径带模块前缀。
    assert.equal(mixedCode, 0, errLogs.join("\n"));
    assert.equal(JSON.parse(mixedOut[0]).stats.blocks, 7);
    const mixed = new BlockGraphStore(resolveDefaultDbPath(root));
    try {
      const blockId = srcRes.blocks[0].blockId;
      assert.equal(mixed.getBlockById(blockId).filePath, "server/src/main/java/com/example/order/OrderController.java");
      const code = mixed.getBlockById("code:api/index.ts");
      assert.equal(code.kind, "code");
      const [edge] = mixed.getOutgoingCalls(code.blockId);
      assert.equal(mixed.getBlockById(edge.calleeBlockId).name, "start");
    } finally {
      mixed.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
