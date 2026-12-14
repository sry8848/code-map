import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "ts-compiler-api";
import { ensureScipOutputDirectory } from "../scip.js";

/** 以总项目根为坐标原点，一次生成所选 JS/TS 模块的 SCIP。 */
export function generateTypeScriptScipIndex(
  projectRoot: string,
  outputScipPath: string,
  moduleRoots: string[] = [projectRoot],
): void {
  // 1. 收集现有配置，或在临时目录为缺配置的模块生成配置。
  const output = resolve(outputScipPath);
  ensureScipOutputDirectory(output);
  const tempDir = mkdtempSync(join(tmpdir(), "code-map-ts-"));
  try {
    const projects = moduleRoots.map((moduleRoot, index) => resolveConfig(moduleRoot, tempDir, index));

    // 2. 用当前 Node 启动安装包入口，保留诊断供失败时报告。
    const entry = fileURLToPath(import.meta.resolve("@sourcegraph/scip-typescript"));
    const run = spawnSync(process.execPath, [
      entry, "index", "--cwd", projectRoot, ...projects, "--output", output, "--no-progress-bar",
    ], { encoding: "utf8" });
    if (run.error) throw run.error;
    if (run.status !== 0 || !existsSync(output) || statSync(output).size === 0) {
      throw new Error(`scip-typescript failed for ${moduleRoots.join(", ")} (${run.status ?? run.signal}):\n${(run.stderr + run.stdout).trim()}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** 返回索引器可直接接收的配置路径，缺配置时使用外置文件。 */
function resolveConfig(moduleRoot: string, tempDir: string, index: number): string {
  // 1. 带 tsconfig 的模块直接使用它的文件范围和编译选项。
  const tsconfig = join(moduleRoot, "tsconfig.json");
  if (existsSync(tsconfig)) return tsconfig;

  // 2. 缺 tsconfig 时在外部准备配置，避免索引器写入源码目录。
  const root = moduleRoot.replaceAll("\\", "/");
  const config = join(tempDir, `${index}.json`);
  const jsconfig = join(moduleRoot, "jsconfig.json");
  // 临时配置的默认搜索目录是临时目录。先按原配置的位置解析文件范围。
  const fileSelection = existsSync(jsconfig)
    ? { extends: jsconfig, files: readJsConfigFiles(jsconfig), include: [] }
    : {
        include: [root + "/**/*"],
        exclude: ["node_modules", "dist", "build", "out", ".code-map"].map((dir) => root + "/**/" + dir + "/**"),
      };
  writeFileSync(config, JSON.stringify({
    ...fileSelection,
    compilerOptions: { allowJs: true, noEmit: true },
  }), "utf8");
  return config;
}

/** 按 jsconfig 自己的位置解析继承、文件选择和默认范围。 */
function readJsConfigFiles(path: string): string[] {
  const formatDiagnostic = (diagnostic: ts.Diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  const parsed = ts.getParsedCommandLineOfConfigFile(path, { allowJs: true, noEmit: true }, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(`Invalid jsconfig "${path}": ${formatDiagnostic(diagnostic)}`);
    },
  })!;
  if (parsed.errors.length) {
    throw new Error(`Invalid jsconfig "${path}": ${parsed.errors.map(formatDiagnostic).join("\n")}`);
  }
  return parsed.fileNames;
}
