import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BlockNode, CallEdge, SourceRange } from "../contracts/block-graph.js";
import { validateBlockExplanation, type BlockExplanation, type CallKind, type IoSection, type StepTone } from "../explain/explain-service.js";
import { readFreshBlockSources } from "../graph/block-source.js";
import type { BlockGraphStore } from "../storage/sqlite-store.js";

interface BuildSelection {
  blockId: string;
  entry?: boolean;
  defaultExpanded?: boolean;
}

interface BuildBridge {
  sourceBlockId: string;
  /** 源块解释中的步骤序号，从 1 开始。 */
  sourceStepIndex: number;
  targetBlockId: string;
  label: string;
  tag?: string;
}

interface BuildCallOverride {
  sourceBlockId: string;
  edgeIndex: number;
  /** 显式指定地图里的目标块，空数组表示截断该调用。 */
  targetBlockIds: string[];
}

export interface BuildInput {
  title: string;
  description?: string;
  blocks: BuildSelection[];
  bridges?: BuildBridge[];
  callOverrides?: BuildCallOverride[];
  directoryDescriptions?: Record<string, string>;
  fileDescriptions?: Record<string, string>;
}

type CallTarget =
  | { kind: "block"; blockId: string }
  | { kind: "interface"; blockId: string; name: string; signature?: string; implementationBlockIds: string[] };

export interface MapData {
  meta: { title: string; description?: string };
  directories: Array<{
    id: string;
    name: string;
    path: string;
    parentId: string | null;
    description?: string;
  }>;
  files: Array<{
    id: string;
    directoryId: string;
    name: string;
    path: string;
    description?: string;
  }>;
  blocks: Array<{
    blockId: string;
    kind: BlockNode["kind"];
    fileId: string;
    name: string;
    signature?: string;
    meaning: string;
    input?: IoSection;
    output?: IoSection;
    source: { path: string; segments: Array<{ range: SourceRange; text: string }> };
    entry: boolean;
    defaultExpanded: boolean;
    steps: Array<{ id: string; text: string; tone: StepTone; startLine: number; endLine: number }>;
  }>;
  calls: Array<{
    id: string;
    sourceBlockId: string;
    sourceStepId: string;
    target: CallTarget;
    kind: CallKind | "bridge";
    tag?: string;
    label: string;
    /** 静态调用原始位置，line 为 1-based 文件行号。 */
    callSite?: Omit<CallEdge, "callerBlockId">;
  }>;
  warnings: Array<{
    code: "unbound-call";
    sourceBlockId: string;
    edgeIndex: number;
    calleeBlockId: string;
    line: number;
  }>;
}

interface BuildIssue {
  blockId: string;
  filePath?: string;
  code: "unknown-block" | "missing-explanation" | "stale-source" | "invalid-explanation";
  details?: string[];
}

interface ExplainedBlock {
  block: BlockNode;
  entry: boolean;
  defaultExpanded: boolean;
  explanation: BlockExplanation;
  sources: string[];
  edges: CallEdge[];
}

interface DirectoryNode {
  name: string;
  path: string;
  files: string[];
  children: Map<string, DirectoryNode>;
}

/** 用静态图、缓存和本图选择生成可落盘的地图，或一次返回需要修复的全部块。 */
export function buildMapData(store: BlockGraphStore, projectRoot: string, spec: BuildInput): MapData | { errors: BuildIssue[] } {
  // 1. 归并重复选择，并批量检查源码和缓存。
  const selection = resolveSelection(spec);
  const { included, errors } = readExplanations(store, projectRoot, selection);
  if (errors.length) return { errors };

  // 2. 生成文件目录、卡片和步骤，再根据静态边及本图的特别关系组装连线。
  const selected = [...included.values()];
  const { directories, files } = buildDirectories(selected, spec);
  const blocks = selected.map(toMapBlock);
  const { calls, warnings } = buildCalls(store, spec, included);
  return { meta: { title: spec.title, description: spec.description }, directories, files, blocks, calls, warnings };
}

