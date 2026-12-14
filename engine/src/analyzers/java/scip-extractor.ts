import { loadSourceBuffer, sliceSourceByRange, type SourceFileBuffer } from "../../graph/block-source.js";
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import {
  IndexSchema,
  PositionEncoding,
  SymbolRole,
  type Document,
} from "@scip-code/scip";
import type {
  CallEdge,
  ExtractedBlockGraph,
  ImplEdge,
  BlockNode,
} from "../../contracts/block-graph.js";

import {
  compareRanges, containsRange, indexBlockCalls, isWithinDirectory, normalizeSymbol, readRange,
  type CallSite, type ExtractOptions,
} from "../scip.js";

/** 一个 Java 索引及其生成时使用的模块根目录。 */
export interface JavaIndex {
  bytes: Uint8Array;
  moduleRoot: string;
}

function extractOwnerTypeSymbol(methodSymbol: string): string | null {
  const hashIdx = methodSymbol.lastIndexOf("#");
  return hashIdx === -1 ? null : methodSymbol.slice(0, hashIdx + 1);
}

/**
 * 从二进制 index.scip 与本地源码提取全项目静态方法底图（blocks / callEdges / implEdges）。
 */
export function extractMethodGraph(
  scipBytes: Uint8Array,
  projectRoot: string,
  options: ExtractOptions = {},
): ExtractedBlockGraph {
  return extractJavaGraphs([{ bytes: scipBytes, moduleRoot: projectRoot }], projectRoot, options, false);
}

