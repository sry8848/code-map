import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getLanguageAnalyzer, indexSelectedModules, resolveDefaultScipPath } from "../analyzers/index.js";
import { ExplainService } from "../explain/explain-service.js";
import { BlockGraphQueryService } from "../graph/query-service.js";
import { buildMapData, writeMapOutput, type BuildInput } from "../map/map-builder.js";
import { BlockGraphStore, resolveDefaultDbPath } from "../storage/sqlite-store.js";

export { extractMethodGraph } from "../analyzers/java/scip-extractor.js";
export { generateScipIndex, getLanguageAnalyzer, resolveDefaultScipPath, type SupportedLanguage } from "../analyzers/index.js";
export { ExplainService, MAX_IO_FIELD_DEPTH, validateBlockExplanation } from "../explain/explain-service.js";
export { BlockGraphQueryService } from "../graph/query-service.js";
export { buildMapData, resolveDefaultTemplateDir, writeMapOutput, type BuildInput, type MapData } from "../map/map-builder.js";
export { BlockGraphStore, resolveDefaultDbPath } from "../storage/sqlite-store.js";

const USAGE = `Usage:
  node dist/app/index.js index    --project <dir> [--lang <java|typescript>] [--scip <index.scip>] [--include-tests]
  node dist/app/index.js index    --project <dir> --module <language:directory> [--module <language:directory> ...] [--include-tests]
  node dist/app/index.js search   --project <dir> --query <keyword> [--limit <n>]
  node dist/app/index.js node     --project <dir> (--id <blockId> ... | --input <ids.json | ->) [--view <summary|full|cache>]
  node dist/app/index.js subgraph --project <dir> --id <blockId> [--direction <up|down|both>] [--depth <n>]
  node dist/app/index.js savenode --project <dir> --input <explanations.json | ->
  node dist/app/index.js build    --project <dir> --input <map.json | -> [--output <dir>] [--template <dir>]
  All commands accept --db <blocks.sqlite>.

  index replaces the entire database graph with the selected indexing scope and reuses matching explanations.
  search returns matching summaries and same-file top-level context.
  node defaults to summary. Use full for calls and implementation relationships, or cache for the explanation and freshness.
  subgraph defaults to both directions and one call hop. Implementation relationships do not consume a hop.
  node input is an array of complete block IDs. savenode input is an array of {blockId, digest, explanation}.
  build input selects blocks with {title, description?, blocks: [{blockId, entry?, defaultExpanded?}]}.
  Source ranges use 0-based, end-exclusive line and column coordinates. Call and explanation step line numbers start at 1.`;

const COMMAND_OPTIONS: Record<string, string[]> = {
  index: ["lang", "module", "scip", "include-tests"],
  search: ["query", "limit"],
  node: ["id", "input", "view"],
  subgraph: ["id", "direction", "depth"],
  savenode: ["input"],
  build: ["input", "output", "template"],
};

export interface CliIo {
  stdin?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

/** 打开现有索引库，缺失时提示先生成索引。 */
function openExistingStore(dbPath: string): BlockGraphStore {
  if (!existsSync(dbPath)) {
    throw new Error(`Block graph database not found at "${dbPath}". Run the "index" command first.`);
  }
  return new BlockGraphStore(dbPath);
}

/** 读取 JSON 文件，输入为短横线时从标准输入读取。 */
function readJsonInput(pathOrDash: string | undefined, io: CliIo): unknown {
  if (!pathOrDash) throw new Error('Missing required option "--input <file.json | ->".');
  const json = pathOrDash === "-"
    ? io.stdin ?? readFileSync(0, "utf8")
    : readFileSync(pathOrDash, "utf8");
  return JSON.parse(json);
}

/** 从重复的 --id 参数或 JSON 数组读取完整 ID。 */
function readNodeIds(ids: string[] | undefined, inputPath: string | undefined, io: CliIo): string[] {
  if (ids && inputPath !== undefined) throw new Error('Command "node" accepts either "--id" or "--input".');
  const input = inputPath === undefined ? ids : readJsonInput(inputPath, io);
  if (!Array.isArray(input) || input.length === 0 ||
      !input.every((value) => typeof value === "string" && value.trim())) {
    throw new Error('Command "node" requires "--id" or "--input" with a non-empty array of complete block IDs.');
  }
  return input;
}

/** 沿用单项目模式，读取指定索引或为所选语言生成索引。 */
function indexSingleProject(projectRoot: string, language: string, existingScip: string | undefined, includeTests: boolean) {
  // 1. 预生成 SCIP 和现场生成使用同一个提取入口。
  const analyzer = getLanguageAnalyzer(language);
  const scipPath = existingScip ? resolve(existingScip) : resolveDefaultScipPath(projectRoot);
  if (existingScip) {
    if (!existsSync(scipPath)) throw new Error(`SCIP index file does not exist: "${scipPath}".`);
  } else {
    analyzer.indexScip(projectRoot, scipPath);
  }

  // 2. 保留原有单项目输出字段。
  const graph = analyzer.extractGraph(readFileSync(scipPath), projectRoot, { includeTests });
  return { graph, language, scipPath, generatedScip: !existingScip };
}

/** 解析六个后端命令的参数，向输出流写入 JSON 并返回进程退出码。 */
export function runCli(argv: readonly string[], io: CliIo = {}): number {
  const writeOut = io.stdout ?? ((text: string) => console.log(text));
  const writeErr = io.stderr ?? ((text: string) => console.error(text));
  const output = (value: unknown) => writeOut(JSON.stringify(value, null, 2));

  // 1. 解析命令及选项，统一定位本次查询或索引的项目和 SQLite 文件。
  const subcommand = argv[0];
  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    const writeUsage = subcommand ? writeOut : writeErr;
    writeUsage(USAGE);
    return subcommand ? 0 : 1;
  }

