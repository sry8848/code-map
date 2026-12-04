import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MethodNode } from "../contracts/method-graph.js";
import type { CallKind, IoSection, MethodExplanation, StepTone } from "../explain/explain-service.js";
import { MethodGraphQueryService } from "../graph/query-service.js";
import type { MethodGraphStore } from "../storage/sqlite-store.js";

export interface MapSpecMethod {
  method: string;
  entry?: boolean;
}

export interface MapBridge {
  sourceMethod: string;
  /** 对应源方法解释的步骤序号，从 1 开始。 */
  sourceStepIndex: number;
  targetMethod: string;
  tag?: string;
  label: string;
}

export interface MapCallOverride {
  sourceMethod: string;
  edgeIndex: number;
  /** 显式指定目标方法。空数组表示截断该调用。 */
  targetMethods: string[];
}

export interface MapSpec {
  title: string;
  subtitle?: string;
  methods: MapSpecMethod[];
  bridges?: MapBridge[];
  callOverrides?: MapCallOverride[];
  directoryDescriptions?: Record<string, string>;
  fileDescriptions?: Record<string, string>;
}

export interface MapData {
  meta: { title: string; subtitle?: string };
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
  methods: Array<{
    id: string;
    fileId: string;
    name: string;
    signature: string;
    meaning: string;
    input: IoSection;
    output: IoSection;
    source: { path: string; startLine: number; endLine: number };
    defaultExpanded: boolean;
    steps: Array<{ id: string; text: string; tone: StepTone }>;
  }>;
  calls: Array<{
    id: string;
    sourceMethodId: string;
    sourceStepId: string;
    targetMethodId: string;
    kind: CallKind;
    tag?: string;
    label: string;
  }>;
}

interface SelectedMethod {
  method: MethodNode;
  entry: boolean;
}

interface ExplainedMethod extends SelectedMethod {
  explanation: MethodExplanation;
}

interface DirectoryNode {
  name: string;
  path: string;
  files: string[];
  children: Map<string, DirectoryNode>;
}

/** 根据配方从 SQLite 读取静态事实和已保存的解释，返回前端地图数据。 */
export function buildMapData(store: MethodGraphStore, projectRoot: string, spec: MapSpec): MapData {
  // 1. 校验配方并解析入选方法。
  const query = new MethodGraphQueryService(store, projectRoot);
  const selected = resolveSelection(query, spec);

  // 2. 按方法指纹读取已保存的解释。
  const explained = readExplanations(store, selected);

  // 3. 根据入选文件生成压缩后的目录树。
  const { directories, files } = buildDirectories(selected, spec);

  // 4. 将方法与缓存里的解释拼成方法卡片数据。
  const methods = buildMethods(explained);

  // 5. 将解释绑定的调用和配方指定的跨岛触发拼成连线。
  const calls = buildCalls(store, query, spec, explained);
  const meta = { title: spec.title, ...(spec.subtitle === undefined ? {} : { subtitle: spec.subtitle }) };
  return { meta, directories, files, methods, calls };
}

/** 校验标题和入口，按首次出现顺序返回去重后的方法。 */
function resolveSelection(query: MethodGraphQueryService, spec: MapSpec): SelectedMethod[] {
  // 1. 检查标题和方法列表。
  if (typeof spec?.title !== "string" || !spec.title.trim()) {
    throw new Error("MapSpec.title must be a non-empty string.");
  }
  if (!Array.isArray(spec.methods) || spec.methods.length === 0) {
    throw new Error("MapSpec.methods must be a non-empty array.");
  }

  // 2. 将同一方法的多次选择合并，保留任一项的入口标记。
  const selected = new Map<string, SelectedMethod>();
  for (const [index, item] of spec.methods.entries()) {
    if (typeof item?.method !== "string" || !item.method.trim()) {
      throw new Error(`MapSpec.methods[${index}].method must be a non-empty string.`);
    }
    const method = query.resolveMethod(item.method);
    const entry = item.entry === true || selected.get(method.methodId)?.entry === true;
    selected.set(method.methodId, { method, entry });
  }
  const methods = [...selected.values()];
  if (!methods.some(({ entry }) => entry)) {
    throw new Error("MapSpec.methods must specify at least one entry method (entry: true).");
  }
  return methods;
}

/** 读取入选方法的缓存解释，汇总需要补交解释的方法 ID。 */
function readExplanations(store: MethodGraphStore, selected: SelectedMethod[]): ExplainedMethod[] {
  const explained: ExplainedMethod[] = [];
  const missing: string[] = [];

  // 1. 按指纹读取缓存并记录缺失项。
  for (const selection of selected) {
    const { digest, methodId } = selection.method;
    const json = digest ? store.getExplanation(digest) : null;
    if (json === null) {
      missing.push(methodId);
      continue;
    }
    // save 已校验过解释，拼装时直接使用缓存。
    explained.push({ ...selection, explanation: JSON.parse(json) as MethodExplanation });
  }

  // 2. 一次列全缺失项，便于批量 prepare 和 save。
  if (missing.length > 0) {
    throw new Error(`Missing cached explanations. Run "prepare" and "save" first:\n  - ${missing.join("\n  - ")}`);
  }
  return explained;
}

