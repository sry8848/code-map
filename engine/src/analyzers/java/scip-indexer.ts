import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JavacWrapperConfig } from "./javac-scip-wrapper.js";

export interface ScipIndexOptions {
  /** 可选覆盖底层索引器命令路径（默认使用 scip-java 或环境变量 CODE_MAP_SCIP_JAVA_BIN） */
  command?: string;
}

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const SCIP_JAVA_WIN_ARTIFACT = "com.sourcegraph:scip-java_2.13:0.12.3";

function ensureScipOutputDirectory(outputScipPath: string): void {
  const dir = dirname(outputScipPath);
  mkdirSync(dir, { recursive: true });
  if (basename(dir) === ".code-map") {
    const gitignorePath = join(dir, ".gitignore");
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, "*\n", "utf8");
    }
  }
}

function buildChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const coursierBin = join(process.env.LOCALAPPDATA, "Coursier", "data", "bin");
    const currentPath = env.Path ?? env.PATH ?? "";
    if (existsSync(coursierBin) && !currentPath.toLowerCase().includes(coursierBin.toLowerCase())) {
      const nextPath = currentPath ? `${coursierBin}${delimiter}${currentPath}` : coursierBin;
      env.Path = nextPath;
      env.PATH = nextPath;
    }
  }
  return env;
}

function quoteWinCmdArg(arg: string): string {
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

function runCommandSync(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ExecResult {
  const res =
    process.platform === "win32"
      ? spawnSync(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", `"${[quoteWinCmdArg(command), ...args.map(quoteWinCmdArg)].join(" ")}"`],
          {
            cwd,
            env,
            encoding: "utf8",
            windowsVerbatimArguments: true,
            maxBuffer: 64 * 1024 * 1024,
          },
        )
      : spawnSync(command, args, {
          cwd,
          env,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        });

  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error,
  };
}

function tailOutput(stdout: string, stderr: string, maxLines = 40): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
  if (!combined) return "(no output)";
  const lines = combined.split(/\r?\n/);
  return lines.length <= maxLines
    ? combined
    : `... (${lines.length - maxLines} lines omitted)\n` + lines.slice(-maxLines).join("\n");
}

