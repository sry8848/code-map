import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Occurrence } from "@scip-code/scip";
import type { BlockNode, CallEdge, SourceRange } from "../contracts/block-graph.js";
import { computeBlockDigest } from "../graph/block-source.js";

export interface ExtractOptions {
  includeTests?: boolean;
}

/** 把 SCIP 的两种坐标编码转换成统一范围。 */
export function readRange(
  typed: Occurrence["typedRange"] | Occurrence["typedEnclosingRange"],
  compact: readonly number[],
): SourceRange | null {
  if (typed.case === "singleLineRange" || typed.case === "singleLineEnclosingRange") {
    const v = typed.value;
    return {
      startLine: v.line,
      startCol: v.startCharacter,
      endLine: v.line,
      endCol: v.endCharacter,
    };
  }
  if (typed.case === "multiLineRange" || typed.case === "multiLineEnclosingRange") {
    const v = typed.value;
    return {
      startLine: v.startLine,
      startCol: v.startCharacter,
      endLine: v.endLine,
      endCol: v.endCharacter,
    };
  }
  if (compact.length === 3) {
    return {
      startLine: compact[0],
      startCol: compact[1],
      endLine: compact[0],
      endCol: compact[2],
    };
  }
  if (compact.length === 4) {
    return {
      startLine: compact[0],
      startCol: compact[1],
      endLine: compact[2],
      endCol: compact[3],
    };
  }
  return null;
}

/** 判断内层范围是否完整落在外层的行列范围内。 */
export function containsRange(outer: SourceRange, inner: SourceRange): boolean {
  const startsInside =
    inner.startLine > outer.startLine ||
    (inner.startLine === outer.startLine && inner.startCol >= outer.startCol);
  const endsInside =
    inner.endLine < outer.endLine ||
    (inner.endLine === outer.endLine && inner.endCol <= outer.endCol);
  return startsInside && endsInside;
}

/** 局部符号只在当前文件有效，加入项目相对路径后再作为 ID。 */
export function normalizeSymbol(symbol: string, filePath: string): string {
  return symbol.startsWith("local ") ? `local:${filePath}#${symbol}` : symbol;
}

/** 先比较起点，再比较终点，按源码位置排序。 */
export function compareRanges(a: SourceRange, b: SourceRange): number {
  return (
    a.startLine - b.startLine ||
    a.startCol - b.startCol ||
    a.endLine - b.endLine ||
    a.endCol - b.endCol
  );
}

/** 判断目标是否在给定目录内，支持目录本身。 */
export function isWithinDirectory(directory: string, path: string): boolean {
  const localPath = relative(directory, path);
  return !isAbsolute(localPath) && localPath !== ".." && !localPath.startsWith(".." + sep);
}

/** 准备索引产物目录，默认的 .code-map 目录由 Git 忽略。 */
export function ensureScipOutputDirectory(outputPath: string): void {
  const dir = dirname(outputPath);
  mkdirSync(dir, { recursive: true });
  if (basename(dir) === ".code-map") {
    const gitignorePath = join(dir, ".gitignore");
    if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, "*\n", "utf8");
  }
}

export interface CallSite {
  calleeBlockId: string;
  range: SourceRange;
  rangeIndex: number;
}

/** 为块内调用按源码位置编号，用这些调用和分段源码计算该块指纹。 */
export function indexBlockCalls(block: BlockNode, sources: string[], sites: CallSite[]): CallEdge[] {
  // 1. 同一对方法在不同位置的调用各自保留。
  sites.sort((a, b) => compareRanges(a.range, b.range) || a.calleeBlockId.localeCompare(b.calleeBlockId));
  const edges = sites.map(({ calleeBlockId, range, rangeIndex }, edgeIndex) => ({
    callerBlockId: block.blockId,
    calleeBlockId,
    edgeIndex,
    rangeIndex,
    relLine: range.startLine - block.ranges[rangeIndex].startLine,
    line: range.startLine,
    startCol: range.startCol,
    endCol: range.endCol,
  }));

  // 2. 使用片段内相对位置，使整段平移后的缓存仍可复用。
  block.digest = computeBlockDigest(block.blockId, sources, edges);
  return edges;
}
