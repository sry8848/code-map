import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import {
  IndexSchema,
  PositionEncoding,
  SymbolRole,
  type Occurrence,
} from "@scip-code/scip";
import type {
  CallEdge,
  ExtractedMethodGraph,
  ImplEdge,
  JavaTypeKind,
  MethodNode,
  SourceRange,
  TypeNode,
} from "../../contracts/method-graph.js";

export interface ExtractOptions {
  /** 是否纳入 src/test/ 下的测试源码，默认 false */
  includeTests?: boolean;
}

interface SourceFileBuffer {
  text: string;
  lineStarts: number[];
  lineLengths: number[];
}

function loadSourceBuffer(absPath: string): SourceFileBuffer {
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

/** 直接从磁盘文件按 SourceRange 读取方法源码。 */
export function readMethodSourceFromDisk(
  projectRoot: string,
  filePath: string,
  range: SourceRange,
): string {
  const buf = loadSourceBuffer(join(projectRoot, filePath));
  return sliceSourceByRange(buf, range);
}

/** 计算方法内容寻址指纹（行号平移与 CRLF/LF 差异均不影响结果）。 */
export function computeMethodDigest(
  rawMethodSource: string,
  orderedCalls: ReadonlyArray<{ relLine: number; calleeMethodId: string }>,
): string {
  const normalizedSource = rawMethodSource.replace(/\r\n/g, "\n");
  const payload = JSON.stringify({
    v: 1,
    src: normalizedSource,
    calls: orderedCalls.map((c) => [c.relLine, c.calleeMethodId]),
  });
  return createHash("sha256").update(payload).digest("hex");
}

function readRange(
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

function containsRange(outer: SourceRange, inner: SourceRange): boolean {
  const startsInside =
    inner.startLine > outer.startLine ||
    (inner.startLine === outer.startLine && inner.startCol >= outer.startCol);
  const endsInside =
    inner.endLine < outer.endLine ||
    (inner.endLine === outer.endLine && inner.endCol <= outer.endCol);
  return startsInside && endsInside;
}

function normalizeSymbol(symbol: string, filePath: string): string {
  return symbol.startsWith("local ") ? `local:${filePath}#${symbol}` : symbol;
}

function detectTypeKind(header: string): JavaTypeKind {
  const declLine = header
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith("@"))
    .join(" ");
  if (/@interface\b/.test(header)) return "annotation";
  if (/\binterface\b/.test(declLine)) return "interface";
  if (/\benum\b/.test(declLine)) return "enum";
  if (/\brecord\b/.test(declLine)) return "record";
  return "class";
}

function compareRanges(a: SourceRange, b: SourceRange): number {
  return (
    a.startLine - b.startLine ||
    a.startCol - b.startCol ||
    a.endLine - b.endLine ||
    a.endCol - b.endCol
  );
}

/**
 * 从二进制 index.scip 与本地源码提取全项目静态方法底图（types / methods / callEdges / implEdges）。
 */
export function extractMethodGraph(
  scipBytes: Uint8Array,
  projectRoot: string,
  options: ExtractOptions = {},
): ExtractedMethodGraph {
  const index = fromBinary(IndexSchema, scipBytes);
  const includeTests = options.includeTests ?? false;

  const skippedMissing = new Set<string>();
  const sourceBuffers = new Map<string, SourceFileBuffer>();
  const validDocs: Array<{ relPath: string; doc: (typeof index.documents)[number] }> = [];

  for (const doc of index.documents) {
    const relPath = doc.relativePath.replaceAll("\\", "/");
    if (!relPath.endsWith(".java")) continue;
    if (!includeTests && /(^|\/)src\/test\//.test(relPath)) continue;

    if (
      doc.positionEncoding !== PositionEncoding.UTF16CodeUnitOffsetFromLineStart &&
      !(
        doc.positionEncoding === PositionEncoding.UnspecifiedPositionEncoding &&
        index.metadata?.toolInfo?.name === "scip-java"
      )
    ) {
      throw new Error(`Unsupported position encoding in ${relPath}: ${doc.positionEncoding}`);
    }

    const absPath = join(projectRoot, relPath);
    if (!existsSync(absPath)) {
      skippedMissing.add(relPath);
      continue;
    }
    if (!sourceBuffers.has(relPath)) {
      sourceBuffers.set(relPath, loadSourceBuffer(absPath));
    }
    validDocs.push({ relPath, doc });
  }

  const typeMap = new Map<string, TypeNode>();
  const typesByFile = new Map<string, Array<{ node: TypeNode; range: SourceRange }>>();
  const methodMap = new Map<string, MethodNode>();
  const rawMethodSources = new Map<string, string>();

  // 第 1 遍：提取全部类型概览节点与真实源码方法节点
  for (const { relPath, doc } of validDocs) {
    const buf = sourceBuffers.get(relPath)!;
    const symInfoMap = new Map(doc.symbols.map((s) => [s.symbol, s]));

    // 1a. 先提取本文件的类型节点（供方法绑定所属 typeId）
    const fileTypes: Array<{ node: TypeNode; range: SourceRange }> = [];
    for (const occ of doc.occurrences) {
      if (!(occ.symbolRoles & SymbolRole.Definition) || !occ.symbol.endsWith("#")) continue;
      const nameRange = readRange(occ.typedRange, occ.range);
      const encRange = readRange(occ.typedEnclosingRange, occ.enclosingRange);
      if (!nameRange || !encRange || !containsRange(encRange, nameRange)) continue;

      const typeId = normalizeSymbol(occ.symbol, relPath);
      const name = sliceSourceByRange(buf, nameRange).trim();
      const symInfo = symInfoMap.get(occ.symbol);
      const header = symInfo?.signatureDocumentation?.text?.trim() || name;
      const supertypes = (symInfo?.relationships ?? []).map((r) =>
        normalizeSymbol(r.symbol, relPath),
      );

      const node: TypeNode = {
        typeId,
        filePath: relPath,
        name,
        kind: detectTypeKind(header),
        header,
        supertypes,
        startLine: encRange.startLine,
        endLine: encRange.endLine,
      };
      typeMap.set(typeId, node);
      fileTypes.push({ node, range: encRange });
    }
    typesByFile.set(relPath, fileTypes);

    // 1b. 提取本文件的真实源码方法节点（剔除 Lombok 合成方法与无源码默认构造器）
    for (const occ of doc.occurrences) {
      if (!(occ.symbolRoles & SymbolRole.Definition) || !occ.symbol.endsWith(").")) continue;
      const nameRange = readRange(occ.typedRange, occ.range);
      const encRange = readRange(occ.typedEnclosingRange, occ.enclosingRange);
      if (
        !nameRange ||
        !encRange ||
        !containsRange(encRange, nameRange) ||
        containsRange(nameRange, encRange)
      ) {
        continue;
      }

      const rawSlice = sliceSourceByRange(buf, encRange);
      const trimmedEnd = rawSlice.trimEnd();
      let hasBody: boolean;
      if (trimmedEnd.endsWith("}")) {
        hasBody = true;
      } else if (trimmedEnd.endsWith(";")) {
        hasBody = false;
      } else {
        continue;
      }

      let enclosingType: { node: TypeNode; range: SourceRange } | undefined;
      for (const candidate of fileTypes) {
        if (
          containsRange(candidate.range, encRange) &&
          (!enclosingType || containsRange(enclosingType.range, candidate.range))
        ) {
          enclosingType = candidate;
        }
      }

      const methodId = normalizeSymbol(occ.symbol, relPath);
      const name = sliceSourceByRange(buf, nameRange).trim();
      const symInfo = symInfoMap.get(occ.symbol);
      const fallbackSig = rawSlice.split(/\r?\n/)[0]?.trim() ?? name;
      const signature = symInfo?.signatureDocumentation?.text?.trim() || fallbackSig;

      methodMap.set(methodId, {
        methodId,
        typeId: enclosingType?.node.typeId ?? null,
        name,
        filePath: relPath,
        range: encRange,
        signature,
        hasBody,
        digest: null,
      });
      if (hasBody) {
        rawMethodSources.set(methodId, rawSlice);
      }
    }
  }

  // 第 2 遍：收集方法实现/覆写关系，并归属方法体内的项目调用边
  const implEdgeMap = new Map<string, ImplEdge>();
  const bodyMethodsByFile = new Map<string, MethodNode[]>();
  for (const m of methodMap.values()) {
    if (!m.hasBody) continue;
    const list = bodyMethodsByFile.get(m.filePath) ?? [];
    list.push(m);
    bodyMethodsByFile.set(m.filePath, list);
  }

  const rawCallsByCaller = new Map<
    string,
    Array<{ calleeMethodId: string; range: SourceRange }>
  >();

  for (const { relPath, doc } of validDocs) {
    for (const sym of doc.symbols) {
      const implId = normalizeSymbol(sym.symbol, relPath);
      if (!methodMap.has(implId)) continue;
      for (const rel of sym.relationships) {
        if (!rel.isImplementation || !rel.symbol.endsWith(").")) continue;
        const baseId = normalizeSymbol(rel.symbol, relPath);
        const key = `${baseId}\0${implId}`;
        implEdgeMap.set(key, {
          baseMethodId: baseId,
          implMethodId: implId,
          isProjectBase: methodMap.has(baseId),
        });
      }
    }

    const fileBodyMethods = bodyMethodsByFile.get(relPath) ?? [];
    if (fileBodyMethods.length === 0) continue;

    for (const occ of doc.occurrences) {
      if (occ.symbolRoles & SymbolRole.Definition) continue;
      const targetId = normalizeSymbol(occ.symbol, relPath);
      if (!methodMap.has(targetId)) continue;

      const refRange = readRange(occ.typedRange, occ.range);
      if (!refRange) continue;

      let owner: MethodNode | undefined;
      for (const candidate of fileBodyMethods) {
        if (
          containsRange(candidate.range, refRange) &&
          (!owner || containsRange(owner.range, candidate.range))
        ) {
          owner = candidate;
        }
      }
      if (!owner) continue;

      const list = rawCallsByCaller.get(owner.methodId) ?? [];
      list.push({ calleeMethodId: targetId, range: refRange });
      rawCallsByCaller.set(owner.methodId, list);
    }
  }

  // 第 3 遍：排序生成稳定的 callEdges，并为所有有方法体的方法计算内容指纹 digest
  const callEdges: CallEdge[] = [];
  for (const method of methodMap.values()) {
    if (!method.hasBody) continue;
    const rawCalls = rawCallsByCaller.get(method.methodId) ?? [];
    rawCalls.sort(
      (a, b) =>
        compareRanges(a.range, b.range) ||
        a.calleeMethodId.localeCompare(b.calleeMethodId),
    );

    const methodEdges: CallEdge[] = rawCalls.map((item, idx) => ({
      callerMethodId: method.methodId,
      edgeIndex: idx,
      calleeMethodId: item.calleeMethodId,
      relLine: item.range.startLine - method.range.startLine,
      line: item.range.startLine,
      startCol: item.range.startCol,
      endCol: item.range.endCol,
    }));
    callEdges.push(...methodEdges);

    const rawSource = rawMethodSources.get(method.methodId)!;
    method.digest = computeMethodDigest(rawSource, methodEdges);
  }

  // 稳定排序全部输出列表，保证确定性
  const types = [...typeMap.values()].sort(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      a.startLine - b.startLine ||
      a.typeId.localeCompare(b.typeId),
  );
  const methods = [...methodMap.values()].sort(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      compareRanges(a.range, b.range) ||
      a.methodId.localeCompare(b.methodId),
  );
  callEdges.sort(
    (a, b) =>
      a.callerMethodId.localeCompare(b.callerMethodId) || a.edgeIndex - b.edgeIndex,
  );
  const implEdges = [...implEdgeMap.values()].sort(
    (a, b) =>
      a.baseMethodId.localeCompare(b.baseMethodId) ||
      a.implMethodId.localeCompare(b.implMethodId),
  );
  const skippedMissingFiles = [...skippedMissing].sort();

  return { types, methods, callEdges, implEdges, skippedMissingFiles };
}
