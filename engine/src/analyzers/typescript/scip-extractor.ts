import { existsSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import { IndexSchema, PositionEncoding, SymbolRole, type Document } from "@scip-code/scip";
import ts from "ts-compiler-api";
import type { BlockNode, ExtractedBlockGraph, ImplEdge, SourceRange } from "../../contracts/block-graph.js";
import { loadSourceBuffer, sliceSourceByRange, type SourceFileBuffer } from "../../graph/block-source.js";
import {
  compareRanges, containsRange, indexBlockCalls, isWithinDirectory, normalizeSymbol, readRange,
  type CallSite, type ExtractOptions,
} from "../scip.js";

interface IndexedFile {
  doc: Document;
  filePath: string;
  buffer: SourceFileBuffer;
  methods: BlockNode[];
  codeBlock?: BlockNode;
  callEnds: Set<number>;
}

const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const testPath = /(^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const declarationExtension = /\.d\.[cm]?ts$/i;

/** 从 SCIP 和所选模块源码抽取方法、顶层片段及明确的静态关系。 */
export function extractTypeScriptGraph(
  bytes: Uint8Array,
  projectRoot: string,
  options: ExtractOptions = {},
  moduleRoots: string[] = [projectRoot],
): ExtractedBlockGraph {
  // 1. 读取项目内的 SCIP 文档并先收齐所有模块的定义。
  const index = fromBinary(IndexSchema, bytes);
  const files = new Map<string, IndexedFile>();
  const methods = new Map<string, BlockNode>();
  const skippedMissingFiles = new Set<string>();
  const indexedModules = new Set<string>();
  for (const doc of index.documents) {
    const path = doc.relativePath.replaceAll("\\", "/");
    if (!sourceExtension.test(path) || declarationExtension.test(path) || /(^|\/)node_modules\//.test(path)) continue;
    const absPath = resolve(projectRoot, path);
    const modules = moduleRoots.filter((root) => isWithinDirectory(root, absPath));
    if (!modules.length || !isWithinDirectory(projectRoot, absPath)) continue;
    const filePath = relative(projectRoot, absPath).replaceAll("\\", "/");
    if (!existsSync(absPath)) {
      skippedMissingFiles.add(filePath);
      continue;
    }
    // 显式选择的模块可以位于总项目的 tests 目录下。
    const sourceModules = options.includeTests ? modules : modules.filter((root) =>
      !testPath.test(relative(root, absPath).replaceAll("\\", "/")),
    );
    if (!sourceModules.length) continue;
    for (const root of sourceModules) indexedModules.add(root);
    if (files.has(filePath)) continue;
    if (doc.positionEncoding !== PositionEncoding.UTF16CodeUnitOffsetFromLineStart) {
      throw new Error(`Unsupported position encoding in ${filePath}: ${doc.positionEncoding}`);
    }
    const file = collectFile(doc, filePath, loadSourceBuffer(absPath));
    files.set(filePath, file);
    for (const method of file.methods) {
      const previous = methods.get(method.blockId);
      if (previous && previous.filePath !== filePath) {
        throw new Error(`SCIP symbol "${method.blockId}" is defined in "${previous.filePath}" and "${filePath}".`);
      }
      methods.set(method.blockId, method);
    }
  }
  const missingModules = moduleRoots.filter((root) => !indexedModules.has(root));
  if (missingModules.length) throw new Error(`JS/TS modules have no indexed source files: ${missingModules.join(", ")}. Use --include-tests if the modules only contain test sources.`);

  // 2. 用完整方法表解析引用，再为各块编号和计算缓存指纹。
  const graph: ExtractedBlockGraph = { blocks: [], callEdges: [], implEdges: [], skippedMissingFiles: [...skippedMissingFiles].sort() };
  const implementations = new Map<string, ImplEdge>();
  for (const file of files.values()) {
    const calls = collectCalls(file, methods);
    for (const block of file.codeBlock ? [...file.methods, file.codeBlock] : file.methods) {
      const sources = block.ranges.map((range) => sliceSourceByRange(file.buffer, range));
      graph.blocks.push(block);
      graph.callEdges.push(...indexBlockCalls(block, sources, calls.get(block.blockId) ?? []));
    }
    for (const symbol of file.doc.symbols) {
      const implMethodId = normalizeSymbol(symbol.symbol, file.filePath);
      if (!methods.has(implMethodId)) continue;
      for (const relation of symbol.relationships) {
        const baseMethodId = normalizeSymbol(relation.symbol, file.filePath);
        if (relation.isImplementation && baseMethodId !== implMethodId && methods.has(baseMethodId)) {
          implementations.set(`${baseMethodId}\0${implMethodId}`, { baseMethodId, implMethodId });
        }
      }
    }
  }
  graph.implEdges = [...implementations.values()];
  return graph;
}

/** 读取文件语法结构，使用精确坐标匹配 SCIP 定义。 */
function collectFile(doc: Document, filePath: string, buffer: SourceFileBuffer): IndexedFile {
  // 1. 记录具名声明的源码范围、方法体和直接调用位置。
  const source = ts.createSourceFile(filePath, buffer.text, ts.ScriptTarget.Latest, true);
  const namedDeclarations = new Map<number, { range: SourceRange; hasBody: boolean; fileFunction?: boolean }>();
  const callEnds = new Set<number>();
  function visit(node: ts.Node): void {
    if (ts.isMethodSignature(node) || ts.isMethodDeclaration(node) ||
        ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node)) {
      const name = ts.isConstructorDeclaration(node)
        ? node.getChildren(source).find((child) => child.kind === ts.SyntaxKind.ConstructorKeyword)
        : node.name;
      if (name) {
        namedDeclarations.set(name.getStart(source), {
          range: nodeRange(source, node),
          hasBody: !ts.isMethodSignature(node) && node.body !== undefined,
        });
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      // 括号和非空断言改变表达式末尾，SCIP 仍指向里面的符号。
      let target: ts.Expression = node.expression;
      while (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target)) {
        target = target.expression;
      }
      callEnds.add(target.end);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const declarations = statement.declarationList.declarations;
    for (const declaration of declarations) {
      if (ts.isIdentifier(declaration.name) && isFunctionInitializer(declaration.initializer)) {
        const range = nodeRange(source, declarations.length === 1 ? statement : declaration);
        namedDeclarations.set(declaration.name.getStart(source), { range, hasBody: true, fileFunction: true });
      }
    }
  }

  // 2. 只有匹配 SCIP Definition 的声明可以成为方法块。
  const signatures = new Map(doc.symbols.map((symbol) => [symbol.symbol, symbol.signatureDocumentation?.text?.trim()]));
  const methods = new Map<string, BlockNode>();
  for (const occurrence of doc.occurrences) {
    if (!(occurrence.symbolRoles & SymbolRole.Definition)) continue;
    const nameRange = readRange(occurrence.typedRange, occurrence.range);
    if (!nameRange) continue;
    const declaration = namedDeclarations.get(buffer.lineStarts[nameRange.startLine] + nameRange.startCol);
    if (!declaration?.fileFunction && !occurrence.symbol.endsWith(").")) continue;
    const enclosingRange = readRange(occurrence.typedEnclosingRange, occurrence.enclosingRange);
    const range = declaration?.fileFunction ? declaration.range : enclosingRange ?? declaration?.range;
    if (!range || !containsRange(range, nameRange) || containsRange(nameRange, range)) continue;

    const blockId = normalizeSymbol(occurrence.symbol, filePath);
    const name = sliceSourceByRange(buffer, nameRange).trim();
    const hasBody = declaration?.hasBody ?? true;
    // 重载签名共享符号。优先选实现，两个不同方法体无法靠同一符号区分。
    const previous = methods.get(blockId);
    if (previous) {
      const previousRange = previous.ranges[0];
      const order = compareRanges(previousRange, range);
      if (previous.hasBody && hasBody && order !== 0) {
        throw new Error(
          `SCIP symbol "${blockId}" has multiple method bodies at ${filePath}:${previousRange.startLine + 1}:${previousRange.startCol + 1} ` +
          `and ${filePath}:${range.startLine + 1}:${range.startCol + 1}.`,
        );
      }
      if ((previous.hasBody && !hasBody) || (previous.hasBody === hasBody && order <= 0)) continue;
    }
    methods.set(blockId, {
      blockId, kind: "method", name, filePath, ranges: [range], hasBody,
      signature: signatures.get(occurrence.symbol) || name,
      digest: "",
    });
  }

  // 3. 按原始顺序保存未进入方法块的顶层执行片段。
  const ranges = topLevelRanges(source);
  const codeBlock: BlockNode | undefined = ranges.length ? {
    blockId: `code:${filePath}`,
    kind: "code",
    name: `${basename(filePath)} 顶层代码`,
    filePath, ranges, digest: "",
  } : undefined;
  return { doc, filePath, buffer, methods: [...methods.values()], codeBlock, callEnds };
}

/** 根据 TS 节点实际起止位置构造 UTF-16 源码范围。 */
function nodeRange(source: ts.SourceFile, node: ts.Node): SourceRange {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source));
  const end = source.getLineAndCharacterOfPosition(node.end);
  return { startLine: start.line, startCol: start.character, endLine: end.line, endCol: end.character };
}

/** 排除声明，保留连续顶层可执行范围，遇到声明时断开片段。 */
function topLevelRanges(source: ts.SourceFile): SourceRange[] {
  const ranges: SourceRange[] = [];
  let segment: SourceRange | undefined;
  function append(node: ts.Node): void {
    const range = nodeRange(source, node);
    if (segment) {
      segment.endLine = range.endLine;
      segment.endCol = range.endCol;
    } else {
      segment = range;
      ranges.push(segment);
    }
  }

  // 1. 只看文件级语句，不把类型里的成员当作顶层代码。
  for (const statement of source.statements) {
    if (!isTopLevelExecutable(statement)) {
      segment = undefined;
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      const declarations = statement.declarationList.declarations;
      if (declarations.some((declaration) => !hasRuntimeInitializer(declaration))) {
        // 混合声明只保留普通初始化，给同一行上的箭头函数留出范围。
        for (const declaration of declarations) {
          if (hasRuntimeInitializer(declaration)) append(declaration);
          else segment = undefined;
        }
        continue;
      }
    }
    append(statement);
  }
  return ranges;
}

/** 排除导入导出声明、类型和单独建块的函数。 */
function isTopLevelExecutable(statement: ts.Statement): boolean {
  if (ts.isImportDeclaration(statement)) return !statement.importClause;
  if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
    return false;
  }
  switch (statement.kind) {
    case ts.SyntaxKind.ExportDeclaration:
    case ts.SyntaxKind.ImportEqualsDeclaration:
    case ts.SyntaxKind.InterfaceDeclaration:
    case ts.SyntaxKind.TypeAliasDeclaration:
    case ts.SyntaxKind.FunctionDeclaration:
    case ts.SyntaxKind.ClassDeclaration:
    case ts.SyntaxKind.EmptyStatement:
    case ts.SyntaxKind.ModuleDeclaration:
      return false;
    default:
      return !ts.isExportAssignment(statement) || !ts.isIdentifier(statement.expression);
  }
}

