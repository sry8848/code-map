import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  generateScipIndex,
  getLanguageAnalyzer,
  indexSelectedModules,
  resolveDefaultScipPath,
  type SupportedLanguage,
} from "../analyzers/index.js";
import { extractMethodGraph } from "../analyzers/java/scip-extractor.js";
import {
  ExplainService,
  MAX_IO_FIELD_DEPTH,
  validateMethodExplanation,
  type CallKind,
  type IoField,
  type IoSection,
  type MethodExplanation,
  type MethodExplanationStep,
  type PrepareOptions,
  type PrepareResult,
  type SaveExplanationItem,
  type SaveResult,
  type StepCallBinding,
  type StepTone,
} from "../explain/explain-service.js";
import { MethodGraphQueryService } from "../graph/query-service.js";
import {
  buildMapData,
  resolveDefaultTemplateDir,
  writeMapOutput,
  type MapBridge,
  type MapCallOverride,
  type MapData,
  type MapSpec,
  type MapSpecMethod,
} from "../map/map-builder.js";
import { MethodGraphStore, resolveDefaultDbPath } from "../storage/sqlite-store.js";

export {
  buildMapData,
  ExplainService,
  extractMethodGraph,
  generateScipIndex,
  getLanguageAnalyzer,
  MAX_IO_FIELD_DEPTH,
  MethodGraphQueryService,
  MethodGraphStore,
  resolveDefaultDbPath,
  resolveDefaultScipPath,
  resolveDefaultTemplateDir,
  validateMethodExplanation,
  writeMapOutput,
  type CallKind,
  type IoField,
  type IoSection,
  type MapBridge,
  type MapCallOverride,
  type MapData,
  type MapSpec,
  type MapSpecMethod,
  type MethodExplanation,
  type MethodExplanationStep,
  type PrepareOptions,
  type PrepareResult,
  type SaveExplanationItem,
  type SaveResult,
  type StepCallBinding,
  type StepTone,
  type SupportedLanguage,
};

const USAGE = `Usage:
  node dist/app/index.js rebuild  --project <dir> [--lang <java|typescript>] [--scip <index.scip>] [--db <blocks.sqlite>] [--include-tests]
  node dist/app/index.js rebuild  --project <dir> --module <language:directory> [--module <language:directory> ...] [--db <blocks.sqlite>] [--include-tests]
  node dist/app/index.js find     --project <dir> --query <keyword> [--limit <n>] [--db <blocks.sqlite>]
  node dist/app/index.js subgraph --project <dir> --method <selector> [--depth <n>] [--db <blocks.sqlite>]
  node dist/app/index.js source   --project <dir> --method <selector> [--method <selector2> ...] [--db <blocks.sqlite>]
  node dist/app/index.js prepare   --project <dir> (--method <sel> ... | --input <methods.json | ->) [--force] [--db <blocks.sqlite>]
  node dist/app/index.js save      --project <dir> --input <explanations.json | -> [--db <blocks.sqlite>]
  node dist/app/index.js build-map --project <dir> --spec <map-spec.json | -> [--output <dir>] [--template <dir>] [--db <blocks.sqlite>]`;

export interface CliIo {
  stdin?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function openExistingStore(dbPath: string): MethodGraphStore {
  if (dbPath !== ":memory:" && !existsSync(dbPath)) {
    throw new Error(
      `Method graph database not found at "${dbPath}". Run the "rebuild" command first.`,
    );
  }
  return new MethodGraphStore(dbPath);
}

/** 从指定文件或标准输入读取并解析 JSON。 */
function readJsonInput(pathOrDash: string, io: CliIo): unknown {
  const json = pathOrDash === "-"
    ? io.stdin ?? readFileSync(0, "utf8")
    : readFileSync(pathOrDash, "utf8");
  return JSON.parse(json);
}

/** 从重复的 --method 参数或 JSON 输入读取 prepare 的方法选择器。 */
function readPrepareSelectors(methods: string[] | undefined, inputPath: string | undefined, io: CliIo): string[] {
  if (methods?.length && inputPath) {
    throw new Error('Command "prepare" accepts either "--method" or "--input".');
  }
  const selectors = inputPath ? readJsonInput(inputPath, io) : methods;
  if (!Array.isArray(selectors) || selectors.length === 0
    || !selectors.every((selector) => typeof selector === "string" && selector.trim())) {
    throw new Error('Command "prepare" requires "--method" or "--input" with a non-empty array of method selectors.');
  }
  return selectors;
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

export function runCli(argv: readonly string[], io: CliIo = {}): number {
  const writeOut = io.stdout ?? ((text: string) => console.log(text));
  const writeErr = io.stderr ?? ((text: string) => console.error(text));

  const subcommand = argv[0];
  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    const fn = subcommand ? writeOut : writeErr;
    fn(USAGE);
    return subcommand ? 0 : 1;
  }

  try {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        project: { type: "string" },
        lang: { type: "string" },
        module: { type: "string", multiple: true },
        scip: { type: "string" },
        db: { type: "string" },
        query: { type: "string" },
        method: { type: "string", multiple: true },
        input: { type: "string" },
        spec: { type: "string" },
        output: { type: "string" },
        template: { type: "string" },
        force: { type: "boolean", default: false },
        depth: { type: "string" },
        limit: { type: "string" },
        "include-tests": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });

    if (parsed.values.help) {
      writeOut(USAGE);
      return 0;
    }

