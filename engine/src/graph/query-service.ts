import {
  computeMethodDigest,
  readMethodSourceFromDisk,
} from "../analyzers/java/scip-extractor.js";
import type { CallEdge, ImplEdge, MethodNode } from "../contracts/method-graph.js";
import type { MethodGraphStore } from "../storage/sqlite-store.js";

export interface MethodWithCacheState extends MethodNode {
  cached: boolean;
}

export interface SubgraphView {
  rootMethodId: string;
  /** root 方法的直接上游调用者（1-based 文件行号） */
  callers: Array<{
    callerMethodId: string;
    callerName: string;
    callerFilePath: string;
    line: number;
  }>;
  /** root 自身及向下 depth 层可达的全部项目方法（含接口声明与具体实现方法） */
  methods: MethodWithCacheState[];
  /** 可达子图内的全部调用边 */
  callEdges: CallEdge[];
  /** 可达子图内的全部项目接口实现边 */
  implEdges: ImplEdge[];
}

export interface MethodSourceSlice {
  method: MethodNode;
  cached: boolean;
  /** 若磁盘当前文件内容与库中记录的 digest 不一致（或文件缺失/行号越界），为 true */
  stale: boolean;
  startLine: number;
  endLine: number;
  /** 1-based 带真实文件行号的方法源码；磁盘文件不可读或越界时为 null */
  numberedSource: string | null;
  /** 该方法内部按出现顺序排列的项目内调用清单 */
  calls: Array<{
    edgeIndex: number;
    line: number;
    relLine: number;
    calleeMethodId: string;
    calleeSignature: string;
  }>;
}

/**
 * 面向宿主 AI Agent 的最小图查询服务（字典定位 + 上下游子图 + 带新鲜度校验的源码切片）。
 */
export class MethodGraphQueryService {
  constructor(
    private readonly store: MethodGraphStore,
    private readonly projectRoot: string,
  ) {}

  /**
   * 将完整 SCIP methodId 或简写（如 `CmsPortalController#mobileHome`、`pkg.Class.method`）解析为唯一 MethodNode。
   * 未找到或存在同名/重载歧义时直接抛错列出候选，绝不盲猜。
   */
  resolveMethod(selector: string): MethodNode {
    const trimmed = selector.trim();
    const exact = this.store.getMethodById(trimmed);
    if (exact) return exact;

    // 统一将点分隔转为 SCIP 描述符路径：net.a.Foo#bar 或 Foo.bar -> .../Foo#bar
    let normalized = trimmed;
    if (!normalized.includes("#")) {
      const lastDot = normalized.lastIndexOf(".");
      if (lastDot !== -1) {
        normalized = `${normalized.slice(0, lastDot)}#${normalized.slice(lastDot + 1)}`;
      }
    }
    const [typePart, methodPart] = normalized.includes("#")
      ? normalized.split("#", 2)
      : ["", normalized];
    const descriptorPrefix = typePart
      ? `${typePart.replaceAll(".", "/")}#${methodPart}`
      : `#${methodPart}`;

    const candidates = this.store
      .findMethodsByDescriptorPrefix(descriptorPrefix)
      .filter((m) => {
        const prefix = m.methodId.slice(0, m.methodId.lastIndexOf("("));
        return (
          prefix.endsWith(`/${descriptorPrefix}`) ||
          prefix.endsWith(` ${descriptorPrefix}`) ||
          (!typePart && prefix.endsWith(`#${methodPart}`))
        );
      });

    if (candidates.length === 1) return candidates[0];
    if (candidates.length === 0) {
      throw new Error(`Method not found for selector "${selector}"`);
    }
    const candidateLines = candidates
      .map((c) => `  - ${c.methodId} (${c.filePath}:${c.range.startLine + 1})`)
      .join("\n");
    throw new Error(
      `Ambiguous method selector "${selector}" matched ${candidates.length} methods:\n${candidateLines}`,
    );
  }

  /** 1. 按方法名、类名、路径或注解片段查找候选方法（字典定位）。 */
  findMethods(keyword: string, limit: number = 30): MethodWithCacheState[] {
    const list = this.store.findMethods(keyword, limit);
    const cachedSet = this.store.getCachedDigestSet(list.map((m) => m.digest));
    return list.map((m) => ({
      ...m,
      cached: m.digest !== null && cachedSet.has(m.digest),
    }));
  }

