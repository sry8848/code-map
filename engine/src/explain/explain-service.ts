import { MethodGraphQueryService, type MethodSourceSlice } from "../graph/query-service.js";
import type { MethodGraphStore } from "../storage/sqlite-store.js";

export const MAX_IO_FIELD_DEPTH = 3;
export const VALID_STEP_TONES = ["normal", "condition", "loop", "finally", "error"] as const;
export const VALID_CALL_KINDS = ["certain", "conditional", "bridge"] as const;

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

export interface MethodExplanationStep {
  /** 可选的文件绝对行号，从 1 开始，首尾行均包含。 */
  startLine?: number;
  endLine?: number;
  text: string;
  tone: StepTone;
  calls?: StepCallBinding[];
}

export interface MethodExplanation {
  meaning: string;
  input: IoSection;
  output: IoSection;
  steps: MethodExplanationStep[];
}

export interface PrepareOptions {
  /** 为 true 时忽略已有缓存，强制将所有传入方法放入 pending 重刷 */
  force?: boolean;
}

export interface PrepareResult {
  cached: Array<{ blockId: string; name: string; digest: string; explanation: MethodExplanation }>;
  pending: Array<{
    blockId: string;
    name: string;
    filePath: string;
    signature?: string;
    hasBody?: boolean;
    digest: string;
    startLine: number;
    endLine: number;
    numberedSource: string;
    calls: MethodSourceSlice["calls"];
  }>;
}

export interface SaveExplanationItem {
  method: string;
  digest?: string;
  explanation: unknown;
}

export interface SaveResult {
  saved: Array<{
    index: number;
    blockId: string;
    digest: string;
    /** 静态底图存在但本次 steps 未绑定的调用序号，仅供提醒不阻断落库 */
    unreferencedEdgeIndexes: number[];
  }>;
  failed: Array<{ index: number; method: string; blockId?: string; errors: string[] }>;
}

/**
 * 面向宿主 Agent 与外部调度器的单方法加工服务（差量领题 prepare + 校验入库 save）。
 */
export class ExplainService {
  private readonly queryService: MethodGraphQueryService;

  constructor(
    private readonly store: MethodGraphStore,
    projectRoot: string,
  ) {
    this.queryService = new MethodGraphQueryService(store, projectRoot);
  }

  /**
   * 批量差量领题：拦截磁盘过期方法，已缓存的直接返回原版 explanation，未缓存的打包返回带行号源码与调用点。
   */
  prepare(selectors: readonly string[], options: PrepareOptions = {}): PrepareResult {
    // 1. 解析选择器并按 blockId 去重保序。
    const uniqueMethodIds: string[] = [];
    const seen = new Set<string>();
    for (const sel of selectors) {
      const { blockId } = this.queryService.resolveMethod(sel);
      if (!seen.has(blockId)) {
        seen.add(blockId);
        uniqueMethodIds.push(blockId);
      }
    }

    // 2. 批量切取源码并拦截磁盘已修改但未 rebuild 的过期方法。
    const slices = this.queryService.getMethodSources(uniqueMethodIds);
    const staleSlices = slices.filter((s) => s.stale);
    if (staleSlices.length > 0) {
      const details = staleSlices
        .map((s) => `  - ${s.method.blockId} (${s.method.filePath}:${s.startLine})`)
        .join("\n");
      throw new Error(
        `Stale methods detected (source changed on disk; run "rebuild" first):\n${details}`,
      );
    }

    // 3. 按缓存命中情况分流：已缓存直接原样返回，未缓存或强制刷新进入 pending。
    const cached: PrepareResult["cached"] = [];
    const pending: PrepareResult["pending"] = [];
    for (const slice of slices) {
      const { method } = slice;
      if (!options.force && slice.cached) {
        // 数据库中的解释在 save 入口已做过完整校验，此处直接解析不重复校验。
        const explanation = this.store.getExplanation(method)!;
        cached.push({ blockId: method.blockId, name: method.name, digest: method.digest, explanation });
        continue;
      }

      pending.push({
        blockId: method.blockId,
        name: method.name,
        filePath: method.filePath,
        signature: method.signature,
        hasBody: method.hasBody,
        digest: method.digest,
        startLine: slice.startLine,
        endLine: slice.endLine,
        numberedSource: slice.numberedSource!,
        calls: slice.calls,
      });
    }

    return { cached, pending };
  }