/** 按项目相对路径构建目录树，并输出目录与文件数组。 */
function buildDirectories(
  selected: SelectedMethod[],
  spec: MapSpec,
): Pick<MapData, "directories" | "files"> {
  // 1. 将入选文件按路径排序并挂到对应目录节点。
  const filePaths = [...new Set(selected.map(({ method }) => method.filePath))].sort();
  let root: DirectoryNode = { name: "", path: "", files: [], children: new Map() };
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

  // 2. 压缩单链，文件集中在同一个子目录时使用该目录的父级作根。
  root = compressDirectory(root);
  // 单目录地图也需要一个展示子目录，项目根已有文件时直接使用根节点。
  if (root.path && root.files.length > 0 && root.children.size === 0) {
    const name = posix.basename(root.path);
    const parentPath = posix.dirname(root.path);
    root = {
      name: parentPath, path: parentPath, files: [],
      children: new Map([[name, { ...root, name }]]),
    };
  }

  // 3. 按目录树输出节点及其关联的文件。
  const directories: MapData["directories"] = [];
  const files: MapData["files"] = [];
  appendDirectory(root, null, spec, directories, files);
  return { directories, files };
}

/** 自底向上合并没有文件、仅有一个子目录的节点。 */
function compressDirectory(node: DirectoryNode): DirectoryNode {
  // 1. 先压缩每个子目录。
  for (const [name, child] of node.children) {
    node.children.set(name, compressDirectory(child));
  }

  // 2. 合并空壳目录与唯一子节点。
  if (node.files.length === 0 && node.children.size === 1) {
    const [child] = node.children.values();
    return { ...child, name: node.name ? `${node.name}/${child.name}` : child.name };
  }
  return node;
}

