import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { BlockNode } from "../contracts/block-graph.js";
import type { MethodExplanation, MethodExplanationStep } from "../explain/explain-service.js";

// 缓存相对于各段的偏移，文件中间的方法增删行后仍能定位后续步骤。
type CachedStep = Omit<MethodExplanationStep, "startLine" | "endLine"> & (
  | { rangeIndex: number; startOffset: number; endOffset: number }
  | { rangeIndex?: undefined }
);

export type CachedExplanation = Omit<MethodExplanation, "steps"> & { steps: CachedStep[] };

export const blocks = sqliteTable("blocks", {
  blockId: text("block_id").primaryKey(),
  kind: text("kind").$type<BlockNode["kind"]>().notNull(),
  name: text("name").notNull(),
  filePath: text("file_path").notNull(),
  ranges: text("ranges_json", { mode: "json" }).$type<BlockNode["ranges"]>().notNull(),
  signature: text("signature"),
  hasBody: integer("has_body", { mode: "boolean" }),
  digest: text("digest").notNull(),
  explanation: text("explanation_json", { mode: "json" }).$type<CachedExplanation>(),
}, (table) => [
  index("idx_blocks_name").on(table.name),
  index("idx_blocks_file").on(table.filePath),
]);

export const callEdges = sqliteTable("call_edges", {
  callerBlockId: text("caller_block_id").notNull(),
  edgeIndex: integer("edge_index").notNull(),
  calleeBlockId: text("callee_block_id").notNull(),
  rangeIndex: integer("range_index").notNull(),
  relLine: integer("rel_line").notNull(),
  line: integer("line").notNull(),
  startCol: integer("start_col").notNull(),
  endCol: integer("end_col").notNull(),
}, (table) => [
  primaryKey({ columns: [table.callerBlockId, table.edgeIndex] }),
  index("idx_call_edges_callee").on(table.calleeBlockId),
]);

export const implEdges = sqliteTable("impl_edges", {
  baseMethodId: text("base_method_id").notNull(),
  implMethodId: text("impl_method_id").notNull(),
}, (table) => [
  primaryKey({ columns: [table.baseMethodId, table.implMethodId] }),
  index("idx_impl_edges_impl").on(table.implMethodId),
]);
