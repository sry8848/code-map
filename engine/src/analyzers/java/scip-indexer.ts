import { spawnSync } from "node:child_process";
import {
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

const CODEMAP_JAVAC_WRAPPER_SOURCE = `import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Properties;
import java.util.UUID;

public class CodemapJavacWrapper {
  private static List<String> parseArgFile(Path path) throws IOException {
    String content = Files.readString(path, StandardCharsets.UTF_8);
    List<String> tokens = new ArrayList<>();
    StringBuilder cur = new StringBuilder();
    boolean inToken = false;
    char quote = 0;

    for (int i = 0; i < content.length(); i++) {
      char c = content.charAt(i);
      if (quote != 0) {
        if (c == quote) {
          quote = 0;
        } else if (c == '\\\\' && i + 1 < content.length()) {
          char next = content.charAt(++i);
          if (next == 'n') cur.append('\\n');
          else if (next == 'r') cur.append('\\r');
          else if (next == 't') cur.append('\\t');
          else cur.append(next);
        } else {
          cur.append(c);
        }
      } else {
        if (c == '#') {
          while (i + 1 < content.length() && content.charAt(i + 1) != '\\n') i++;
        } else if (Character.isWhitespace(c)) {
          if (inToken) {
            tokens.add(cur.toString());
            cur.setLength(0);
            inToken = false;
          }
        } else if (c == '"' || c == '\\'') {
          quote = c;
          inToken = true;
        } else if (c == '\\\\' && i + 1 < content.length()) {
          cur.append(content.charAt(++i));
          inToken = true;
        } else {
          cur.append(c);
          inToken = true;
        }
      }
    }
    if (inToken) {
      tokens.add(cur.toString());
    }
    return tokens;
  }

  private static String quoteArgFileToken(String token) {
    return "\\"" + token.replace("\\\\", "\\\\\\\\").replace("\\"", "\\\\\\"") + "\\"";
  }

  public static void main(String[] args) throws Exception {
    Path workDir = Path.of(
        CodemapJavacWrapper.class.getProtectionDomain().getCodeSource().getLocation().toURI());

    Properties props = new Properties();
    try (InputStreamReader reader = new InputStreamReader(
        new FileInputStream(workDir.resolve("wrapper.properties").toFile()),
        StandardCharsets.UTF_8)) {
      props.load(reader);
    }

    String javacBin = props.getProperty("javacBin");
    for (String arg : args) {
      if ("-version".equals(arg) || "--version".equals(arg) || "-fullversion".equals(arg)) {
        List<String> verCmd = new ArrayList<>();
        verCmd.add(javacBin);
        verCmd.addAll(Arrays.asList(args));
        System.exit(new ProcessBuilder(verCmd).inheritIO().start().waitFor());
      }
    }

    List<String> expanded = new ArrayList<>();
    for (String arg : args) {
      if (arg.startsWith("@")) {
        Path argFile = Path.of(arg.substring(1));
        if (Files.isRegularFile(argFile)) {
          expanded.addAll(parseArgFile(argFile));
          continue;
        }
      }
      expanded.add(arg);
    }

    String pluginJar = props.getProperty("pluginJar");
    String srcRootOpt = Path.of(props.getProperty("sourceRoot"))
        .toAbsolutePath()
        .normalize()
        .toString()
        .replace('\\\\', '/');
    String targetRoot = Path.of(props.getProperty("targetRoot"))
        .toAbsolutePath()
        .normalize()
        .toString()
        .replace('\\\\', '/');

    boolean hasProcessorPath = expanded.contains("-processorpath") || expanded.contains("--processor-path");
    boolean pathUpdated = false;
    List<String> rewritten = new ArrayList<>();
    List<String> launcherArgs = new ArrayList<>();
    String prev = "";

    for (String tok : expanded) {
      if (tok.startsWith("-J")) {
        launcherArgs.add(tok);
        prev = tok;
        continue;
      }
      if (tok.startsWith("-Xplugin:ErrorProne") || tok.startsWith("-Xlint")) {
        prev = tok;
        continue;
      }
      if ("-processorpath".equals(prev) || "--processor-path".equals(prev)) {
        rewritten.add(pluginJar + File.pathSeparator + tok);
        pathUpdated = true;
      } else if (!hasProcessorPath && ("-classpath".equals(prev) || "-cp".equals(prev) || "--class-path".equals(prev))) {
        rewritten.add(pluginJar + File.pathSeparator + tok);
        pathUpdated = true;
      } else {
        rewritten.add(tok);
      }
      prev = tok;
    }

    if (!pathUpdated) {
      rewritten.add("-classpath");
      rewritten.add(pluginJar);
    }

    rewritten.add("-Xplugin:semanticdb -sourceroot:" + srcRootOpt + " -targetroot:" + targetRoot);

    Path newOpts = workDir.resolve("javacopts-" + UUID.randomUUID() + ".txt");
    List<String> quotedLines = new ArrayList<>(rewritten.size());
    for (String tok : rewritten) {
      quotedLines.add(quoteArgFileToken(tok));
    }
    Files.write(newOpts, quotedLines, StandardCharsets.UTF_8);

    List<String> cmd = new ArrayList<>();
    cmd.add(javacBin);
    cmd.add("-J-Dfile.encoding=UTF-8");
    String[] exports = {
      "jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED",
      "jdk.compiler/com.sun.tools.javac.code=ALL-UNNAMED",
      "jdk.compiler/com.sun.tools.javac.model=ALL-UNNAMED",
      "jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED",
      "jdk.compiler/com.sun.tools.javac.util=ALL-UNNAMED"
    };
    for (String exp : exports) {
      cmd.add("-J--add-exports");
      cmd.add("-J" + exp);
    }
    cmd.addAll(launcherArgs);
    cmd.add("@" + newOpts.toString());

    int exitCode = new ProcessBuilder(cmd).inheritIO().start().waitFor();
    System.exit(exitCode);
  }
}
`;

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

  const fetched = runCommandSync(
    "cs",
    ["fetch", "com.sourcegraph:scip-java_2.13:latest.release"],
    cwd,
    env,
  );
  assertExecSucceeded("cs fetch scip-java", fetched);
  const jarLine = fetched.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => /scip-java_.*\.jar$/i.test(s));
  if (!jarLine || !existsSync(jarLine)) {
    throw new Error("Unable to locate scip-java JAR for extracting semanticdb-plugin.jar.");
  }
  return jarLine;
}

function escapeJavaPropertyValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}

/**
 * 上游 `scip-java index` 的 MavenBuildTool 硬编码了 `mvn`（无 `.cmd`）及 `#!/usr/bin/env bash` 包装脚本，
 * 在原生 Windows 下无法直接运行。针对 Windows Maven 项目，这里直接提取内置 `semanticdb-plugin.jar`
 * 完成带 SemanticDB 探针的 `mvn test-compile`，再调用跨平台的 `scip-java index-semanticdb` 打包。
 */
function generateMavenScipOnWindows(
  projectRoot: string,
  outputScipPath: string,
  scipCommand: string,
  env: NodeJS.ProcessEnv,
): void {
  const workDir = mkdtempSync(join(tmpdir(), "codemap-scip-java-"));
  try {
    const scipJavaJar = locateScipJavaJar(env, workDir);
    const jarBin = resolveJdkTool("jar");
    const javacBin = resolveJdkTool("javac");
    const javaBin = resolveJdkTool("java");

    assertExecSucceeded(
      "jar xf semanticdb-plugin.jar",
      runCommandSync(jarBin, ["xf", scipJavaJar, "semanticdb-plugin.jar"], workDir, env),
    );
    const pluginJar = join(workDir, "semanticdb-plugin.jar");

    const targetRoot = join(workDir, "semanticdb-targetroot");
    mkdirSync(targetRoot, { recursive: true });

    const wrapperJava = join(workDir, "CodemapJavacWrapper.java");
    writeFileSync(wrapperJava, CODEMAP_JAVAC_WRAPPER_SOURCE, "utf8");
    assertExecSucceeded(
      "javac CodemapJavacWrapper.java",
      runCommandSync(javacBin, ["-cp", pluginJar, wrapperJava], workDir, env),
    );

    let effectiveProjectRoot = projectRoot;
    if (/\s/.test(projectRoot) && !/\s/.test(workDir)) {
      const junctionRoot = join(workDir, "srcroot");
      symlinkSync(projectRoot, junctionRoot, "junction");
      effectiveProjectRoot = junctionRoot;
    }

    const propsContent = [
      `pluginJar=${escapeJavaPropertyValue(pluginJar)}`,
      `sourceRoot=${escapeJavaPropertyValue(effectiveProjectRoot)}`,
      `targetRoot=${escapeJavaPropertyValue(targetRoot)}`,
      `javacBin=${escapeJavaPropertyValue(javacBin)}`,
    ].join("\n");
    writeFileSync(join(workDir, "wrapper.properties"), propsContent, "utf8");

    const wrapperCmd = join(workDir, "javac-wrapper.cmd");
    writeFileSync(
      wrapperCmd,
      `@echo off\r\n"${javaBin}" -cp "%~dp0.;%~dp0semanticdb-plugin.jar" CodemapJavacWrapper %*\r\n`,
      "utf8",
    );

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
        env,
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

  const customCommand = options.command ?? process.env.CODE_MAP_SCIP_JAVA_BIN;
  const command = customCommand ?? "scip-java";
  const env = buildChildEnv();

  if (
    process.platform === "win32" &&
    !customCommand &&
    existsSync(join(projectRoot, "pom.xml"))
  ) {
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