  /**
   * 2. 查询指定方法的直接上游 callers，以及向下 depth 层可达的项目内方法子图。
   *    调用项目内接口方法时，其对应的实现类方法在同一跳一并穿透纳入。
   */
  getSubgraph(selector: string, depth: number = 1): SubgraphView {
    if (!Number.isInteger(depth) || depth < 1) {
      throw new Error(`depth must be a positive integer, got ${depth}`);
    }
    const root = this.resolveMethod(selector);

    // 直接上游调用者
    const incoming = this.store.getIncomingCalls(root.methodId);
    const callers = incoming.map((edge) => {
      const callerNode = this.store.getMethodById(edge.callerMethodId);
      return {
        callerMethodId: edge.callerMethodId,
        callerName: callerNode?.name ?? edge.callerMethodId,
        callerFilePath: callerNode?.filePath ?? "",
        line: edge.line + 1,
      };
    });

    const nodeMap = new Map<string, MethodNode>([[root.methodId, root]]);
    const minHopByMethod = new Map<string, number>([[root.methodId, 0]]);
    const collectedCallEdges = new Map<string, CallEdge>();
    const collectedImplEdges = new Map<string, ImplEdge>();
    const queue: Array<{ methodId: string; hop: number }> = [
      { methodId: root.methodId, hop: 0 },
    ];

    const enqueue = (targetId: string, nextHop: number): void => {
      const targetNode = nodeMap.get(targetId) ?? this.store.getMethodById(targetId);
      if (!targetNode) return;
      nodeMap.set(targetId, targetNode);

      const prevHop = minHopByMethod.get(targetId);
      if (prevHop === undefined || nextHop < prevHop) {
        minHopByMethod.set(targetId, nextHop);
        queue.push({ methodId: targetId, hop: nextHop });
      }
    };

    while (queue.length > 0) {
      const { methodId, hop } = queue.shift()!;

      // 若当前节点是项目接口/基方法，其实现方法作为同一逻辑层一并穿透
      for (const impl of this.store.getImplementationsOfBase(methodId)) {
        collectedImplEdges.set(`${impl.baseMethodId}\0${impl.implMethodId}`, impl);
        enqueue(impl.implMethodId, hop);
      }

      if (hop >= depth) continue;

      for (const call of this.store.getOutgoingCalls(methodId)) {
        collectedCallEdges.set(`${call.callerMethodId}#${call.edgeIndex}`, call);
        enqueue(call.calleeMethodId, hop + 1);
      }
    }

    const methodsList = [...nodeMap.values()];
    const cachedSet = this.store.getCachedDigestSet(methodsList.map((m) => m.digest));

    return {
      rootMethodId: root.methodId,
      callers,
      methods: methodsList.map((m) => ({
        ...m,
        cached: m.digest !== null && cachedSet.has(m.digest),
      })),
      callEdges: [...collectedCallEdges.values()],
      implEdges: [...collectedImplEdges.values()],
    };
  }

  /**
   * 3. 批量切取指定方法的 1-based 带行号源码与内部调用列表，并现场复核 digest 是否过期。
   */
  getMethodSources(selectors: readonly string[]): MethodSourceSlice[] {
    const methods = selectors.map((sel) => this.resolveMethod(sel));
    const cachedSet = this.store.getCachedDigestSet(methods.map((m) => m.digest));

    return methods.map((method) => {
      const rawEdges = this.store.getOutgoingCalls(method.methodId);
      const calls = rawEdges.map((edge) => {
        const callee = this.store.getMethodById(edge.calleeMethodId);
        return {
          edgeIndex: edge.edgeIndex,
          line: edge.line + 1,
          relLine: edge.relLine,
          calleeMethodId: edge.calleeMethodId,
          calleeSignature: callee?.signature ?? edge.calleeMethodId,
        };
      });

      let rawSource: string | null = null;
      let stale = false;
      try {
        rawSource = readMethodSourceFromDisk(
          this.projectRoot,
          method.filePath,
          method.range,
        );
        if (method.digest !== null) {
          const liveDigest = computeMethodDigest(rawSource, rawEdges);
          stale = liveDigest !== method.digest;
        }
      } catch {
        stale = true;
        rawSource = null;
      }

      const startLine1Based = method.range.startLine + 1;
      const endLine1Based = method.range.endLine + 1;
      const numberedSource =
        rawSource === null
          ? null
          : rawSource
              .split(/\r?\n/)
              .map((lineText, idx) => `${startLine1Based + idx}: ${lineText}`)
              .join("\n");

      return {
        method,
        cached: method.digest !== null && cachedSet.has(method.digest),
        stale,
        startLine: startLine1Based,
        endLine: endLine1Based,
        numberedSource,
        calls,
      };
    });
  }
}
