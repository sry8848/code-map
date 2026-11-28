import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  generateScipIndex,
  getLanguageAnalyzer,
  resolveDefaultScipPath,
  type SupportedLanguage,
} from "../analyzers/index.js";
import { extractMethodGraph } from "../analyzers/java/scip-extractor.js";
import { MethodGraphQueryService } from "../graph/query-service.js";
import { MethodGraphStore, resolveDefaultDbPath } from "../storage/sqlite-store.js";

export {
  extractMethodGraph,
  generateScipIndex,
  getLanguageAnalyzer,
  MethodGraphQueryService,
  MethodGraphStore,
  resolveDefaultDbPath,
  resolveDefaultScipPath,
  type SupportedLanguage,
};

const USAGE = `Usage:
  node dist/app/index.js rebuild  --project <dir> [--lang <java>] [--scip <index.scip>] [--db <graph.sqlite>] [--include-tests]
  node dist/app/index.js find     --project <dir> --query <keyword> [--limit <n>] [--db <graph.sqlite>]
  node dist/app/index.js subgraph --project <dir> --method <selector> [--depth <n>] [--db <graph.sqlite>]
  node dist/app/index.js source   --project <dir> --method <selector> [--method <selector2> ...] [--db <graph.sqlite>]`;

export interface CliIo {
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
        lang: { type: "string", default: "java" },
        scip: { type: "string" },
        db: { type: "string" },
        query: { type: "string" },
        method: { type: "string", multiple: true },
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
        const language = parsed.values.lang ?? "java";
        const analyzer = getLanguageAnalyzer(language);
        let scipPath: string;
        let generatedScip = false;

        if (parsed.values.scip) {
          scipPath = resolve(parsed.values.scip);
          if (!existsSync(scipPath)) {
            throw new Error(`SCIP index file does not exist: "${scipPath}"`);
          }
        } else {
          scipPath = resolveDefaultScipPath(projectRoot);
          analyzer.indexScip(projectRoot, scipPath);
          generatedScip = true;
        }

        const extracted = analyzer.extractGraph(readFileSync(scipPath), projectRoot, {
          includeTests: parsed.values["include-tests"],
        });
        const store = new MethodGraphStore(dbPath);
        try {
          store.rebuildStaticGraph(extracted);
          writeOut(
            JSON.stringify(
              {
                language,
                dbPath,
                scipPath,
                generatedScip,
                stats: store.getStats(),
                skippedMissingFiles: extracted.skippedMissingFiles,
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