/** 校验地图输入并按首次出现顺序合并重复的块 ID。 */
function resolveSelection(spec: BuildInput): BuildSelection[] {
  // 1. 检查地图文字、选块列表和可选关系数组。
  if (!nonEmpty(spec.title)) throw new Error("build.title must be a non-empty string.");
  if (spec.description !== undefined && typeof spec.description !== "string") {
    throw new Error("build.description must be a string.");
  }
  if (!Array.isArray(spec.blocks) || spec.blocks.length === 0) {
    throw new Error("build.blocks must be a non-empty array.");
  }
  if ((spec.bridges !== undefined && !Array.isArray(spec.bridges)) ||
      (spec.callOverrides !== undefined && !Array.isArray(spec.callOverrides))) {
    throw new Error("build.bridges and build.callOverrides must be arrays when provided.");
  }

  // 2. 保留每个选中块的一份配置，重复项任一标记为 true 即启用。
  const selected = new Map<string, BuildSelection>();
  for (const [index, selection] of spec.blocks.entries()) {
    if (!nonEmpty(selection?.blockId)) throw new Error(`build.blocks[${index}].blockId must be a non-empty string.`);
    const { blockId, entry, defaultExpanded } = selection;
    if ((entry !== undefined && typeof entry !== "boolean") ||
        (defaultExpanded !== undefined && typeof defaultExpanded !== "boolean")) {
      throw new Error(`build.blocks[${index}].entry and .defaultExpanded must be booleans when provided.`);
    }
    const previous = selected.get(blockId);
    const expanded = defaultExpanded ?? previous?.defaultExpanded;
    selected.set(blockId, {
      blockId,
      entry: previous?.entry === true || entry === true,
      defaultExpanded: previous?.defaultExpanded === true ? true : expanded,
    });
  }
  return [...selected.values()];
}

/** 读取入选块，并汇总找不到、缺解释、磁盘过期及旧缓存不完整的块。 */
function readExplanations(
  store: BlockGraphStore,
  projectRoot: string,
  selected: BuildSelection[],
): { included: Map<string, ExplainedBlock>; errors: BuildIssue[] } {
  const included = new Map<string, ExplainedBlock>();
  const errors: BuildIssue[] = [];

  for (const { blockId, entry = false, defaultExpanded = entry } of selected) {
    // 1. 按 ID 读取块及其解释，独立报告缓存缺失和磁盘源码变化。
    const block = store.getBlockById(blockId);
    if (!block) {
      errors.push({ blockId, code: "unknown-block" });
      continue;
    }
    const { filePath } = block;
    const edges = store.getOutgoingCalls(blockId);
    const sources = readFreshBlockSources(projectRoot, block, edges);
    const explanation = store.getExplanation(block);
    if (!sources) errors.push({ blockId, filePath, code: "stale-source" });
    if (!explanation) errors.push({ blockId, filePath, code: "missing-explanation" });
    if (!sources || !explanation) continue;

    // 2. 拦截早于当前合同写入的缓存，例如步骤没有行号。
    const { errors: details } = validateBlockExplanation(explanation, block, edges);
    if (details.length) {
      errors.push({ blockId, filePath, code: "invalid-explanation", details });
      continue;
    }
    included.set(blockId, { block, explanation: explanation as BlockExplanation, sources, edges, entry, defaultExpanded });
  }
  return { included, errors };
}

/** 构造包含完整源码片段、步骤位置和解释的块卡片。 */
function toMapBlock({ block, sources, entry, defaultExpanded, explanation }: ExplainedBlock): MapData["blocks"][number] {
  const { blockId, kind, filePath, name, signature, ranges } = block;
  const { meaning, input, output, steps } = explanation;
  return {
    blockId, kind, fileId: `file:${filePath}`, name, signature, meaning, entry, defaultExpanded,
    ...(kind === "method" ? { input, output } : {}),
    source: { path: filePath, segments: ranges.map((range, index) => ({ range, text: sources[index] })) },
    steps: steps.map(({ text, tone, startLine, endLine }, index) => ({
      id: stepId(blockId, index + 1), text, tone, startLine, endLine,
    })),
  };
}

/** 按入选块的项目相对路径输出真实目录与文件数组，保留路径对应的说明。 */
function buildDirectories(
  selected: ExplainedBlock[],
  spec: BuildInput,
): Pick<MapData, "directories" | "files"> {
  // 1. 将入选文件按路径排序并挂到对应目录节点。
  const filePaths = [...new Set(selected.map(({ block }) => block.filePath))].sort();
  const root: DirectoryNode = { name: "", path: "", files: [], children: new Map() };
  for (const filePath of filePaths) {
    let node = root;
    for (const name of filePath.split("/").slice(0, -1)) {
      let child = node.children.get(name);
      if (!child) {
        const path = node.path ? `${node.path}/${name}` : name;
        child = { name, path, files: [], children: new Map() };
        node.children.set(name, child);
      }
      node = child;
    }
    node.files.push(filePath);
  }

  // 2. 从项目根目录开始输出每一级目录及其关联的文件。
  // 前端根据完整路径决定如何归组展示。
  const directories: MapData["directories"] = [];
  const files: MapData["files"] = [];
  appendDirectory(root, null, spec, directories, files);
  return { directories, files };
}

