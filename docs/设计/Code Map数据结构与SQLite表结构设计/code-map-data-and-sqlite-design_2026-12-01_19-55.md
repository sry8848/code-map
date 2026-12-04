# Code Map｜数据结构与 SQLite 表结构设计（V0.4）

> 状态：**V0.4，涵盖静态底图（保持 4 张表零膨胀）、全方法指纹、AI 单方法缓存与通用地图动态装配完整协议**  
> 用途：定义 `engine/` 与通用前端渲染层之间的完整数据模型、SQLite 表结构、缓存一致性机制、CLI 子命令契约及地图拼装规则。

## 1. 核心目标与架构原则

1. **终极目标与省 Token 准则**：最终产物是面向阅读者的交互式代码地图（目录 → 文件 → 方法卡片 → 对称出入参及业务步骤 → 同步与解耦调用连线）。一切静态提取、图查询与本地持久化均服务于**免去 AI 盲目全文翻找，并让已分析的方法跨地图、跨会话零 Token 复用**。
2. **`Core + CLI` 双模兼容架构**：
   - **订阅账号宿主模式（优先）**：宿主 Agent（Antigravity / Codex / Claude Code）调用本地 JSON CLI 探路、通过 `prepare` 一次性差量领取未缓存方法源码（如需查看 `DTO / VO` 实体字段定义，直接按需读取对应源文件，保持跨语言通用且零额外解析成本）、通过 `save` 写回单方法解释、再通过 `build-map` 提交薄配方 `MapSpec` 产出完整前端页面；
   - **API 独立调度模式（可扩展）**：外部调度器直接 `import` `engine` 的 TypeScript 服务类对接大模型 SDK，100% 复用同一套存储、校验与拼装逻辑。
3. **“孤岛与桥梁”职责分工（严禁程序越权猜测业务或限制 AI）**：
   - **AI 管宏观选岛、截断与搭桥**：AI 自主决定本张地图纳入哪些方法（支持多入口默认展开、未纳入支线自然断开作为终点、支持纳入 MyBatis `Mapper` / `FeignClient` 等纯声明接口方法），并补充拦截器、AOP、MQ、事件监听等跨岛连接；
   - **程序管机械探路、单方法切片、内容寻址缓存与终态拼装**：程序不建冗余类型表、不做 `R<T>` 外壳猜测、不封禁纯声明接口、不锁死多态连线（提供默认穿透 + 可选覆盖），只做 100% 确定性且全语言通用的方法图查询、源码切片、Schema 校验与前端数据装配。
4. **静态底图单事务全量重建 + AI 解释按 `digest` 持久隔离**：
   - 静态表每次 `rebuild` 单事务清空重灌；
   - `method_explanations` 按内容指纹 `digest` 独立持久存储，不设级联删除外键，天然保证全量重建不丢缓存、同文件行号平移不失效、方法源码变动自动失效。

---

## 2. 端到端数据流与分层架构

```mermaid
flowchart TD
    SRC["项目源码 + index.scip"] -->|"1. rebuild\nscip-extractor.ts"| STATIC[("SQLite 静态底图表\nmethods / call_edges / impl_edges")]
    STATIC -->|"2. find / subgraph\n探清同步孤岛"| AGENT["宿主订阅账号 Agent\n(或 API 调度器)"]
    STATIC -->|"3. prepare\n已缓存吐步骤摘要 / 未缓存吐方法源码"| AGENT
    AGENT -->|"4. save\n批量校验回写单方法解释"| CACHE[("SQLite 持久缓存表\nmethod_explanations\n(按 digest 跨图永久复用)")]
    AGENT -->|"5. build-map\n提交薄配方 MapSpec"| BUILDER["动态拼装层\nengine/src/map/"]
    STATIC -->|"最新真实行号 + 同步与实现边"| BUILDER
    CACHE -->|"对称出入参 + 逻辑步骤"| BUILDER
    BUILDER -->|"生成数据驱动 map-data.js"| UI["通用多列代码地图前端"]
```