function assertExecSucceeded(label: string, res: ExecResult): void {
  if (res.error) {
    throw new Error(`Failed to execute "${label}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `Command "${label}" failed with exit code ${res.status ?? "unknown"}:\n${tailOutput(res.stdout, res.stderr)}`,
    );
  }
}

function resolveJdkTool(toolName: string): string {
  const exe = process.platform === "win32" ? `${toolName}.exe` : toolName;
  if (process.env.JAVA_HOME) {
    const candidate = join(process.env.JAVA_HOME, "bin", exe);
    if (existsSync(candidate)) return candidate;
  }
  return toolName;
}

function locateScipJavaJar(env: NodeJS.ProcessEnv, cwd: string): string {
  if (process.env.LOCALAPPDATA) {
    const cacheDir = join(process.env.LOCALAPPDATA, "Coursier", "cache");
    if (existsSync(cacheDir)) {
      const matches = globSync("**/scip-java_*.jar", { cwd: cacheDir })
        .filter((rel) => !rel.endsWith("-sources.jar") && !rel.endsWith("-javadoc.jar"))
        .map((rel) => join(cacheDir, rel))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
      if (matches.length > 0) return matches[0];
    }
  }

  const fetched = runCommandSync("cs", ["fetch", SCIP_JAVA_WIN_ARTIFACT], cwd, env);
  assertExecSucceeded(`cs fetch ${SCIP_JAVA_WIN_ARTIFACT}`, fetched);
  const jarLine = fetched.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => /scip-java_[^\\/]+\.jar$/i.test(s) && !s.endsWith("-sources.jar"));
  if (!jarLine || !existsSync(jarLine)) {
    throw new Error(
      `Unable to locate ${SCIP_JAVA_WIN_ARTIFACT} JAR for extracting semanticdb-plugin.jar.`,
    );
  }
  return jarLine;
}

/**
 * 原生 Windows + Maven 兼容流水线：
 * 1. 上游 `scip-java`（含 0.12.x 及迁移后的 `org.scip-code:scip-java` 0.13.0~0.14.2）的
 *    `MavenBuildTool` 均硬编码了无后缀 `mvn` 与 `.sh` Bash 脚本，`scip-java index` 在原生 Windows 下无法启动；
 * 2. 且 `org.scip-code:scip-java` 0.13.0~0.14.2 的 `ScipWriter` 硬编码了 `PosixFilePermissions`，
 *    在 Windows NTFS 上调用 `Files.createTempFile` 会直接抛出 `UnsupportedOperationException`；
 * 3. 因此 Windows 下采用 `0.12.3` 的 `semanticdb-plugin.jar` + 轻量 Node 参数注入脚本运行
 *    `mvn test-compile`，最后用跨平台的 `scip-java index-semanticdb` 输出标准 `index.scip`。
 */
function generateMavenScipOnWindows(
  projectRoot: string,
  outputScipPath: string,
  scipCommand: string,
  env: NodeJS.ProcessEnv,
): void {
  // 前置校验索引器可执行文件有效（确保 CODE_MAP_SCIP_JAVA_BIN 自定义路径与错误拦截均一致生效）
  assertExecSucceeded(
    `${scipCommand} --version`,
    runCommandSync(scipCommand, ["--version"], projectRoot, env),
  );

  const workDir = mkdtempSync(join(tmpdir(), "codemap-scip-java-"));
  try {
    const scipJavaJar = locateScipJavaJar(env, workDir);
    const jarBin = resolveJdkTool("jar");
    const javacBin = resolveJdkTool("javac");

    assertExecSucceeded(
      "jar xf semanticdb-plugin.jar",
      runCommandSync(jarBin, ["xf", scipJavaJar, "semanticdb-plugin.jar"], workDir, env),
    );
    const pluginJar = join(workDir, "semanticdb-plugin.jar");
    const targetRoot = join(workDir, "semanticdb-targetroot");
    mkdirSync(targetRoot, { recursive: true });

    let effectiveProjectRoot = projectRoot;
    if (/\s/.test(projectRoot) && !/\s/.test(workDir)) {
      const junctionRoot = join(workDir, "srcroot");
      symlinkSync(projectRoot, junctionRoot, "junction");
      effectiveProjectRoot = junctionRoot;
    }

    const wrapperScriptSrc = fileURLToPath(new URL("./javac-scip-wrapper.js", import.meta.url));
    copyFileSync(wrapperScriptSrc, join(workDir, "javac-scip-wrapper.mjs"));
    const wrapperCmd = join(workDir, "javac-wrapper.cmd");
    writeFileSync(
      wrapperCmd,
      `@echo off\r\n"${process.execPath}" "%~dp0javac-scip-wrapper.mjs" %*\r\n`,
      "utf8",
    );

    const wrapperConfig: JavacWrapperConfig = {
      javacBin,
      pluginJar,
      sourceRoot: effectiveProjectRoot,
      targetRoot,
      workDir,
    };
    const mavenEnv: NodeJS.ProcessEnv = {
      ...env,
      CODEMAP_SCIP_WRAPPER_CONFIG: JSON.stringify(wrapperConfig),
    };

    const mvnwCmd = join(effectiveProjectRoot, "mvnw.cmd");
    const mvnCommand = existsSync(mvnwCmd) ? mvnwCmd : "mvn";
    assertExecSucceeded(
      `${mvnCommand} test-compile (semanticdb)`,
      runCommandSync(
        mvnCommand,
        [
          "-Dmaven.compiler.useIncrementalCompilation=false",
          "-Dmaven.compiler.compilerId=javac",
          `-Dmaven.compiler.executable=${wrapperCmd}`,
          "-Dmaven.compiler.fork=true",
          "--batch-mode",
          "clean",
          "test-compile",
        ],
        effectiveProjectRoot,
        mavenEnv,
      ),
    );

    assertExecSucceeded(
      `${scipCommand} index-semanticdb`,
      runCommandSync(
        scipCommand,
        ["index-semanticdb", "--output", outputScipPath, targetRoot],
        effectiveProjectRoot,
        env,
      ),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 调用本机 `scip-java` 从 Java 项目源码生成二进制 `index.scip`。
 */
export function generateJavaScipIndex(
  projectRoot: string,
  outputScipPath: string,
  options: ScipIndexOptions = {},
): void {
  ensureScipOutputDirectory(outputScipPath);

  const command = options.command ?? process.env.CODE_MAP_SCIP_JAVA_BIN ?? "scip-java";
  const env = buildChildEnv();

  if (process.platform === "win32" && existsSync(join(projectRoot, "pom.xml"))) {
    generateMavenScipOnWindows(projectRoot, outputScipPath, command, env);
  } else {
    assertExecSucceeded(
      `${command} index`,
      runCommandSync(command, ["index", "--output", outputScipPath], projectRoot, env),
    );
  }

  if (!existsSync(outputScipPath) || statSync(outputScipPath).size === 0) {
    throw new Error(
      `SCIP indexer finished, but did not produce a valid SCIP file at "${outputScipPath}".`,
    );
  }
}