    const rawProject = parsed.values.project;
    if (!rawProject) {
      throw new Error('Missing required option "--project <dir>".');
    }
    const projectRoot = resolve(rawProject);
    if (!existsSync(projectRoot)) {
      throw new Error(`Project directory does not exist: "${projectRoot}"`);
    }

    const dbPath = parsed.values.db
      ? resolve(parsed.values.db)
      : resolveDefaultDbPath(projectRoot);

    switch (subcommand) {
      case "rebuild": {
        const includeTests = parsed.values["include-tests"];
        const modules = parsed.values.module;
        if (modules && (parsed.values.lang !== undefined || parsed.values.scip !== undefined)) {
          throw new Error('Use "--module" without "--lang" or "--scip".');
        }

        // 1. 先读取或生成全部静态图，确保索引失败时现有库仍可用。
        const indexed = modules
          ? indexSelectedModules(projectRoot, modules, { includeTests })
          : indexSingleProject(projectRoot, parsed.values.lang ?? "java", parsed.values.scip, includeTests);
        const { graph, ...details } = indexed;

        // 2. 合并后的底图只写一次，保留 SQLite 中可复用的解释。
        const store = new MethodGraphStore(dbPath);
        try {
          store.rebuildStaticGraph(graph);
          writeOut(
            JSON.stringify(
              {
                ...details,
                dbPath,
                stats: store.getStats(),
                skippedMissingFiles: graph.skippedMissingFiles,
              },
              null,
              2,
            ),
          );
        } finally {
          store.close();
        }
        return 0;
      }

      case "find": {
        const query = parsed.values.query;
        if (!query) {
          throw new Error('Missing required option "--query <keyword>".');
        }
        const limit = parsed.values.limit ? Number(parsed.values.limit) : 30;
        if (!Number.isInteger(limit) || limit < 1) {
          throw new Error(`"--limit" must be a positive integer, got "${parsed.values.limit}".`);
        }

        const store = openExistingStore(dbPath);
        try {
          const svc = new MethodGraphQueryService(store, projectRoot);
          writeOut(JSON.stringify(svc.findMethods(query, limit), null, 2));
        } finally {
          store.close();
        }
        return 0;
      }

      case "subgraph": {
        const methods = parsed.values.method ?? [];
        if (methods.length !== 1) {
          throw new Error('Command "subgraph" requires exactly one "--method <selector>".');
        }
        const depth = parsed.values.depth ? Number(parsed.values.depth) : 1;
        if (!Number.isInteger(depth) || depth < 1) {
          throw new Error(`"--depth" must be a positive integer, got "${parsed.values.depth}".`);
        }

        const store = openExistingStore(dbPath);
        try {
          const svc = new MethodGraphQueryService(store, projectRoot);
          writeOut(JSON.stringify(svc.getSubgraph(methods[0], depth), null, 2));
        } finally {
          store.close();
        }
        return 0;
      }

      case "source": {
        const methods = parsed.values.method ?? [];
        if (methods.length === 0) {
          throw new Error('Command "source" requires at least one "--method <selector>".');
        }

        const store = openExistingStore(dbPath);
        try {
          const svc = new MethodGraphQueryService(store, projectRoot);
          writeOut(JSON.stringify(svc.getMethodSources(methods), null, 2));
        } finally {
          store.close();
        }
        return 0;
      }

      case "prepare": {
        // 1. 读取方法选择器。
        const selectors = readPrepareSelectors(parsed.values.method, parsed.values.input, io);

        // 2. 查询缓存和待补交的方法解释。
        const store = openExistingStore(dbPath);
        try {
          const svc = new ExplainService(store, projectRoot);
          const prepared = svc.prepare(selectors, { force: parsed.values.force });
          writeOut(JSON.stringify(prepared, null, 2));
        } finally {
          store.close();
        }
        return 0;
      }

      case "save": {
        // 1. 读取待保存的解释批次。
        const input = parsed.values.input;
        if (!input) throw new Error('Missing required option "--input <explanations.json | ->".');
        const items = readJsonInput(input, io);
        if (!Array.isArray(items)) throw new Error('"--input" must contain a JSON array of explanations.');

        // 2. 逐条保存解释，返回成功与失败明细。
        const store = openExistingStore(dbPath);
        try {
          const svc = new ExplainService(store, projectRoot);
          const saved = svc.save(items as SaveExplanationItem[]);
          writeOut(JSON.stringify(saved, null, 2));
          return saved.failed.length > 0 ? 1 : 0;
        } finally {
          store.close();
        }
      }

      case "build-map": {
        // 1. 读取地图配方。
        const specPath = parsed.values.spec;
        if (!specPath) throw new Error('Missing required option "--spec <map-spec.json | ->".');
        const spec = readJsonInput(specPath, io);
        if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
          throw new Error('"--spec" must contain a JSON object.');
        }

        // 2. 从底图和缓存拼装地图。
        const store = openExistingStore(dbPath);
        let mapData: MapData;
        try {
          mapData = buildMapData(store, projectRoot, spec as MapSpec);
        } finally {
          store.close();
        }

        // 3. 按输出选项返回地图数据或写出模板后的路径和统计。
        const { output, template } = parsed.values;
        const mapOutput = output
          ? writeMapOutput(mapData, resolve(output), template ? resolve(template) : undefined)
          : mapData;
        writeOut(JSON.stringify(mapOutput, null, 2));
        return 0;
      }

      default:
        throw new Error(`Unknown subcommand "${subcommand}".\n\n${USAGE}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`Error: ${message}`);
    return 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