---

## 3. SQLite 数据库与表结构（V0.4，维持 4 张表零膨胀）

- **技术选型**：Node.js 24 内置 `node:sqlite`（`DatabaseSync`），启用 `WAL` 模式与 `busy_timeout = 5000`。
- **默认存储路径**：`<projectRoot>/.code-map/graph.sqlite`（自动维护 `.code-map/.gitignore` 内容 `*`）。

### 3.1 完整 SQL DDL

```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

-- 1. 项目真实源码方法表（含普通有体方法与接口/抽象纯声明方法）
CREATE TABLE IF NOT EXISTS methods (
  method_id TEXT PRIMARY KEY,        -- SCIP 方法 symbol（local 符号加 local:<filePath># 前缀）
  name TEXT NOT NULL,                -- 方法短名称，如 mobileHome（直接供前端展示短标题）
  file_path TEXT NOT NULL,           -- 相对项目根目录的 / 分隔路径
  start_line INTEGER NOT NULL,       -- 0-based 包围起始行（含方法级注解）
  start_col INTEGER NOT NULL,        -- 0-based 包围起始列（UTF-16）
  end_line INTEGER NOT NULL,         -- 0-based 包围结束行
  end_col INTEGER NOT NULL,          -- 0-based 包围结束列（左闭右开）
  signature TEXT NOT NULL,           -- 方法注解与声明签名
  has_body INTEGER NOT NULL,         -- 1 = 有方法体；0 = 接口或 abstract 纯声明
  digest TEXT                        -- SHA-256 内容指纹（全方法统一计算，不再因 has_body=0 置空）
);
CREATE INDEX IF NOT EXISTS idx_methods_name ON methods(name);
CREATE INDEX IF NOT EXISTS idx_methods_file ON methods(file_path);
CREATE INDEX IF NOT EXISTS idx_methods_digest ON methods(digest);

-- 2. 项目内方法调用边表（每次调用位置存一行）
CREATE TABLE IF NOT EXISTS call_edges (
  caller_method_id TEXT NOT NULL,
  edge_index INTEGER NOT NULL,       -- 方法内按源码位置从 0 递增的稳定序号
  callee_method_id TEXT NOT NULL,
  rel_line INTEGER NOT NULL,         -- 相对于 caller.start_line 的行偏移
  line INTEGER NOT NULL,             -- 0-based 绝对行号
  start_col INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  PRIMARY KEY (caller_method_id, edge_index)
);
CREATE INDEX IF NOT EXISTS idx_call_edges_callee ON call_edges(callee_method_id);

-- 3. 项目自有接口实现 / 方法覆写边表（单向：基方法 -> 实现方法）
CREATE TABLE IF NOT EXISTS impl_edges (
  base_method_id TEXT NOT NULL,
  impl_method_id TEXT NOT NULL,
  PRIMARY KEY (base_method_id, impl_method_id)
);
CREATE INDEX IF NOT EXISTS idx_impl_edges_impl ON impl_edges(impl_method_id);

-- 4. AI 单方法加工持久缓存表（rebuild 静态底图时严禁清空此表！）
CREATE TABLE IF NOT EXISTS method_explanations (
  digest TEXT PRIMARY KEY,
  explanation_json TEXT NOT NULL,    -- StoredMethodExplanation JSON
  updated_at TEXT NOT NULL           -- ISO 时间戳
);
```

---

## 4. 全方法内容指纹 `digest` 与过期检查

- **统一覆盖所有方法**：`has_body = 1` 的具体方法与 `has_body = 0` 的纯声明方法（如 MyBatis `Mapper`、`@FeignClient` 接口）均使用同一套 SHA-256 `digest` 公式：
  ```ts
  digest = sha256(JSON.stringify({
    v: 1,
    src: normalizedMethodSource,
    calls: edges.map(e => [e.relLine, e.calleeMethodId])
  }))
  ```
