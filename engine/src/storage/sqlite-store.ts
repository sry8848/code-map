import { containsStepLines } from "../graph/block-source.js";
import type { BlockExplanation, BlockExplanationStep } from "../explain/explain-service.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { and, count, desc, eq, getTableColumns, isNotNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { blocks, callEdges, implEdges, type CachedExplanation } from "./schema.js";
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

export interface StoredBlock extends BlockNode {
  cached: boolean;
  meaning: string | null;
}

/** 已有缓存的步骤可能没有行号。读出时保留原内容，由 build 报告缺失的位置。 */
type StoredExplanation = Omit<BlockExplanation, "steps"> & {
  steps: Array<BlockExplanationStep | Omit<BlockExplanationStep, "startLine" | "endLine">>;
};

// 概要查询只判断解释是否存在，不加载整段 JSON。
const { explanation, ...blockColumns } = getTableColumns(blocks);
const meaning = sql<string | null>`json_extract(${explanation}, '$.meaning')`;
const summary = { ...blockColumns, cached: sql`${explanation} is not null`.mapWith(Boolean), meaning };
const firstLine = sql`json_extract(${blocks.ranges}, '$[0].startLine')`;

/** 将 SQLite 的可空列转换为内部块的可选字段。 */
function toBlock(row: Omit<typeof blocks.$inferSelect, "explanation"> & Pick<StoredBlock, "cached" | "meaning">): StoredBlock {
  return { ...row, signature: row.signature ?? undefined, hasBody: row.hasBody ?? undefined };
}

export class BlockGraphStore {
  private readonly db;

  /** 打开指定数据库，仅在首次创建时执行由 Drizzle Kit 生成的表结构。 */
  constructor(readonly dbPath: string) {
    // 1. 检查已有表，旧方法库与新库的边表同名，不能混用。
    ensureDbDirectory(dbPath);
    this.db = drizzle(dbPath);
    const client = this.db.$client;
    const tables = client.pragma("table_list") as { name: string }[];
    if (tables.some(({ name }) => name === "methods")) {
      client.close();
      throw new Error("Legacy method database. Run the index command using a new blocks.sqlite file.");
    }

    // 2. 已有 blocks.sqlite 继续使用原表和缓存。
    client.pragma("journal_mode = WAL");
    client.pragma("busy_timeout = 5000");
    if (!tables.some(({ name }) => name === "blocks")) {
      const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");
      this.db.transaction(() => client.exec(schema));
    }
  }

  /** 关闭当前 SQLite 连接。 */
  close(): void {
    this.db.$client.close();
  }

  /** 在一个事务中替换静态图，保留指纹未变的块解释。 */
  rebuildStaticGraph(graph: ExtractedBlockGraph): void {
    this.db.transaction((tx) => {
      // 1. 只读取有解释的块。指纹中已经包含块 ID。
      const cached = new Map<string, CachedExplanation | null>();
      const rows = tx.select({ digest: blocks.digest, explanation }).from(blocks).where(isNotNull(explanation)).all();
      for (const row of rows) cached.set(row.digest, row.explanation);

      // 2. 清空旧图，写入新位置和仍可复用的解释。
      tx.delete(callEdges).run();
      tx.delete(implEdges).run();
      tx.delete(blocks).run();
      for (const block of graph.blocks) {
        tx.insert(blocks).values({ ...block, explanation: cached.get(block.digest) }).run();
      }

      // 3. 写入当前源码的调用和实现关系。
      for (const call of graph.callEdges) tx.insert(callEdges).values(call).run();
      for (const impl of graph.implEdges) tx.insert(implEdges).values(impl).run();
    }, { behavior: "immediate" });
  }

