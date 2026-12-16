import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BlockNode, CallEdge, SourceRange } from "../contracts/block-graph.js";

export interface SourceFileBuffer {
  text: string;
  lineStarts: number[];
  lineLengths: number[];
}

/** 读取源文件，记录每行起点与去掉换行符后的长度，供各片段共享。 */
export function loadSourceBuffer(absPath: string): SourceFileBuffer {
  const text = readFileSync(absPath, "utf8");
  const lineStarts = [0];
  const lineLengths: number[] = [];
  for (const match of text.matchAll(/\r?\n/g)) {
    const idx = match.index!;
    lineLengths.push(idx - lineStarts[lineStarts.length - 1]);
    lineStarts.push(idx + match[0].length);
  }
  lineLengths.push(text.length - lineStarts[lineStarts.length - 1]);
  return { text, lineStarts, lineLengths };
}

/** 按 0-based 左闭右开 SourceRange 精确切出原始源码片段。 */
export function sliceSourceByRange(buf: SourceFileBuffer, range: SourceRange): string {
  const { text, lineStarts, lineLengths } = buf;
  const { startLine, startCol, endLine, endCol } = range;
  if (
    lineLengths[startLine] === undefined ||
    lineLengths[endLine] === undefined ||
    startCol < 0 ||
    startCol > lineLengths[startLine] ||
    endCol < 0 ||
    endCol > lineLengths[endLine] ||
    endLine < startLine ||
    (endLine === startLine && endCol < startCol)
  ) {
    throw new Error(
      `SCIP range out of bounds: [${startLine}:${startCol} - ${endLine}:${endCol}]`,
    );
  }
  return text.slice(lineStarts[startLine] + startCol, lineStarts[endLine] + endCol);
}

/** 一次读取文件，按索引中的片段顺序返回各段原始源码。 */
export function readBlockSources(projectRoot: string, filePath: string, ranges: SourceRange[]): string[] {
  const buf = loadSourceBuffer(join(projectRoot, filePath));
  return ranges.map((range) => sliceSourceByRange(buf, range));
}

/** 用块身份、分段源码和按位置排序的调用计算解释缓存指纹。 */
export function computeBlockDigest(blockId: string, sources: string[], calls: CallEdge[]): string {
  // 1. 保留片段边界，统一换行符。
  const payload = JSON.stringify({
    blockId,
    sources: sources.map((source) => source.replace(/\r\n/g, "\n")),
    // 中间的方法增删行时，后续片段的绝对行号会改变。
    calls: calls.map((call) => [call.rangeIndex, call.relLine, call.calleeBlockId]),
  });
  // 2. 对完整内容计算 SHA-256。
  return createHash("sha256").update(payload).digest("hex");
}

/** 按块的源码段和对应调用核对指纹，新鲜时返回所有原始片段。 */
export function readFreshBlockSources(projectRoot: string, block: BlockNode, calls: CallEdge[]): string[] | null {
  let sources: string[];
  try {
    sources = readBlockSources(projectRoot, block.filePath, block.ranges);
  } catch {
    // 文件删除或旧范围超出当前文件时，需要先重建索引。
    return null;
  }
  return computeBlockDigest(block.blockId, sources, calls) === block.digest ? sources : null;
}

/** 判断步骤的首尾文件行号是否都落在同一源码段内。 */
export function containsStepLines(range: SourceRange, startLine: number, endLine: number): boolean {
  // 左闭右开范围结束在第 0 列时，该行没有属于此段的代码。
  return startLine > range.startLine && startLine <= endLine &&
    endLine <= range.endLine + (range.endCol === 0 ? 0 : 1);
}