- **一致性保障**：
  - 同文件上方增删代码导致行号平移时，`src` 与 `relLine` 均不变，`digest` 100% 命中缓存；
  - 方法源码（含纯声明方法上的 `@Select` / `@PostMapping` 等注解）或内部调用变化时，`digest` 自动更新；
  - 现场 `stale` 检查统一覆盖所有带 `digest` 的方法；如仅修改了外部 `DTO / VO` 文件而未改方法源码，可通过 `prepare --force` 手动触发重加工。

---

## 5. 核心数据契约

### 5.1 对称递归输入输出结构（`IoSection`）
`input` 与 `output` 结构完全一致，`fields` 支持最多 **3 层** 嵌套（`MAX_IO_FIELD_DEPTH = 3`）：

```ts
export interface IoField {
  name: string;          // 参数名、返回项名或 DTO 属性名
  type?: string;         // 可选类型简写，如 "Long" / "List<CmsBanner>"
  desc: string;          // 中文业务说明
  fields?: IoField[];    // 可选嵌套子字段（最大嵌套深度为 3）
}

export interface IoSection {
  summary: string;       // 一句话总述（包含无显式参数时的隐式上下文说明，或无返回值时的副作用/异常说明）
  items?: IoField[];     // 参数或返回结构明细列表
}
```

### 5.2 单方法 AI 加工缓存结构（`MethodExplanation`，存入 `method_explanations`）

```ts
export type StepTone = "normal" | "condition" | "loop" | "finally" | "error";
export type CallKind = "certain" | "conditional" | "bridge";

export interface StepCallBinding {
  edgeIndex: number;     // 对应 call_edges.edge_index（0 <= edgeIndex < 方法总调用数，方法内不可重复绑定）
  kind: CallKind;        // certain=同步实线, conditional=同步条件虚线, bridge=方法内直接异步/线程池触发点划线
  tag?: string;          // 可选短标签，如 kind="bridge" 时填 "异步执行"
  label: string;         // 该调用在本步骤中的中文作用
}

export interface MethodExplanationStep {
  text: string;          // 业务步骤描述（原样展示，程序不擅自正则裁剪文字）
  tone: StepTone;
  calls?: StepCallBinding[];
}

export interface MethodExplanation {
  meaning: string;       // 方法一句话中文职责
  input: IoSection;      // 对称输入说明
  output: IoSection;     // 对称输出说明
  steps: MethodExplanationStep[]; // 至少 1 步
}
```

### 5.3 单张地图薄配方（`MapSpec`，`build-map` 输入）

```ts
export interface MapBridge {
  sourceMethod: string;      // 发起方方法选择器或完整 methodId（必须在 methods 中）
  sourceStepIndex: number;   // 1-based 步骤序号（1 <= idx <= sourceMethod.steps.length）
  targetMethod: string;      // 目标方法选择器或完整 methodId（必须在 methods 中）
  tag?: string;              // 短标签，默认 "解耦触发"，可填 "拦截器放行" | "AOP切面" | "MQ触发" | "事件监听" 等
  label: string;             // 中文作用说明
}

export interface MapCallOverride {
  sourceMethod: string;      // 发起方方法选择器
  edgeIndex: number;         // 被覆盖的静态调用边序号
  targetMethods: string[];   // 显式指定本图中连向的目标方法列表（传空数组 [] 表示在本图中截断该边不连线）
}

export interface MapSpec {
  title: string;
  subtitle?: string;
  entryMethods: string[];    // 默认展开的入口方法选择器列表（至少 1 个，全部归入 methods 并设 defaultExpanded=true）
  methods: string[];         // 本张地图纳入展示的全部方法选择器列表（支持普通方法与 Mapper/Feign 纯声明方法）
  bridges?: MapBridge[];     // 可选：跨岛解耦连接（拦截器 / AOP / MQ / 事件）
  callOverrides?: MapCallOverride[]; // 可选：多态分支消歧或单边显式截断覆盖
  directoryDescriptions?: Record<string, string>; // 可选：目录路径（支持原始路径或压缩后路径）-> 中文职责
  fileDescriptions?: Record<string, string>;      // 可选：文件相对路径 -> 中文职责
}
```