  /**
   * 批量校验并保存单方法解释：逐条独立处理，合法项立即持久化，失败项汇总精确字段错误路径。
   */
  save(items: readonly SaveExplanationItem[]): SaveResult {
    const saved: SaveResult["saved"] = [];
    const failed: SaveResult["failed"] = [];

    // 1. 逐条解析方法、核对新鲜度与指纹、校验解释结构，按结果分别落库或记入失败清单。
    items.forEach((item, index) => {
      let slice: MethodSourceSlice;
      try {
        [slice] = this.queryService.getMethodSources([item.method]);
      } catch (err) {
        failed.push({ index, method: item.method, errors: [err instanceof Error ? err.message : String(err)] });
        return;
      }

      const { method } = slice;
      const errors: string[] = [];
      if (slice.stale) {
        errors.push(`method: source file "${method.filePath}" is stale on disk; run "rebuild" first`);
      }
      if (item.digest !== undefined && item.digest !== method.digest) {
        errors.push(`digest: mismatch (expected "${method.digest}", got "${item.digest}")`);
      }

      const validation = validateMethodExplanation(item.explanation, slice.calls.length);
      errors.push(...validation.errors);
      if (errors.length > 0) {
        failed.push({ index, method: item.method, blockId: method.blockId, errors });
        return;
      }

      try {
        this.store.saveExplanation(method, item.explanation as MethodExplanation);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        failed.push({ index, method: item.method, blockId: method.blockId, errors: [err.message] });
        return;
      }
      const referenced = new Set(validation.referencedEdgeIndexes);
      saved.push({
        index,
        blockId: method.blockId,
        digest: method.digest,
        unreferencedEdgeIndexes: slice.calls.map((c) => c.edgeIndex).filter((idx) => !referenced.has(idx)),
      });
    });

    return { saved, failed };
  }
}

/**
 * 入口一次性校验 AI 提交的单方法解释，收集全部精确字段路径错误与已引用的调用序号。
 */
export function validateMethodExplanation(
  raw: unknown,
  callEdgeCount: number,
): { errors: string[]; referencedEdgeIndexes: number[] } {
  const errors: string[] = [];
  const referencedEdgeIndexes: number[] = [];
  if (!isObject(raw)) return { errors: ["explanation: must be a JSON object"], referencedEdgeIndexes };

  // 1. 校验职责描述与对称输入/输出结构。
  if (!isNonEmptyString(raw.meaning)) errors.push("meaning: must be a non-empty string");
  validateIoSection(raw.input, "input", errors);
  validateIoSection(raw.output, "output", errors);

  // 2. 校验业务步骤及调用点绑定（不越界、同方法内不重复绑定）。
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push("steps: must be a non-empty array");
    return { errors, referencedEdgeIndexes };
  }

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
    if (step.calls !== undefined) {
      validateStepCalls(step.calls, stepPath, stepIdx, callEdgeCount, seenEdgeToStep, referencedEdgeIndexes, errors);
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
  callEdgeCount: number,
  seenEdgeToStep: Map<number, number>,
  referencedEdgeIndexes: number[],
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
    } else if (callEdgeCount === 0 || idx < 0 || idx >= callEdgeCount) {
      const hint = callEdgeCount === 0
        ? "method has 0 call edges"
        : `out of range [0, ${callEdgeCount - 1}] (method has ${callEdgeCount} call edges)`;
      errors.push(`${callPath}.edgeIndex: ${idx} ${hint}`);
    } else if (seenEdgeToStep.has(idx)) {
      errors.push(`${callPath}.edgeIndex: duplicate edgeIndex ${idx} (already bound in steps[${seenEdgeToStep.get(idx)}])`);
    } else {
      seenEdgeToStep.set(idx, stepIdx);
      referencedEdgeIndexes.push(idx);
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