  try {
    if (!Object.hasOwn(COMMAND_OPTIONS, subcommand)) {
      throw new Error(`Unknown subcommand "${subcommand}".\n\n${USAGE}`);
    }
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        project: { type: "string" },
        lang: { type: "string" },
        module: { type: "string", multiple: true },
        scip: { type: "string" },
        db: { type: "string" },
        query: { type: "string" },
        id: { type: "string", multiple: true },
        input: { type: "string" },
        view: { type: "string" },
        output: { type: "string" },
        template: { type: "string" },
        direction: { type: "string" },
        depth: { type: "string" },
        limit: { type: "string" },
        "include-tests": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });

    if (values.help) {
      writeOut(USAGE);
      return 0;
    }
    const allowed = ["project", "db", ...COMMAND_OPTIONS[subcommand]];
    for (const option of Object.keys(values)) {
      if (!allowed.includes(option)) throw new Error(`Command "${subcommand}" does not accept "--${option}".`);
    }
    if (!values.project) throw new Error('Missing required option "--project <dir>".');
    const projectRoot = resolve(values.project);
    if (!existsSync(projectRoot)) throw new Error(`Project directory does not exist: "${projectRoot}".`);
    const dbPath = values.db ? resolve(values.db) : resolveDefaultDbPath(projectRoot);

    // 2. 索引完成后再替换库里的整张图，按块指纹复用既有解释。
    if (subcommand === "index") {
      const includeTests = values["include-tests"] ?? false;
      const modules = values.module;
      if (modules && (values.lang !== undefined || values.scip !== undefined)) {
        throw new Error('Use "--module" without "--lang" or "--scip".');
      }

      const indexed = modules
        ? indexSelectedModules(projectRoot, modules, { includeTests })
        : indexSingleProject(projectRoot, values.lang ?? "java", values.scip, includeTests);
      const { graph, ...details } = indexed;
      const store = new BlockGraphStore(dbPath);
      try {
        store.rebuildStaticGraph(graph);
        output({
          ...details, projectRoot, includeTests, dbPath, mode: "full-replacement",
          stats: store.getStats(), skippedMissingFiles: graph.skippedMissingFiles,
        });
      } finally {
        store.close();
      }
      return 0;
    }

    // 3. 其余命令使用同一套读库入口，完成后关闭连接。
    const store = openExistingStore(dbPath);
    try {
      const query = new BlockGraphQueryService(store, projectRoot);
      switch (subcommand) {
        case "search": {
          if (!values.query?.trim()) throw new Error('Missing required option "--query <keyword>".');
          const limit = Number(values.limit ?? 30);
          if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('"--limit" must be a positive integer.');
          output(query.search(values.query, limit));
          return 0;
        }
        case "node": {
          const ids = readNodeIds(values.id, values.input, io);
          const view = values.view ?? "summary";
          if (view !== "summary" && view !== "full" && view !== "cache") {
            throw new Error('"--view" must be summary, full or cache.');
          }
          output(query.getNodes(ids, view));
          return 0;
        }
        case "subgraph": {
          if (values.id?.length !== 1 || !values.id[0].trim()) {
            throw new Error('Command "subgraph" requires exactly one "--id <blockId>".');
          }
          const direction = values.direction ?? "both";
          if (direction !== "up" && direction !== "down" && direction !== "both") {
            throw new Error('"--direction" must be up, down or both.');
          }
          const depth = Number(values.depth ?? 1);
          if (values.depth === "" || !Number.isSafeInteger(depth) || depth < 0) {
            throw new Error('"--depth" must be a non-negative integer.');
          }
          output(query.getSubgraph(values.id[0], direction, depth));
          return 0;
        }
        case "savenode": {
          const items = readJsonInput(values.input, io);
          if (!Array.isArray(items)) throw new Error('Command "savenode" input must be an array.');
          const result = new ExplainService(store, projectRoot).save(items);
          output(result);
          return result.failed.length > 0 ? 1 : 0;
        }
        case "build": {
          const input = readJsonInput(values.input, io);
          if (input === null || typeof input !== "object" || Array.isArray(input)) {
            throw new Error('Command "build" input must be an object.');
          }
          if (values.template && !values.output) throw new Error('"--template" requires "--output".');
          const mapData = buildMapData(store, projectRoot, input as BuildInput);
          if ("errors" in mapData) {
            output(mapData);
            return 1;
          }
          const { output: directory, template } = values;
          output(directory ? writeMapOutput(mapData, resolve(directory), template ? resolve(template) : undefined) : mapData);
          return 0;
        }
        default:
          throw new Error(`Unknown subcommand "${subcommand}".`);
      }
    } finally {
      store.close();
    }
  } catch (error) {
    writeErr(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
