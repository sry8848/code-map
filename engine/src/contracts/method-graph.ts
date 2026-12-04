/**
 * 0-based、左闭右开的源码行列范围（列按 UTF-16 code unit 计数）。
 */
export interface SourceRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

/**
 * 项目真实源码方法节点（对应 SQLite `methods` 表）。
 */
export interface MethodNode {
  methodId: string;
  name: string;
  filePath: string;
  range: SourceRange;
  signature: string;
  hasBody: boolean;
  /** 所有真实源码方法（含接口/抽象纯声明方法）的 SHA-256 内容指纹；手写测试夹具未计算时可为 null */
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
 * 项目自有接口实现或父类方法覆写边（对应 SQLite `impl_edges` 表，两端均属于本项目 methods）。
 */
export interface ImplEdge {
  baseMethodId: string;
  implMethodId: string;
}

/**
 * 从单个 index.scip 提取出的完整静态方法底图。
 */
export interface ExtractedMethodGraph {
  methods: MethodNode[];
  callEdges: CallEdge[];
  implEdges: ImplEdge[];
  skippedMissingFiles: string[];
}
