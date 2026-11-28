import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CallEdge,
  ExtractedMethodGraph,
  ImplEdge,
  MethodNode,
} from "../contracts/method-graph.js";

export interface GraphStoreStats {
  methods: number;
  callEdges: number;
  implEdges: number;
  explanations: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS methods (
  method_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  start_col INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  signature TEXT NOT NULL,
  has_body INTEGER NOT NULL,
  digest TEXT
);
CREATE INDEX IF NOT EXISTS idx_methods_name ON methods(name);
CREATE INDEX IF NOT EXISTS idx_methods_file ON methods(file_path);
CREATE INDEX IF NOT EXISTS idx_methods_digest ON methods(digest);

CREATE TABLE IF NOT EXISTS call_edges (
  caller_method_id TEXT NOT NULL,
  edge_index INTEGER NOT NULL,
  callee_method_id TEXT NOT NULL,
  rel_line INTEGER NOT NULL,
  line INTEGER NOT NULL,
  start_col INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  PRIMARY KEY (caller_method_id, edge_index)
);
CREATE INDEX IF NOT EXISTS idx_call_edges_callee ON call_edges(callee_method_id);

CREATE TABLE IF NOT EXISTS impl_edges (
  base_method_id TEXT NOT NULL,
  impl_method_id TEXT NOT NULL,
  PRIMARY KEY (base_method_id, impl_method_id)
);
CREATE INDEX IF NOT EXISTS idx_impl_edges_impl ON impl_edges(impl_method_id);

CREATE TABLE IF NOT EXISTS method_explanations (
  digest TEXT PRIMARY KEY,
  explanation_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/** 返回项目默认的本地方法底图 SQLite 文件路径：<projectRoot>/.code-map/graph.sqlite */
export function resolveDefaultDbPath(projectRoot: string): string {
  return join(projectRoot, ".code-map", "graph.sqlite");
}

function ensureDbDirectory(dbPath: string): void {
  if (dbPath === ":memory:") return;
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true });
  if (basename(dir) === ".code-map") {
    const gitignorePath = join(dir, ".gitignore");
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, "*\n", "utf8");
    }
  }
}

function mapMethodRow(row: Record<string, unknown>): MethodNode {
  return {
    methodId: String(row.method_id),
    name: String(row.name),
    filePath: String(row.file_path),
    range: {
      startLine: Number(row.start_line),
      startCol: Number(row.start_col),
      endLine: Number(row.end_line),
      endCol: Number(row.end_col),
    },
    signature: String(row.signature),
    hasBody: Number(row.has_body) === 1,
    digest: row.digest === null ? null : String(row.digest),
  };
}

function mapCallEdgeRow(row: Record<string, unknown>): CallEdge {
  return {
    callerMethodId: String(row.caller_method_id),
    edgeIndex: Number(row.edge_index),
    calleeMethodId: String(row.callee_method_id),
    relLine: Number(row.rel_line),
    line: Number(row.line),
    startCol: Number(row.start_col),
    endCol: Number(row.end_col),
  };
}

function mapImplEdgeRow(row: Record<string, unknown>): ImplEdge {
  return {
    baseMethodId: String(row.base_method_id),
    implMethodId: String(row.impl_method_id),
  };
}