/** 识别可单独收录的文件级函数表达式。 */
function isFunctionInitializer(initializer: ts.Expression | undefined): boolean {
  return initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
}

/** 将变量初始化和独立收录的文件级函数区分开。 */
function hasRuntimeInitializer(declaration: ts.VariableDeclaration): boolean {
  return declaration.initializer !== undefined && !isFunctionInitializer(declaration.initializer);
}

/** 只接收明确的调用表达式，将调用位置归到最内层方法或顶层片段。 */
function collectCalls(file: IndexedFile, methods: Map<string, BlockNode>): Map<string, CallSite[]> {
  const calls = new Map<string, CallSite[]>();
  const seen = new Set<string>();

  // 1. AST 只核对这是直接调用，目标与跨文件链接一律使用 SCIP。
  for (const occurrence of file.doc.occurrences) {
    if (occurrence.symbolRoles & SymbolRole.Definition) continue;
    const calleeBlockId = normalizeSymbol(occurrence.symbol, file.filePath);
    if (!methods.has(calleeBlockId)) continue;
    const range = readRange(occurrence.typedRange, occurrence.range);
    if (!range || !file.callEnds.has(file.buffer.lineStarts[range.endLine] + range.endCol)) continue;

    // 2. 方法优先，剩余引用必须实际落在某个顶层片段。
    let caller: BlockNode | undefined;
    for (const method of file.methods) {
      if (method.hasBody && containsRange(method.ranges[0], range) &&
          (!caller || containsRange(caller.ranges[0], method.ranges[0]))) caller = method;
    }
    caller ??= file.codeBlock;
    if (!caller) continue;
    const rangeIndex = caller.ranges.findIndex((sourceRange) => containsRange(sourceRange, range));
    if (rangeIndex < 0) continue;

    const key = `${range.startLine}:${range.startCol}:${range.endLine}:${range.endCol}\0${calleeBlockId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sites = calls.get(caller.blockId) ?? [];
    sites.push({ calleeBlockId, range, rangeIndex });
    calls.set(caller.blockId, sites);
  }
  return calls;
}