#### 连线自动解析规则（`build-map` 装配逻辑）
对纳入地图的每个方法 `M`，遍历其缓存步骤中的每条 `StepCallBinding (edgeIndex)`（静态目标为 `T`）：
1. **优先检查覆盖**：若 `MapSpec.callOverrides` 中存在 `(M, edgeIndex)`，严格按 `targetMethods` 生成连线（为空则不生成）；
2. **直接命中**：否则，若静态目标 `T` 本身在本次 `MapSpec.methods` 集合中（例如普通类方法，或被显式纳入地图的 `Mapper / Feign` 声明方法），生成 `M -> T` 连线；
3. **接口实现自动穿透**：否则，查询 `impl_edges` 中 `T` 的实现方法集合，筛选出**存在于本次 `MapSpec.methods` 中**的所有实现方法 `I_k`，逐一生成 `M -> I_k` 连线；
4. **自然终点截断**：若上述目标均不在本次 `MapSpec.methods` 中，不生成连线，保留步骤正文自然断开。
5. **跨岛桥叠加**：将 `MapSpec.bridges` 追加生成 `kind: "bridge"` 连线，挂载到 `sourceMethod` 的第 `sourceStepIndex` 步下。

### 5.4 通用前端渲染数据（`MapData`，写入 `src/map-data.js`）
相比旧模板，删除手工排版字段 `targetSide` 与 `lane`，新增 `meta`、`method.name`、对称 `input/output` 及 `bridge + tag`：

```ts
export interface MapData {
  meta: {
    title: string;
    subtitle?: string;
  };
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
    name: string;            // 短方法名，前端直接显示 `${name}()`
    signature: string;
    meaning: string;
    input: IoSection;
    output: IoSection;
    source: { path: string; startLine: number; endLine: number }; // 1-based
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
```

---

## 6. CLI 子命令契约（全量 7 个命令）

标准输出统一为纯 JSON：

| 命令 | 参数 | 功能说明 |
| --- | --- | --- |
| `rebuild` | `--project <dir> [--lang java] [--scip <file>] [--db <file>] [--include-tests]` | 从源码或 `index.scip` 原子重建静态底图三张表（保留 `method_explanations`） |
| `find` | `--project <dir> --query <keyword> [--limit 30] [--db <file>]` | 按名称、签名、路径或注解字符串定位候选方法及 `cached` 状态 |
| `subgraph` | `--project <dir> --method <selector> [--depth 1] [--db <file>]` | 查询直接上游 `callers` 及向下 `depth` 层可达子图与缓存状态 |
| `source` | `--project <dir> --method <s1> [--method <s2> ...] [--db <file>]` | 按选择器切取 1-based 带行号源码与调用点 |
| `prepare` | `--project <dir> (--method <s1> ... \| --input <methods.json>) [--force] [--db <file>]` | **差量领题**：校验 `stale`；对已缓存方法返回 `{ methodId, digest, meaning, stepSummaries }`；对未缓存方法返回 `{ methodId, digest, numberedSource, calls }` |
| `save` | `--project <dir> --input <explanations.json \| -> [--db <file>]` | **回写缓存**：批量校验 `digest`、对称 `input/output` 嵌套深度及 `edgeIndex` 合法唯一性，幂等写入 `method_explanations` |
| `build-map` | `--project <dir> --spec <map-spec.json \| -> [--output <dir>] [--template <dir>] [--db <file>]` | **拼装出图**：校验所选方法解释齐全且未过期，生成 `MapData`；传入 `--output` 时自动复制通用前端模板并写入 `src/map-data.js` |
