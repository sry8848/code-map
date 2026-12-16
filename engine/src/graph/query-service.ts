import type { CallEdge, ImplEdge } from "../contracts/block-graph.js";
import { readFreshBlockSources } from "./block-source.js";
import type { BlockGraphStore, StoredBlock } from "../storage/sqlite-store.js";

export type GraphDirection = "up" | "down" | "both";
export type NodeView = "summary" | "full" | "cache";

export interface SubgraphView {
  rootBlockId: string;
  blocks: StoredBlock[];
  fileContext: StoredBlock[];
  /** line 为 1-based 文件行号，片段和列沿用索引的 0-based 坐标。 */
  callEdges: CallEdge[];
  implEdges: ImplEdge[];
}

/** 按完整块 ID 查询，缺失时提示调用方先搜索或更新索引。 */
export function requireBlock(store: BlockGraphStore, blockId: string): StoredBlock {
  const block = store.getBlockById(blockId);
  if (!block) throw new Error(`Block not found for ID "${blockId}". Use "search" to find the complete blockId.`);
  return block;
}

export class BlockGraphQueryService {
  constructor(
    private readonly store: BlockGraphStore,
    private readonly projectRoot: string,
  ) {}

  /** 按关键词返回块概要，并附上命中方法所在文件的顶层块。 */
  search(keyword: string, limit: number = 30) {
    const blocks = this.store.findBlocks(keyword, limit);
    return { blocks, fileContext: this.getFileContext(blocks) };
  }

  /** 按去重后的完整 ID 返回请求的视图与同文件顶层块概要。 */
  getNodes(blockIds: readonly string[], view: NodeView = "summary") {
    // 1. 按输入顺序定位每个块，只查询一次重复 ID。
    const blocks = [...new Set(blockIds)].map((blockId) => requireBlock(this.store, blockId));
    const fileContext = this.getFileContext(blocks);
    if (view === "summary") return { blocks, fileContext };

    // 2. 读取真实源码核对指纹，再附上该视图需要的字段。
    const nodes = blocks.map((block) => {
      const { blockId, digest, cached } = block;
      const rawCalls = this.store.getOutgoingCalls(blockId);
      const stale = readFreshBlockSources(this.projectRoot, block, rawCalls) === null;
      const explanation = cached ? this.store.getExplanation(block) : null;
      if (view === "cache") return { blockId, digest, cached, stale, explanation };

      return {
        ...block,
        stale,
        explanation,
        calls: rawCalls.map((edge) => ({ ...edge, line: edge.line + 1 })),
        implementations: this.store.getImplementationsOfBase(blockId),
        bases: this.store.getBasesOfImplementation(blockId),
      };
    });
    return { blocks: nodes, fileContext };
  }

  /** 分别从根向上或向下遍历，返回合并后的块、调用点和实现关系。 */
  getSubgraph(rootBlockId: string, direction: GraphDirection = "both", depth: number = 1): SubgraphView {
    const root = requireBlock(this.store, rootBlockId);
    const nodes = new Map([[rootBlockId, root]]);
    const callEdges = new Map<string, CallEdge>();
    const implEdges = new Map<string, ImplEdge>();

    // 1. 两个方向从同一根开始遍历，共用结果，各自记录访问范围。
    // 从根向上再转向下会把上游调用者的其他业务分支也算进来。
    const directions = direction === "both" ? (["up", "down"] as const) : [direction];
    for (const current of directions) {
      this.collectSubgraph(rootBlockId, current, depth, nodes, callEdges, implEdges);
    }

    // 2. 独立附带同文件顶层代码，与图遍历的结果分别返回。
    const blocks = [...nodes.values()];
    return {
      rootBlockId,
      blocks,
      fileContext: this.getFileContext(blocks),
      callEdges: [...callEdges.values()],
      implEdges: [...implEdges.values()],
    };
  }

  /** 逐层遍历一个方向，把调用点、实现关系和对应块追加到结果集合。 */
  private collectSubgraph(
    rootBlockId: string,
    direction: Exclude<GraphDirection, "both">,
    depth: number,
    nodes: Map<string, StoredBlock>,
    callEdges: Map<string, CallEdge>,
    implEdges: Map<string, ImplEdge>,
  ): void {
    const up = direction === "up";
    const visited = new Set<string>();
    let layer = new Set([rootBlockId]);
    for (let hop = 0; layer.size > 0 && hop <= depth; hop++) {
      // 1. 实现关系留在当前层，调用放进下一层。
      const next = new Set<string>();
      for (const blockId of layer) {
        if (visited.has(blockId)) continue;
        visited.add(blockId);
        if (!nodes.has(blockId)) nodes.set(blockId, requireBlock(this.store, blockId));

        const implementations = up
          ? this.store.getBasesOfImplementation(blockId)
          : this.store.getImplementationsOfBase(blockId);
        for (const edge of implementations) {
          implEdges.set(JSON.stringify([edge.baseMethodId, edge.implMethodId]), edge);
          layer.add(up ? edge.baseMethodId : edge.implMethodId);
        }

        // 2. 保留同一目标上的各个调用点，回到已访问块的边也保留。
        if (hop === depth) continue;
        const calls = up ? this.store.getIncomingCalls(blockId) : this.store.getOutgoingCalls(blockId);
        for (const edge of calls) {
          callEdges.set(JSON.stringify([edge.callerBlockId, edge.edgeIndex]), { ...edge, line: edge.line + 1 });
          next.add(up ? edge.callerBlockId : edge.calleeBlockId);
        }
      }
      layer = next;
    }
  }

  /** 按方法所在文件读取顶层块概要，同一文件只读取一次。 */
  private getFileContext(blocks: StoredBlock[]): StoredBlock[] {
    const paths = new Set(blocks.filter((block) => block.kind === "method").map((block) => block.filePath));
    return [...paths].flatMap((path) => this.store.getCodeBlocksInFile(path));
  }
}