/** 写入当前目录及其文件，再递归写入挂在其下的目录。 */
function appendDirectory(
  node: DirectoryNode,
  parentId: string | null,
  spec: BuildInput,
  directories: MapData["directories"],
  files: MapData["files"],
): void {
  // 1. 生成目录 ID，并优先按完整路径读取说明。
  const path = node.path || ".";
  const name = node.name || ".";
  const id = `dir:${path}`;
  const description = spec.directoryDescriptions?.[path] ?? spec.directoryDescriptions?.[name];
  directories.push({ id, name, path, parentId, ...(description === undefined ? {} : { description }) });

  // 2. 挂载本级文件，再处理下一级目录。
  for (const filePath of node.files) {
    const fileDescription = spec.fileDescriptions?.[filePath];
    files.push({
      id: `file:${filePath}`, directoryId: id, name: posix.basename(filePath), path: filePath,
      ...(fileDescription === undefined ? {} : { description: fileDescription }),
    });
  }
  for (const child of node.children.values()) {
    appendDirectory(child, id, spec, directories, files);
  }
}

/** 用完整块 ID 和从 1 开始的步骤序号生成稳定的步骤 ID。 */
function stepId(blockId: string, index: number): string {
  return `${blockId}::step-${index}`;
}

/** 判断地图输入提供的文本是否为非空字符串。 */
function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 核对本图的调用覆盖和实际调用编号，按静态边存放目标列表。 */
function resolveOverrides(
  included: ReadonlyMap<string, ExplainedBlock>,
  overrides: BuildCallOverride[],
): Map<CallEdge, CallTarget[]> {
  const targetsByEdge = new Map<CallEdge, CallTarget[]>();
  for (const [index, override] of overrides.entries()) {
    const field = `build.callOverrides[${index}]`;
    const source = included.get(override?.sourceBlockId);
    const edge = source?.edges.find(({ edgeIndex }) => edgeIndex === override.edgeIndex);
    if (!edge) throw new Error(`${field} must identify a static call by blockId and edgeIndex in the map.`);
    if (targetsByEdge.has(edge)) throw new Error(`${field} repeats an earlier override for this static call.`);
    if (!Array.isArray(override.targetBlockIds) ||
        !override.targetBlockIds.every((blockId) => included.has(blockId))) {
      throw new Error(`${field}.targetBlockIds must be an array of selected block IDs.`);
    }
    targetsByEdge.set(edge, [...new Set(override.targetBlockIds)].map((blockId) => ({ kind: "block", blockId })));
  }
  return targetsByEdge;
}

/** 根据静态目标和入选块返回图内目标，按入选实现的数量决定是否需要接口分支。 */
function getStaticTargets(
  store: BlockGraphStore,
  included: ReadonlyMap<string, ExplainedBlock>,
  calleeBlockId: string,
): CallTarget[] {
  // 1. 保留有方法体的静态目标，只有明确的无方法体声明才查找实现。
  const base = included.get(calleeBlockId)?.block ?? store.getBlockById(calleeBlockId);
  if (!base) return [];
  // 具体目标代表源码中的调用落点，否则 super.save() 可能连回调用方自身。
  if (base.hasBody !== false) {
    return included.has(calleeBlockId) ? [{ kind: "block", blockId: calleeBlockId }] : [];
  }

  // 2. 穿过无方法体的声明，收集每条路径遇到的第一个实现。
  const declarations = new Set([calleeBlockId]);
  const implementations = new Set<string>();
  for (const declarationId of declarations) {
    for (const { implMethodId } of store.getImplementationsOfBase(declarationId)) {
      const implementation = included.get(implMethodId)?.block ?? store.getBlockById(implMethodId);
      if (implementation?.hasBody === false) declarations.add(implMethodId);
      else if (included.has(implMethodId)) implementations.add(implMethodId);
    }
  }
  const implementationBlockIds = [...implementations];

  // 3. 多个入选实现共用接口分支，单个实现直接连接，无入选实现时保留入选声明。
  if (implementationBlockIds.length > 1) {
    return [{ kind: "interface", blockId: calleeBlockId, name: base.name, signature: base.signature, implementationBlockIds }];
  }
  const blockId = implementationBlockIds[0] ?? calleeBlockId;
  return included.has(blockId) ? [{ kind: "block", blockId }] : [];
}

