import type { MethodExplanation } from "../explain/explain-service.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CallEdge,
  ExtractedBlockGraph,
  ImplEdge,
  BlockNode,
} from "../contracts/block-graph.js";

export interface GraphStoreStats {
  blocks: number;
  callEdges: number;
  implEdges: number;
  explanations: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS blocks (
  block_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  ranges_json TEXT NOT NULL,
  signature TEXT,
  has_body INTEGER,
  digest TEXT NOT NULL,
  explanation_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_blocks_name ON blocks(name);
CREATE INDEX IF NOT EXISTS idx_blocks_file ON blocks(file_path);

CREATE TABLE IF NOT EXISTS call_edges (
  caller_block_id TEXT NOT NULL,
  edge_index INTEGER NOT NULL,
  callee_block_id TEXT NOT NULL,
  range_index INTEGER NOT NULL,
  rel_line INTEGER NOT NULL,
  line INTEGER NOT NULL,
  start_col INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  PRIMARY KEY (caller_block_id, edge_index)
);
CREATE INDEX IF NOT EXISTS idx_call_edges_callee ON call_edges(callee_block_id);

CREATE TABLE IF NOT EXISTS impl_edges (
  base_method_id TEXT NOT NULL,
  impl_method_id TEXT NOT NULL,
  PRIMARY KEY (base_method_id, impl_method_id)
);
CREATE INDEX IF NOT EXISTS idx_impl_edges_impl ON impl_edges(impl_method_id);

`;

/** 返回项目默认的本地内部块 SQLite 文件路径：<projectRoot>/.code-map/blocks.sqlite */
export function resolveDefaultDbPath(projectRoot: string): string {
  return join(projectRoot, ".code-map", "blocks.sqlite");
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

/** 将 SQLite 行还原为带缓存状态的块概要。 */
function mapBlockRow(row: Record<string, unknown>): StoredBlock {
  return {
    blockId: String(row.block_id),
    kind: row.kind as BlockNode["kind"],
    name: String(row.name),
    filePath: String(row.file_path),
    ranges: JSON.parse(String(row.ranges_json)),
    signature: row.signature === null ? undefined : String(row.signature),
    hasBody: row.has_body === null ? undefined : row.has_body === 1,
    digest: String(row.digest),
    cached: row.cached === 1,
  };
}

export interface StoredBlock extends BlockNode {
  cached: boolean;
}

const BLOCK_SUMMARY = `SELECT block_id, kind, name, file_path, ranges_json, signature, has_body,
  digest, explanation_json IS NOT NULL AS cached FROM blocks`;

function mapCallEdgeRow(row: Record<string, unknown>): CallEdge {
  return {
    callerBlockId: String(row.caller_block_id),
    edgeIndex: Number(row.edge_index),
    calleeBlockId: String(row.callee_block_id),
    rangeIndex: Number(row.range_index),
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
    // 旧库与新库的边表同名，显式传入旧路径时也不能重建它。
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='methods'").get()) {
      this.db.close();
      throw new Error("Legacy method database. Rebuild using a new blocks.sqlite file.");
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  /** 用最新索引替换内部块和边，在同一事务内保留内容未变的解释。 */
  rebuildStaticGraph(graph: ExtractedBlockGraph): void {
    // 1. 为本轮重建准备批量写入语句。
    const insertBlock = this.db.prepare(`
      INSERT INTO blocks (block_id, kind, name, file_path, ranges_json, signature, has_body, digest, explanation_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertCall = this.db.prepare(`
      INSERT INTO call_edges (
        caller_block_id, edge_index, callee_block_id,
        range_index, rel_line, line, start_col, end_col
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertImpl = this.db.prepare(`
      INSERT INTO impl_edges (base_method_id, impl_method_id) VALUES (?, ?)
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // 2. 只取出已有解释的行。指纹包含块 ID，重建后不再保留已删除块的缓存。
      const cached = new Map<string, string>();
      const explained = this.db.prepare("SELECT digest, explanation_json FROM blocks WHERE explanation_json IS NOT NULL");
      for (const row of explained.iterate()) {
        cached.set(String(row.digest), String(row.explanation_json));
      }
      this.db.exec("DELETE FROM call_edges; DELETE FROM impl_edges; DELETE FROM blocks;");

      // 3. 写入新位置和当前指纹对应的解释。
      for (const block of graph.blocks) {
        insertBlock.run(
          block.blockId, block.kind, block.name, block.filePath, JSON.stringify(block.ranges),
          block.signature ?? null, block.hasBody === undefined ? null : Number(block.hasBody),
          block.digest, cached.get(block.digest) ?? null,
        );
      }

      // 4. 重新写入调用和实现关系。
      for (const c of graph.callEdges) {
        insertCall.run(
          c.callerBlockId,
          c.edgeIndex,
          c.calleeBlockId,
          c.rangeIndex,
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

  /** 将解释中的文件行号转成相对于各自片段的偏移，再写入当前块。 */
  saveExplanation(block: BlockNode, explanation: MethodExplanation): void {
    // 1. AI 使用从 1 开始的文件行号，片段范围从 0 开始。
    const steps = explanation.steps.map(({ startLine, endLine, text, tone, calls }) => {
      const step = { text, tone, calls };
      if (startLine === undefined && endLine === undefined) return step;
      if (typeof startLine !== "number" || typeof endLine !== "number" ||
          !Number.isInteger(startLine) || !Number.isInteger(endLine)) {
        throw new RangeError("Step startLine and endLine must both be integers.");
      }
      // 左闭右开范围结束在第 0 列时，该行没有属于此段的代码。
      const rangeIndex = block.ranges.findIndex((range) =>
        startLine > range.startLine && startLine <= endLine &&
        endLine <= range.endLine + (range.endCol === 0 ? 0 : 1),
      );
      if (rangeIndex < 0) throw new RangeError(`Step lines ${startLine}-${endLine} must be within one source range.`);
      const firstLine = block.ranges[rangeIndex].startLine + 1;
      return { ...step, rangeIndex, startOffset: startLine - firstLine, endOffset: endLine - firstLine };
    });

    // 2. 仅更新这个块的当前版本。
    const update = this.db.prepare("UPDATE blocks SET explanation_json = ? WHERE block_id = ? AND digest = ?")
      .run(JSON.stringify({ ...explanation, steps }), block.blockId, block.digest);
    if (!update.changes) throw new Error("Cannot save explanation for a missing or outdated block.");
  }

  /** 根据块的最新片段位置还原步骤的文件行号，未解释时返回 null。 */
  getExplanation(block: BlockNode): MethodExplanation | null {
    // 1. 读取同一行中的解释。
    const row = this.db.prepare("SELECT explanation_json FROM blocks WHERE block_id = ? AND digest = ?")
      .get(block.blockId, block.digest);
    if (!row?.explanation_json) return null;
    const explanation = JSON.parse(String(row.explanation_json));

    // 2. 每一段可独立平移，不能统一使用整个文件的首行。
    for (const step of explanation.steps) {
      if (step.rangeIndex === undefined) continue;
      const firstLine = block.ranges[step.rangeIndex].startLine + 1;
      step.startLine = firstLine + step.startOffset;
      step.endLine = firstLine + step.endOffset;
      delete step.rangeIndex;
      delete step.startOffset;
      delete step.endOffset;
    }
    return explanation;
  }

  getStats(): GraphStoreStats {
    const count = (table: string): number => {
      const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as {
        cnt: number;
      };
      return Number(row.cnt);
    };
    return {
      blocks: count("blocks"),
      callEdges: count("call_edges"),
      implEdges: count("impl_edges"),
      explanations: count("blocks WHERE explanation_json IS NOT NULL"),
    };
  }

  getBlockById(blockId: string): StoredBlock | null {
    const row = this.db
      .prepare(`${BLOCK_SUMMARY} WHERE block_id = ?`)
      .get(blockId) as Record<string, unknown> | undefined;
    return row ? mapBlockRow(row) : null;
  }

  /** 按方法名精确匹配或按 block_id / signature / file_path 子串查找候选方法。 */
  findMethods(keyword: string, limit: number = 30): StoredBlock[] {
    const pattern = `%${keyword}%`;
    const rows = this.db
      .prepare(
        `${BLOCK_SUMMARY}
         WHERE name = ? OR block_id LIKE ? OR signature LIKE ? OR file_path LIKE ?
         ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, file_path ASC, json_extract(ranges_json, '$[0].startLine') ASC
         LIMIT ?`,
      )
      .all(keyword, pattern, pattern, pattern, keyword, limit) as Array<
      Record<string, unknown>
    >;
    return rows.map(mapBlockRow);
  }

  /** 用于简写选择器（如 CmsPortalController#mobileHome）匹配符号描述符后缀。 */
  findMethodsByDescriptorPrefix(descriptorPrefix: string): StoredBlock[] {
    const rows = this.db
      .prepare(
        `${BLOCK_SUMMARY} WHERE block_id LIKE ? ORDER BY file_path ASC, json_extract(ranges_json, '$[0].startLine') ASC`,
      )
      .all(`%${descriptorPrefix}(%`) as Array<Record<string, unknown>>;
    return rows.map(mapBlockRow);
  }

  getOutgoingCalls(callerBlockId: string): CallEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM call_edges WHERE caller_block_id = ? ORDER BY edge_index ASC",
      )
      .all(callerBlockId) as Array<Record<string, unknown>>;
    return rows.map(mapCallEdgeRow);
  }

  getIncomingCalls(calleeBlockId: string): CallEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM call_edges WHERE callee_block_id = ? ORDER BY caller_block_id ASC, edge_index ASC",
      )
      .all(calleeBlockId) as Array<Record<string, unknown>>;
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