  /** 将解释中的文件行号转成相对于各自片段的偏移，再写入当前块。 */
  saveExplanation(block: BlockNode, explanation: BlockExplanation): void {
    // 1. AI 使用从 1 开始的文件行号，片段范围从 0 开始。
    const steps = explanation.steps.map(({ startLine, endLine, text, tone, calls }) => {
      if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
        throw new RangeError("Step startLine and endLine must both be integers.");
      }
      const rangeIndex = block.ranges.findIndex((range) => containsStepLines(range, startLine, endLine));
      if (rangeIndex < 0) throw new RangeError(`Step lines ${startLine}-${endLine} must be within one source range.`);
      const firstLine = block.ranges[rangeIndex].startLine + 1;
      return { text, tone, calls, rangeIndex, startOffset: startLine - firstLine, endOffset: endLine - firstLine };
    });
    // 2. 只允许更新对应块的当前版本。
    const update = this.db.update(blocks).set({ explanation: { ...explanation, steps } })
      .where(and(eq(blocks.blockId, block.blockId), eq(blocks.digest, block.digest))).run();
    if (!update.changes) throw new Error("Cannot save explanation for a missing or outdated block.");
  }

  /** 读取当前块的解释，根据最新片段位置恢复文件行号。 */
  getExplanation(block: BlockNode): StoredExplanation | null {
    // 1. 只加载匹配当前指纹的解释。
    const cached = this.db.select({ explanation }).from(blocks)
      .where(and(eq(blocks.blockId, block.blockId), eq(blocks.digest, block.digest))).get()?.explanation;
    if (!cached) return null;

    // 2. 每个片段独立平移，按各自的首行恢复绝对位置。
    const steps = cached.steps.map((step) => {
      if (step.rangeIndex === undefined) return step;
      const { rangeIndex, startOffset, endOffset, ...content } = step;
      const first = block.ranges[rangeIndex].startLine + 1;
      return { ...content, startLine: first + startOffset, endLine: first + endOffset };
    });
    return { ...cached, steps };
  }

  /** 返回当前图的块、边和缓存数量。 */
  getStats(): GraphStoreStats {
    return {
      blocks: this.db.select({ n: count() }).from(blocks).get()!.n,
      callEdges: this.db.select({ n: count() }).from(callEdges).get()!.n,
      implEdges: this.db.select({ n: count() }).from(implEdges).get()!.n,
      explanations: this.db.select({ n: count(explanation) }).from(blocks).get()!.n,
    };
  }

  /** 按完整 ID 查询块概要，未找到时返回 null。 */
  getBlockById(blockId: string): StoredBlock | null {
    const row = this.db.select(summary).from(blocks).where(eq(blocks.blockId, blockId)).get();
    return row ? toBlock(row) : null;
  }

  /** 按名称、符号、签名、路径和解释简介检索，名称完全相同的块优先。 */
  findBlocks(keyword: string, limit: number = 30): StoredBlock[] {
    // 百分号和下划线也可能出现在块名中，所以按字面文本匹配。
    const contains = (column: SQLWrapper) =>
      sql`instr(lower(${column}), lower(${keyword})) > 0`;
    const exactName = eq(blocks.name, keyword);
    return this.db.select(summary).from(blocks)
      .where(or(exactName, contains(blocks.name), contains(blocks.blockId), contains(blocks.signature),
        contains(blocks.filePath), contains(meaning)))
      .orderBy(desc(exactName), blocks.filePath, firstLine, blocks.blockId).limit(limit).all().map(toBlock);
  }

  /** 按文件路径读取顶层代码块概要，用于方法查询时附带上下文。 */
  getCodeBlocksInFile(filePath: string): StoredBlock[] {
    return this.db.select(summary).from(blocks)
      .where(and(eq(blocks.filePath, filePath), eq(blocks.kind, "code")))
      .orderBy(firstLine, blocks.blockId).all().map(toBlock);
  }

  /** 返回调用方按源码顺序排列的出边。 */
  getOutgoingCalls(callerBlockId: string): CallEdge[] {
    return this.db.select().from(callEdges).where(eq(callEdges.callerBlockId, callerBlockId))
      .orderBy(callEdges.edgeIndex).all();
  }

  /** 返回指向目标块的调用，按调用方和调用编号排序。 */
  getIncomingCalls(calleeBlockId: string): CallEdge[] {
    return this.db.select().from(callEdges).where(eq(callEdges.calleeBlockId, calleeBlockId))
      .orderBy(callEdges.callerBlockId, callEdges.edgeIndex).all();
  }

  /** 查询接口或基方法对应的实现。 */
  getImplementationsOfBase(baseMethodId: string): ImplEdge[] {
    return this.db.select().from(implEdges).where(eq(implEdges.baseMethodId, baseMethodId))
      .orderBy(implEdges.implMethodId).all();
  }

  /** 反查实现方法对应的接口或基方法。 */
  getBasesOfImplementation(implMethodId: string): ImplEdge[] {
    return this.db.select().from(implEdges).where(eq(implEdges.implMethodId, implMethodId))
      .orderBy(implEdges.baseMethodId).all();
  }
}