/** 根据入选块和本图的关系配置生成连线，并报告没有绑定步骤的图内静态调用。 */
function buildCalls(
  store: BlockGraphStore,
  spec: BuildInput,
  included: ReadonlyMap<string, ExplainedBlock>,
): Pick<MapData, "calls" | "warnings"> {
  const overrides = resolveOverrides(included, spec.callOverrides ?? []);
  const calls: MapData["calls"] = [];
  const warnings: MapData["warnings"] = [];
  const staticTargets = new Map<string, CallTarget[]>();
  // 记录已输出的源步骤和目标块，供桥接去重使用。
  const connectedSteps = new Set<string>();

  for (const { block, edges, explanation } of included.values()) {
    // 1. 为当前块建立静态调用编号到步骤的索引。
    const sourceBlockId = block.blockId;
    const byEdgeIndex = new Map<number, { sourceStepId: string; kind: CallKind; label: string; tag?: string }>();
    for (const [index, step] of explanation.steps.entries()) {
      for (const { edgeIndex, kind, label, tag } of step.calls ?? []) {
        byEdgeIndex.set(edgeIndex, { sourceStepId: stepId(sourceBlockId, index + 1), kind, label, tag });
      }
    }

    // 2. 对每个独立调用点应用覆盖或默认目标，并报告未绑定的图内调用点。
    for (const edge of edges) {
      const { callerBlockId, ...site } = edge;
      const { edgeIndex, calleeBlockId } = site;
      let targets = overrides.get(edge);
      if (!targets) {
        targets = staticTargets.get(calleeBlockId) ?? getStaticTargets(store, included, calleeBlockId);
        staticTargets.set(calleeBlockId, targets);
      }
      if (targets.length === 0) continue;

      const line = site.line + 1;
      const binding = byEdgeIndex.get(edgeIndex);
      if (!binding) {
        warnings.push({ code: "unbound-call", sourceBlockId, edgeIndex, calleeBlockId, line });
        continue;
      }
      for (const target of targets) {
        calls.push({
          id: `call:${JSON.stringify([sourceBlockId, edgeIndex, target.blockId])}`,
          sourceBlockId, target, ...binding, callSite: { ...site, line },
        });
        const targetBlockIds = target.kind === "block" ? [target.blockId] : target.implementationBlockIds;
        for (const targetBlockId of targetBlockIds) {
          connectedSteps.add(JSON.stringify([binding.sourceStepId, targetBlockId]));
        }
      }
    }
  }

  // 3. 校验桥接输入，仅在同一源步骤到目标块还没有连线时添加桥接。
  // 多个静态调用点可能连到同一目标，每条静态连线都要保留自己的源码位置。
  for (const [index, bridge] of (spec.bridges ?? []).entries()) {
    const field = `build.bridges[${index}]`;
    const source = included.get(bridge?.sourceBlockId);
    if (!source || !included.has(bridge.targetBlockId)) {
      throw new Error(`${field} must connect two selected blocks.`);
    }
    const { sourceBlockId, sourceStepIndex, targetBlockId, label, tag } = bridge;
    if (!Number.isInteger(sourceStepIndex) || sourceStepIndex < 1 || sourceStepIndex > source.explanation.steps.length) {
      throw new Error(`${field}.sourceStepIndex must identify a step in the source explanation.`);
    }
    if (!nonEmpty(label) || (tag !== undefined && !nonEmpty(tag))) {
      throw new Error(`${field}.label and any provided tag must be non-empty strings.`);
    }
    const sourceStepId = stepId(sourceBlockId, sourceStepIndex);
    const connection = JSON.stringify([sourceStepId, targetBlockId]);
    if (connectedSteps.has(connection)) continue;
    connectedSteps.add(connection);
    calls.push({
      id: `bridge:${JSON.stringify([sourceBlockId, sourceStepIndex, targetBlockId])}`,
      sourceBlockId, sourceStepId,
      target: { kind: "block", blockId: targetBlockId }, kind: "bridge", label, tag,
    });
  }

  return { calls, warnings };
}

/** 从引擎模块的位置定位仓库根目录下的默认模板。 */
export function resolveDefaultTemplateDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "code-map-template");
}

/** 复制模板并写入地图模块，返回输出路径及地图统计。 */
export function writeMapOutput(mapData: MapData, outputDir: string, templateDir = resolveDefaultTemplateDir()) {
  // 1. 检查并复制模板，排除依赖和构建产物。
  if (!existsSync(templateDir)) {
    throw new Error(`Map template directory does not exist: "${templateDir}".`);
  }
  cpSync(templateDir, outputDir, {
    recursive: true,
    force: true,
    filter: (src) => !["node_modules", "dist"].includes(basename(src)),
  });

  // 2. 写出前端可直接导入的 ES 模块。
  const mapDataPath = join(outputDir, "src", "map-data.js");
  mkdirSync(dirname(mapDataPath), { recursive: true });
  writeFileSync(
    mapDataPath,
    `// Auto-generated by code-map engine (build).\nexport const mapData = ${JSON.stringify(mapData, null, 2)};\n`,
    "utf8",
  );

  // 3. 返回写出的文件路径和各类节点、连线的数量。
  return {
    outputDir,
    mapDataPath,
    warnings: mapData.warnings,
    stats: {
      directories: mapData.directories.length,
      files: mapData.files.length,
      blocks: mapData.blocks.length,
      calls: mapData.calls.length,
    },
  };
}
