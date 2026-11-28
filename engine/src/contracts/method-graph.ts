/**
 * 0-based、左闭右开的源码行列范围（列按 UTF-16 code unit 计数）。
 */
export interface SourceRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export type JavaTypeKind = "class" | "interface" | "enum" | "record" | "annotation";

/**
 * 类型概览节点（对应 SQLite `types` 表，供 AI 全局鸟瞰目录、路由前缀与拦截器配置）。
 */
export interface TypeNode {
  typeId: string;
  filePath: string;
  name: string;
  kind: JavaTypeKind;
  header: string;
  supertypes: string[];
  startLine: number;
  endLine: number;
}

/**
 * 方法节点（对应 SQLite `methods` 表）。
 */
export interface MethodNode {
  methodId: string;
  typeId: string | null;
  name: string;
  filePath: string;
  range: SourceRange;
  signature: string;
  hasBody: boolean;
  /** hasBody 为 true 时计算 SHA-256 内容指纹；纯声明方法为 null */
  digest: string | null;
}

/**
 * 项目内方法调用边（对应 SQLite `call_edges` 表，每次调用位置一行）。
 */
export interface CallEdge {
  callerMethodId: string;
  edgeIndex: number;
  calleeMethodId: string;
  /** 相对于 caller.range.startLine 的行偏移，保证上方增删代码平移时稳定 */
  relLine: number;
  line: number;
  startCol: number;
  endCol: number;
}

/**
 * 接口实现或父类方法覆写边（对应 SQLite `impl_edges` 表）。
 */
export interface ImplEdge {
  baseMethodId: string;
  implMethodId: string;
  /** true 表示基方法定义在本项目 methods 中；false 表示第三方框架基方法（如 IService#save） */
  isProjectBase: boolean;
}

/**
 * 从单个 index.scip 提取出的完整静态方法底图。
 */
export interface ExtractedMethodGraph {
  types: TypeNode[];
  methods: MethodNode[];
  callEdges: CallEdge[];
  implEdges: ImplEdge[];
  skippedMissingFiles: string[];
}