export class MethodGraphStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    ensureDbDirectory(dbPath);
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  /**
   * 单事务原子清空并重灌 3 张静态底图表，严禁触碰 method_explanations 缓存表。
   */
  rebuildStaticGraph(graph: ExtractedMethodGraph): void {
    const insertMethod = this.db.prepare(`
      INSERT INTO methods (
        method_id, name, file_path,
        start_line, start_col, end_line, end_col,
        signature, has_body, digest
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertCall = this.db.prepare(`
      INSERT INTO call_edges (
        caller_method_id, edge_index, callee_method_id,
        rel_line, line, start_col, end_col
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertImpl = this.db.prepare(`
      INSERT INTO impl_edges (base_method_id, impl_method_id) VALUES (?, ?)
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DELETE FROM call_edges;
        DELETE FROM impl_edges;
        DELETE FROM methods;
      `);

      for (const m of graph.methods) {
        insertMethod.run(
          m.methodId,
          m.name,
          m.filePath,
          m.range.startLine,
          m.range.startCol,
          m.range.endLine,
          m.range.endCol,
          m.signature,
          m.hasBody ? 1 : 0,
          m.digest ?? null,
        );
      }

      for (const c of graph.callEdges) {
        insertCall.run(
          c.callerMethodId,
          c.edgeIndex,
          c.calleeMethodId,
          c.relLine,
          c.line,
          c.startCol,
          c.endCol,
        );
      }

      for (const i of graph.implEdges) {
        insertImpl.run(i.baseMethodId, i.implMethodId);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 忽略回滚本身的次生异常
      }
      throw err;
    }
  }

  /** 按内容指纹 digest 写入或更新单方法 AI 加工解释。 */
  saveExplanation(
    digest: string,
    explanationJson: string,
    updatedAt: string = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO method_explanations (digest, explanation_json, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(digest, explanationJson, updatedAt);
  }

  /** 按内容指纹 digest 读取已缓存的 AI 加工解释。 */
  getExplanation(digest: string): string | null {
    const row = this.db
      .prepare("SELECT explanation_json FROM method_explanations WHERE digest = ?")
      .get(digest) as { explanation_json: string } | undefined;
    return row ? String(row.explanation_json) : null;
  }

  /** 批量判断一组 digest 中哪些已有缓存。 */
  getCachedDigestSet(digests: ReadonlyArray<string | null>): Set<string> {
    const valid = [...new Set(digests.filter((d): d is string => Boolean(d)))];
    if (valid.length === 0) return new Set();
    const placeholders = valid.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT digest FROM method_explanations WHERE digest IN (${placeholders})`)
      .all(...valid) as Array<{ digest: string }>;
    return new Set(rows.map((r) => String(r.digest)));
  }

  getStats(): GraphStoreStats {
    const count = (table: string): number => {
      const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as {
        cnt: number;
      };
      return Number(row.cnt);
    };
    return {
      methods: count("methods"),
      callEdges: count("call_edges"),
      implEdges: count("impl_edges"),
      explanations: count("method_explanations"),
    };
  }

  getMethodById(methodId: string): MethodNode | null {
    const row = this.db
      .prepare("SELECT * FROM methods WHERE method_id = ?")
      .get(methodId) as Record<string, unknown> | undefined;
    return row ? mapMethodRow(row) : null;
  }

  /** 按方法名精确匹配或按 method_id / signature / file_path 子串查找候选方法。 */
  findMethods(keyword: string, limit: number = 30): MethodNode[] {
    const pattern = `%${keyword}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM methods
         WHERE name = ? OR method_id LIKE ? OR signature LIKE ? OR file_path LIKE ?
         ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, file_path ASC, start_line ASC
         LIMIT ?`,
      )
      .all(keyword, pattern, pattern, pattern, keyword, limit) as Array<
      Record<string, unknown>
    >;
    return rows.map(mapMethodRow);
  }

  /** 用于简写选择器（如 CmsPortalController#mobileHome）匹配符号描述符后缀。 */
  findMethodsByDescriptorPrefix(descriptorPrefix: string): MethodNode[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM methods WHERE method_id LIKE ? ORDER BY file_path ASC, start_line ASC",
      )
      .all(`%${descriptorPrefix}(%`) as Array<Record<string, unknown>>;
    return rows.map(mapMethodRow);
  }

  getOutgoingCalls(callerMethodId: string): CallEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM call_edges WHERE caller_method_id = ? ORDER BY edge_index ASC",
      )
      .all(callerMethodId) as Array<Record<string, unknown>>;
    return rows.map(mapCallEdgeRow);
  }

  getIncomingCalls(calleeMethodId: string): CallEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM call_edges WHERE callee_method_id = ? ORDER BY caller_method_id ASC, edge_index ASC",
      )
      .all(calleeMethodId) as Array<Record<string, unknown>>;
    return rows.map(mapCallEdgeRow);
  }

  getImplementationsOfBase(baseMethodId: string): ImplEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM impl_edges WHERE base_method_id = ? ORDER BY impl_method_id ASC",
      )
      .all(baseMethodId) as Array<Record<string, unknown>>;
    return rows.map(mapImplEdgeRow);
  }

  getBasesOfImplementation(implMethodId: string): ImplEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM impl_edges WHERE impl_method_id = ? ORDER BY base_method_id ASC",
      )
      .all(implMethodId) as Array<Record<string, unknown>>;
    return rows.map(mapImplEdgeRow);
  }
}
