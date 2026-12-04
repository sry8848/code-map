import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

export interface JavacWrapperConfig {
  javacBin: string;
  pluginJar: string;
  sourceRoot: string;
  targetRoot: string;
  workDir: string;
}

const JAVAC_ADD_EXPORTS = [
  "jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED",
  "jdk.compiler/com.sun.tools.javac.code=ALL-UNNAMED",
  "jdk.compiler/com.sun.tools.javac.model=ALL-UNNAMED",
  "jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED",
  "jdk.compiler/com.sun.tools.javac.util=ALL-UNNAMED",
];

/** 按 javac `@argfile` 词法规则解析 Maven 生成的参数文件。 */
function parseJavacArgFile(filePath: string): string[] {
  const content = readFileSync(filePath, "utf8");
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote = "";

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\" && i + 1 < content.length) {
        const next = content[++i];
        if (next === "n") cur += "\n";
        else if (next === "r") cur += "\r";
        else if (next === "t") cur += "\t";
        else cur += next;
      } else {
        cur += ch;
      }
    } else if (ch === "#") {
      while (i + 1 < content.length && content[i + 1] !== "\n") i++;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === "\\" && i + 1 < content.length) {
      cur += content[++i];
      inToken = true;
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function quoteArgFileToken(token: string): string {
  return `"${token.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function main(): void {
  const rawConfig = process.env.CODEMAP_SCIP_WRAPPER_CONFIG;
  if (!rawConfig) {
    process.stderr.write("Missing CODEMAP_SCIP_WRAPPER_CONFIG environment variable.\n");
    process.exit(1);
  }
  const cfg = JSON.parse(rawConfig) as JavacWrapperConfig;
  const rawArgs = process.argv.slice(2);

  // maven-compiler-plugin 编译前会先执行 `<executable> -version` 探活
  if (rawArgs.some((a) => a === "-version" || a === "--version" || a === "-fullversion")) {
    const verRes = spawnSync(cfg.javacBin, rawArgs, { stdio: "inherit" });
    process.exit(verRes.status ?? 1);
  }

  const expanded: string[] = [];
  for (const arg of rawArgs) {
    if (arg.startsWith("@")) {
      const argFile = arg.slice(1);
      if (existsSync(argFile)) {
        expanded.push(...parseJavacArgFile(argFile));
        continue;
      }
    }
    expanded.push(arg);
  }

  const hasProcessorPath =
    expanded.includes("-processorpath") || expanded.includes("--processor-path");
  let pathUpdated = false;
  const rewritten: string[] = [];
  const launcherArgs: string[] = [];
  let prev = "";

  for (const tok of expanded) {
    if (tok.startsWith("-J")) {
      launcherArgs.push(tok);
      prev = tok;
      continue;
    }
    if (tok.startsWith("-Xplugin:ErrorProne") || tok.startsWith("-Xlint")) {
      prev = tok;
      continue;
    }
    if (prev === "-processorpath" || prev === "--processor-path") {
      rewritten.push(`${cfg.pluginJar}${delimiter}${tok}`);
      pathUpdated = true;
    } else if (
      !hasProcessorPath &&
      (prev === "-classpath" || prev === "-cp" || prev === "--class-path")
    ) {
      rewritten.push(`${cfg.pluginJar}${delimiter}${tok}`);
      pathUpdated = true;
    } else {
      rewritten.push(tok);
    }
    prev = tok;
  }

  if (!pathUpdated) {
    rewritten.push("-classpath", cfg.pluginJar);
  }

  const srcRoot = resolve(cfg.sourceRoot).replaceAll("\\", "/");
  const targetRoot = resolve(cfg.targetRoot).replaceAll("\\", "/");
  rewritten.push(`-Xplugin:semanticdb -sourceroot:${srcRoot} -targetroot:${targetRoot}`);

  const newOptsPath = join(cfg.workDir, `javacopts-${randomUUID()}.txt`);
  writeFileSync(newOptsPath, rewritten.map(quoteArgFileToken).join("\n"), "utf8");

  const javacArgs = [
    "-J-Dfile.encoding=UTF-8",
    ...JAVAC_ADD_EXPORTS.map((exp) => `-J--add-exports=${exp}`),
    ...launcherArgs,
    `@${newOptsPath}`,
  ];

  const res = spawnSync(cfg.javacBin, javacArgs, { stdio: "inherit" });
  process.exit(res.status ?? 1);
}

main();
