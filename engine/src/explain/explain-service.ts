import type { BlockNode, CallEdge } from "../contracts/block-graph.js";
import { containsStepLines, readFreshBlockSources } from "../graph/block-source.js";
import type { BlockGraphStore } from "../storage/sqlite-store.js";

export const MAX_IO_FIELD_DEPTH = 3;
export const VALID_STEP_TONES = ["normal", "condition", "loop", "finally", "error"] as const;
export const VALID_CALL_KINDS = ["certain", "conditional"] as const;

export type StepTone = (typeof VALID_STEP_TONES)[number];
export type CallKind = (typeof VALID_CALL_KINDS)[number];

const STEP_TONES = new Set<string>(VALID_STEP_TONES);
const CALL_KINDS = new Set<string>(VALID_CALL_KINDS);

export interface IoField {
  name: string;
  type?: string;
  desc: string;
  fields?: IoField[];
}

export interface IoSection {
  summary: string;
  items?: IoField[];
}

export interface StepCallBinding {
  edgeIndex: number;
  kind: CallKind;
  tag?: string;
  label: string;
}

export interface BlockExplanationStep {
  /** 从 1 开始的文件绝对行号，首尾均包含。旧缓存可能缺少位置。 */
  startLine?: number;
  endLine?: number;
  text: string;
  tone: StepTone;
  calls?: StepCallBinding[];
}

export interface BlockExplanation {
  meaning: string;
  input?: IoSection;
  output?: IoSection;
  steps: BlockExplanationStep[];
}

export interface SaveResult {
  saved: Array<{
    index: number;
    blockId: string;
    digest: string;
    /** 静态图存在但解释未绑定的调用编号。 */
    unreferencedEdgeIndexes: number[];
  }>;
  failed: Array<{ index: number; blockId?: string; errors: string[] }>;
}

export class ExplainService {
  constructor(
    private readonly store: BlockGraphStore,
    private readonly projectRoot: string,
  ) {}

  /** 逐项验证 AI 的解释和指纹，保存成功项并报告各项结果。 */
  save(items: readonly unknown[]): SaveResult {
    const saved: SaveResult["saved"] = [];
    const failed: SaveResult["failed"] = [];
    const savedIds = new Set<string>();

    for (const [index, item] of items.entries()) {
      // 1. 用提交的完整 ID 查找块，并拒绝本批次已经成功写入的 ID。
      if (!isObject(item) || !isNonEmptyString(item.blockId)) {
        failed.push({ index, errors: ["blockId: must be a non-empty string"] });
        continue;
      }
      const { blockId } = item;
      const block = this.store.getBlockById(blockId);
      if (!block || savedIds.has(blockId)) {
        const error = block ? "duplicate blockId in this batch" : "block not found for this ID";
        failed.push({ index, blockId, errors: [`blockId: ${error}`] });
        continue;
      }

      // 2. 核对库中指纹和磁盘上的源码，校验解释和关联的调用编号。
      const edges = this.store.getOutgoingCalls(blockId);
      const { errors, referencedEdgeIndexes } = validateBlockExplanation(item.explanation, block, edges);
      if (item.digest !== block.digest) errors.push(`digest: must match the current block digest "${block.digest}"`);
      if (readFreshBlockSources(this.projectRoot, block, edges) === null) {
        errors.push(`Source file "${block.filePath}" is stale on disk. Run "index" first.`);
      }
      if (errors.length > 0) {
        failed.push({ index, blockId, errors });
        continue;
      }

      // 3. 只写入解释字段，并列出没有绑定到步骤的静态调用。
      const { meaning, input, output, steps } = item.explanation as BlockExplanation;
      try {
        this.store.saveExplanation(block, {
          meaning,
          ...(block.kind === "method" ? { input: pickIo(input!), output: pickIo(output!) } : {}),
          steps: steps.map(({ text, tone, startLine, endLine, calls }) => ({
            text, tone, startLine, endLine,
            calls: calls?.map(({ edgeIndex, kind, tag, label }) => ({ edgeIndex, kind, tag, label })),
          })),
        });
      } catch (error) {
        failed.push({ index, blockId, errors: [error instanceof Error ? error.message : String(error)] });
        continue;
      }
      savedIds.add(blockId);
      saved.push({
        index, blockId, digest: block.digest,
        unreferencedEdgeIndexes: edges.map((edge) => edge.edgeIndex).filter((idx) => !referencedEdgeIndexes.has(idx)),
      });
    }

    return { saved, failed };
  }
}

/** 提取输入输出的解释字段，过滤 AI 可能附带的其他信息。 */
function pickIo({ summary, items }: IoSection): IoSection {
  const field = ({ name, type, desc, fields }: IoField): IoField => ({
    name, type, desc, fields: fields?.map(field),
  });
  return { summary, items: items?.map(field) };
}

/**
 * 入口一次性校验 AI 提交的内部块解释，收集全部精确字段路径错误与已引用的调用序号。
 */