/** 先收集全部 Java 模块的定义，再解析跨模块调用和实现。 */
export function extractJavaGraphs(
  indexes: JavaIndex[],
  projectRoot: string,
  options: ExtractOptions = {},
  requireSources = true,
): ExtractedBlockGraph {
  const skippedMissing = new Set<string>();
  const sourceBuffers = new Map<string, SourceFileBuffer>();
  const validDocs: Array<{ relPath: string; doc: Document }> = [];

  // 1. 把各 SCIP 文档路径转换成总项目根的相对路径。
  for (const { bytes, moduleRoot } of indexes) {
    const index = fromBinary(IndexSchema, bytes);
    let hasSource = false;
    let skippedTests = false;
    for (const doc of index.documents) {
      const localPath = doc.relativePath.replaceAll("\\", "/");
      if (!localPath.endsWith(".java")) continue;
      const absPath = resolve(moduleRoot, localPath);
      if (!isWithinDirectory(moduleRoot, absPath)) continue;
      const relPath = relative(projectRoot, absPath).replaceAll("\\", "/");
      if (!existsSync(absPath)) {
        skippedMissing.add(relPath);
        continue;
      }
      if (!options.includeTests && /(^|\/)src\/test\//.test(localPath)) {
        skippedTests = true;
        continue;
      }
      hasSource = true;
      if (sourceBuffers.has(relPath)) continue;

      if (
        doc.positionEncoding !== PositionEncoding.UTF16CodeUnitOffsetFromLineStart &&
        !(
          doc.positionEncoding === PositionEncoding.UnspecifiedPositionEncoding &&
          index.metadata?.toolInfo?.name === "scip-java"
        )
      ) {
        throw new Error(`Unsupported position encoding in ${relPath}: ${doc.positionEncoding}`);
      }
      sourceBuffers.set(relPath, loadSourceBuffer(absPath));
      validDocs.push({ relPath, doc });
    }
    if (!hasSource && (requireSources || skippedTests)) {
      throw new Error(`Java module has no indexed source files: "${moduleRoot}". Use --include-tests if the module only contains test sources.`);
    }
  }

  const methodMap = new Map<string, BlockNode>();
  const rawMethodSources = new Map<string, string>();

  // 第 1 遍：提取全部真实源码方法节点（剔除 Lombok 合成方法与无源码默认构造器）
  for (const { relPath, doc } of validDocs) {
    const buf = sourceBuffers.get(relPath)!;
    const symInfoMap = new Map(doc.symbols.map((s) => [s.symbol, s]));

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

      const blockId = normalizeSymbol(occ.symbol, relPath);
      const name = sliceSourceByRange(buf, nameRange).trim();
      const symInfo = symInfoMap.get(occ.symbol);
      const fallbackSig = rawSlice.split(/\r?\n/)[0]?.trim() ?? name;
      const signature = symInfo?.signatureDocumentation?.text?.trim() || fallbackSig;

      const previous = methodMap.get(blockId);
      if (previous && previous.filePath !== relPath) {
        throw new Error(`SCIP symbol "${blockId}" is defined in "${previous.filePath}" and "${relPath}".`);
      }
      methodMap.set(blockId, {
        blockId,
        name,
        filePath: relPath,
        kind: "method",
        ranges: [encRange],
        signature,
        hasBody,
        digest: "",
      });
      rawMethodSources.set(blockId, rawSlice);
    }
  }

  // 收集类型继承关系（subtype# -> Set<supertype#>），用于消除 scip-java 在接口与实现方法上双向重复记录的 isImplementation
  const supertypesByType = new Map<string, Set<string>>();
  for (const { relPath, doc } of validDocs) {
    for (const sym of doc.symbols) {
      if (!sym.symbol.endsWith("#") || sym.relationships.length === 0) continue;
      const typeId = normalizeSymbol(sym.symbol, relPath);
      const supers = supertypesByType.get(typeId) ?? new Set<string>();
      for (const rel of sym.relationships) {
        if (rel.symbol.endsWith("#")) {
          supers.add(normalizeSymbol(rel.symbol, relPath));
        }
      }
      supertypesByType.set(typeId, supers);
    }
  }

  // 第 2 遍：仅收集方向为“基方法 -> 子类实现方法”且两端均属本项目的实现边，并归属项目内方法调用边
  const implEdgeMap = new Map<string, ImplEdge>();
  const bodyMethodsByFile = new Map<string, BlockNode[]>();
  for (const m of methodMap.values()) {
    if (!m.hasBody) continue;
    const list = bodyMethodsByFile.get(m.filePath) ?? [];
    list.push(m);
    bodyMethodsByFile.set(m.filePath, list);
  }

  const rawCallsByCaller = new Map<string, CallSite[]>();

  for (const { relPath, doc } of validDocs) {
    for (const sym of doc.symbols) {
      const symId = normalizeSymbol(sym.symbol, relPath);
      const symMethod = methodMap.get(symId);
      if (!symMethod) continue;

      for (const rel of sym.relationships) {
        if (!rel.isImplementation || !rel.symbol.endsWith(").")) continue;
        const otherId = normalizeSymbol(rel.symbol, relPath);
        const otherMethod = methodMap.get(otherId);
        if (!otherMethod || otherId === symId) continue;

        const symOwner = extractOwnerTypeSymbol(symId);
        const otherOwner = extractOwnerTypeSymbol(otherId);
        const symExtendsOther = Boolean(
          symOwner && otherOwner && supertypesByType.get(symOwner)?.has(otherOwner),
        );
        const otherExtendsSym = Boolean(
          symOwner && otherOwner && supertypesByType.get(otherOwner)?.has(symOwner),
        );

        let baseMethodId: string | null = null;
        let implMethodId: string | null = null;
        if (symExtendsOther && !otherExtendsSym) {
          baseMethodId = otherId;
          implMethodId = symId;
        } else if (otherExtendsSym && !symExtendsOther) {
          baseMethodId = symId;
          implMethodId = otherId;
        } else if (symMethod.hasBody && !otherMethod.hasBody) {
          baseMethodId = otherId;
          implMethodId = symId;
        } else if (otherMethod.hasBody && !symMethod.hasBody) {
          baseMethodId = symId;
          implMethodId = otherId;
        }

        if (baseMethodId && implMethodId) {
          implEdgeMap.set(`${baseMethodId}\0${implMethodId}`, {
            baseMethodId,
            implMethodId,
          });
        }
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

      let owner: BlockNode | undefined;
      for (const candidate of fileBodyMethods) {
        if (
          containsRange(candidate.ranges[0], refRange) &&
          (!owner || containsRange(owner.ranges[0], candidate.ranges[0]))
        ) {
          owner = candidate;
        }
      }
      if (!owner) continue;

      const list = rawCallsByCaller.get(owner.blockId) ?? [];
      list.push({ calleeBlockId: targetId, range: refRange, rangeIndex: 0 });
      rawCallsByCaller.set(owner.blockId, list);
    }
  }

  // 第 3 遍：排序生成稳定的 callEdges，并为全部真实源码方法（含接口/抽象纯声明方法）计算内容指纹 digest
  const callEdges: CallEdge[] = [];
  for (const method of methodMap.values()) {
    const rawCalls = rawCallsByCaller.get(method.blockId) ?? [];
    callEdges.push(...indexBlockCalls(method, [rawMethodSources.get(method.blockId)!], rawCalls));
  }

  const methods = [...methodMap.values()].sort(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      compareRanges(a.ranges[0], b.ranges[0]) ||
      a.blockId.localeCompare(b.blockId),
  );
  callEdges.sort(
    (a, b) =>
      a.callerBlockId.localeCompare(b.callerBlockId) || a.edgeIndex - b.edgeIndex,
  );
  const implEdges = [...implEdgeMap.values()].sort(
    (a, b) =>
      a.baseMethodId.localeCompare(b.baseMethodId) ||
      a.implMethodId.localeCompare(b.implMethodId),
  );
  const skippedMissingFiles = [...skippedMissing].sort();

  return { blocks: methods, callEdges, implEdges, skippedMissingFiles };
}