/** 写入当前目录及其文件，再递归写入挂在其下的目录。 */
function appendDirectory(
  node: DirectoryNode,
  parentId: string | null,
  spec: MapSpec,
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

/** 将静态方法及其解释转换为地图卡片，源码行号从 1 开始。 */
function buildMethods(explained: ExplainedMethod[]): MapData["methods"] {
  return explained.map(({ method, entry, explanation }) => ({
    id: method.methodId,
    fileId: `file:${method.filePath}`,
    name: method.name,
    signature: method.signature,
    meaning: explanation.meaning,
    input: explanation.input,
    output: explanation.output,
    source: {
      path: method.filePath,
      startLine: method.range.startLine + 1,
      endLine: method.range.endLine + 1,
    },
    defaultExpanded: entry,
    steps: explanation.steps.map(({ text, tone }, index) => ({
      id: stepId(method.methodId, index + 1), text, tone,
    })),
  }));
}

/** 用完整方法 ID 和从 1 开始的步骤序号生成步骤 ID。 */
function stepId(methodId: string, index: number): string {
  return `${methodId}::step-${index}`;
}

/** 解析连线中的方法选择器，要求方法已经入选。 */
function resolveIncludedMethod(
  query: MethodGraphQueryService,
  included: ReadonlyMap<string, ExplainedMethod>,
  selector: string,
  field: string,
): ExplainedMethod {
  const { methodId } = query.resolveMethod(selector);
  const selection = included.get(methodId);
  if (!selection) {
    throw new Error(`${field}: method "${methodId}" is not included in MapSpec.methods.`);
  }
  return selection;
}

/** 将源方法和静态边序号转换成覆盖表的键。 */
function overrideKey(methodId: string, edgeIndex: number): string {
  return `${methodId}\0${edgeIndex}`;
}

/** 校验调用覆盖并返回按源方法与边序号查找的目标 ID 列表。 */
function resolveOverrides(
  query: MethodGraphQueryService,
  included: ReadonlyMap<string, ExplainedMethod>,
  overrides: MapCallOverride[],
): Map<string, string[]> {
  const targetsByEdge = new Map<string, string[]>();
  // 1. 确认覆盖中的源方法和所有目标方法都已入选。
  for (const [index, override] of overrides.entries()) {
    const field = `MapSpec.callOverrides[${index}]`;
    const source = resolveIncludedMethod(query, included, override.sourceMethod, `${field}.sourceMethod`);
    if (!Number.isInteger(override.edgeIndex) || override.edgeIndex < 0) {
      throw new Error(`${field}.edgeIndex must be a non-negative integer.`);
    }
    if (!Array.isArray(override.targetMethods)) {
      throw new Error(`${field}.targetMethods must be an array.`);
    }
    const targetIds = override.targetMethods.map((selector, targetIndex) =>
      resolveIncludedMethod(query, included, selector, `${field}.targetMethods[${targetIndex}]`).method.methodId,
    );
    targetsByEdge.set(overrideKey(source.method.methodId, override.edgeIndex), targetIds);
  }
  return targetsByEdge;
}

/** 按解释的步骤绑定生成静态连线，再附加配方中的跨岛连线。 */
function buildCalls(
  store: MethodGraphStore,
  query: MethodGraphQueryService,
  spec: MapSpec,
  explained: ExplainedMethod[],
): MapData["calls"] {
  // 1. 建立入选方法索引并解析显式调用覆盖。
  const included = new Map(explained.map((item) => [item.method.methodId, item]));
  const overrides = resolveOverrides(query, included, spec.callOverrides ?? []);
  const calls: MapData["calls"] = [];

  // 2. 逐个步骤匹配静态调用边和对应的图内目标。
  for (const { method, explanation } of explained) {
    const sourceMethodId = method.methodId;
    const edgesByIndex = new Map(store.getOutgoingCalls(sourceMethodId).map((edge) => [edge.edgeIndex, edge]));
    for (const [stepIndex, step] of explanation.steps.entries()) {
      for (const binding of step.calls ?? []) {
        const edge = edgesByIndex.get(binding.edgeIndex);
        if (!edge) {
          throw new Error(
            `Static graph changed: "${sourceMethodId}" has no edgeIndex ${binding.edgeIndex}. Run "prepare" and "save" again.`,
          );
        }

        // 空覆盖也有含义，会主动截断调用。直接入选的接口仍保留为目标。
        const targetIds = overrides.get(overrideKey(sourceMethodId, binding.edgeIndex))
          ?? (included.has(edge.calleeMethodId)
            ? [edge.calleeMethodId]
            : store.getImplementationsOfBase(edge.calleeMethodId)
                .map(({ implMethodId }) => implMethodId)
                .filter((implMethodId) => included.has(implMethodId)));
        for (const targetMethodId of targetIds) {
          calls.push({
            id: `call:${sourceMethodId}#e${binding.edgeIndex}->${targetMethodId}`,
            sourceMethodId,
            sourceStepId: stepId(sourceMethodId, stepIndex + 1),
            targetMethodId,
            kind: binding.kind,
            ...(binding.tag ? { tag: binding.tag } : {}),
            label: binding.label,
          });
        }
      }
    }
  }

  // 3. 将跨岛触发连线挂到配方指定的源步骤。
  (spec.bridges ?? []).forEach((bridge, index) => calls.push(resolveBridge(query, included, bridge, index)));
  return calls;
}

/** 校验并转换一条跨岛连线，步骤序号按配方的 1-based 规则解析。 */
function resolveBridge(
  query: MethodGraphQueryService,
  included: ReadonlyMap<string, ExplainedMethod>,
  bridge: MapBridge,
  index: number,
): MapData["calls"][number] {
  // 1. 解析连线两端，校验源步骤和标签文案。
  const field = `MapSpec.bridges[${index}]`;
  const { method: source, explanation } = resolveIncludedMethod(query, included, bridge.sourceMethod, `${field}.sourceMethod`);
  const { method: target } = resolveIncludedMethod(query, included, bridge.targetMethod, `${field}.targetMethod`);
  const { sourceStepIndex, label } = bridge;
  if (!Number.isInteger(sourceStepIndex) || sourceStepIndex < 1 || sourceStepIndex > explanation.steps.length) {
    throw new Error(`${field}.sourceStepIndex must be an integer between 1 and ${explanation.steps.length}.`);
  }
  if (typeof label !== "string" || !label.trim()) {
    throw new Error(`${field}.label must be a non-empty string.`);
  }

  // 2. 生成挂到该步骤的跨岛连线。
  return {
    id: `bridge:${index}:${source.methodId}->${target.methodId}`,
    sourceMethodId: source.methodId,
    sourceStepId: stepId(source.methodId, sourceStepIndex),
    targetMethodId: target.methodId,
    kind: "bridge",
    tag: bridge.tag?.trim() || "解耦触发",
    label,
  };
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
    `// Auto-generated by code-map engine (build-map).\nexport const mapData = ${JSON.stringify(mapData, null, 2)};\n`,
    "utf8",
  );

  // 3. 返回写出的文件路径和各类节点、连线的数量。
  return {
    outputDir,
    mapDataPath,
    stats: {
      directories: mapData.directories.length,
      files: mapData.files.length,
      methods: mapData.methods.length,
      calls: mapData.calls.length,
    },
  };
}