export function validateBlockExplanation(
  raw: unknown,
  block: BlockNode,
  edges: CallEdge[],
): { errors: string[]; referencedEdgeIndexes: Set<number> } {
  const errors: string[] = [];
  const referencedEdgeIndexes = new Set<number>();
  if (!isObject(raw)) return { errors: ["explanation: must be a JSON object"], referencedEdgeIndexes };

  // 1. 校验职责描述与对称输入/输出结构。
  if (!isNonEmptyString(raw.meaning)) errors.push("meaning: must be a non-empty string");
  if (block.kind === "method") {
    validateIoSection(raw.input, "input", errors);
    validateIoSection(raw.output, "output", errors);
  }

  // 2. 校验业务步骤及调用点绑定（位置落在源码片段内、同一块内不重复绑定）。
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push("steps: must be a non-empty array");
    return { errors, referencedEdgeIndexes };
  }

  const edgeIndexes = new Set(edges.map(({ edgeIndex }) => edgeIndex));
  const seenEdgeToStep = new Map<number, number>();
  raw.steps.forEach((step, stepIdx) => {
    const stepPath = `steps[${stepIdx}]`;
    if (!isObject(step)) {
      errors.push(`${stepPath}: must be an object`);
      return;
    }
    if (!isNonEmptyString(step.text)) errors.push(`${stepPath}.text: must be a non-empty string`);
    if (typeof step.tone !== "string" || !STEP_TONES.has(step.tone)) {
      errors.push(`${stepPath}.tone: must be one of ${VALID_STEP_TONES.join(" | ")}, got ${JSON.stringify(step.tone)}`);
    }
    const { startLine, endLine } = step;
    if (typeof startLine !== "number" || !Number.isInteger(startLine) ||
        typeof endLine !== "number" || !Number.isInteger(endLine)) {
      errors.push(`${stepPath}: startLine and endLine must both be integers`);
    } else if (!block.ranges.some((range) => containsStepLines(range, startLine, endLine))) {
      errors.push(`${stepPath}: lines ${startLine}-${endLine} must be within one source range`);
    }
    if (step.calls !== undefined) {
      validateStepCalls(step.calls, stepPath, stepIdx, edgeIndexes, seenEdgeToStep, referencedEdgeIndexes, errors);
    }
  });

  return { errors, referencedEdgeIndexes };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateIoSection(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${path}: must be an object with "summary" and optional "items"`);
    return;
  }
  if (!isNonEmptyString(value.summary)) errors.push(`${path}.summary: must be a non-empty string`);
  if (value.items !== undefined) validateIoFields(value.items, `${path}.items`, 1, errors);
}

function validateIoFields(items: unknown, path: string, depth: number, errors: string[]): void {
  if (!Array.isArray(items)) {
    errors.push(`${path}: must be an array`);
    return;
  }
  if (depth > MAX_IO_FIELD_DEPTH) {
    if (items.length > 0) errors.push(`${path}: exceeds max nesting depth of ${MAX_IO_FIELD_DEPTH}`);
    return;
  }
  items.forEach((entry, idx) => {
    const itemPath = `${path}[${idx}]`;
    if (!isObject(entry)) {
      errors.push(`${itemPath}: must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.name)) errors.push(`${itemPath}.name: must be a non-empty string`);
    if (entry.type !== undefined && !isNonEmptyString(entry.type)) {
      errors.push(`${itemPath}.type: when provided, must be a non-empty string`);
    }
    if (!isNonEmptyString(entry.desc)) errors.push(`${itemPath}.desc: must be a non-empty string`);
    if (entry.fields !== undefined) validateIoFields(entry.fields, `${itemPath}.fields`, depth + 1, errors);
  });
}

function validateStepCalls(
  calls: unknown,
  stepPath: string,
  stepIdx: number,
  edgeIndexes: ReadonlySet<number>,
  seenEdgeToStep: Map<number, number>,
  referencedEdgeIndexes: Set<number>,
  errors: string[],
): void {
  if (!Array.isArray(calls)) {
    errors.push(`${stepPath}.calls: must be an array`);
    return;
  }
  calls.forEach((call, callIdx) => {
    const callPath = `${stepPath}.calls[${callIdx}]`;
    if (!isObject(call)) {
      errors.push(`${callPath}: must be an object`);
      return;
    }
    const idx = call.edgeIndex;
    if (typeof idx !== "number" || !Number.isInteger(idx)) {
      errors.push(`${callPath}.edgeIndex: must be an integer, got ${JSON.stringify(idx)}`);
    } else if (!edgeIndexes.has(idx)) {
      errors.push(`${callPath}.edgeIndex: no static call with index ${idx}`);
    } else if (seenEdgeToStep.has(idx)) {
      errors.push(`${callPath}.edgeIndex: duplicate edgeIndex ${idx} (already bound in steps[${seenEdgeToStep.get(idx)}])`);
    } else {
      seenEdgeToStep.set(idx, stepIdx);
      referencedEdgeIndexes.add(idx);
    }

    if (typeof call.kind !== "string" || !CALL_KINDS.has(call.kind)) {
      errors.push(`${callPath}.kind: must be one of ${VALID_CALL_KINDS.join(" | ")}, got ${JSON.stringify(call.kind)}`);
    }
    if (call.tag !== undefined && !isNonEmptyString(call.tag)) {
      errors.push(`${callPath}.tag: when provided, must be a non-empty string`);
    }
    if (!isNonEmptyString(call.label)) errors.push(`${callPath}.label: must be a non-empty string`);
  });
}
