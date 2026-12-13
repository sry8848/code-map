/**
 * 0-based、左闭右开的源码行列范围（列按 UTF-16 code unit 计数）。
 */
export interface SourceRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

/** 一个方法占一段，文件顶层代码按源码顺序保留多个不连续的片段。 */
export interface BlockNode {
  blockId: string;
  kind: "method" | "code";
  name: string;
  filePath: string;
  ranges: SourceRange[];
  signature?: string;
  hasBody?: boolean;
  digest: string;
}

/** 每个调用位置独立编号，重复调用同一个目标也保留。 */
export interface CallEdge {
  callerBlockId: string;
  edgeIndex: number;
  calleeBlockId: string;
  /** 所在片段的下标和相对该片段首行的偏移，均从 0 开始。 */
  rangeIndex: number;
  relLine: number;
  line: number;
  startCol: number;
  endCol: number;
}

/**
 * 项目自有接口实现或父类方法覆写边（对应 SQLite `impl_edges` 表，两端均属于本项目的方法块）。
 */
export interface ImplEdge {
  baseMethodId: string;
  implMethodId: string;
}

/**
 * 静态内部块及其调用和实现关系。
 */
export interface ExtractedBlockGraph {
  blocks: BlockNode[];
  callEdges: CallEdge[];
  implEdges: ImplEdge[];
  skippedMissingFiles: string[];
}
