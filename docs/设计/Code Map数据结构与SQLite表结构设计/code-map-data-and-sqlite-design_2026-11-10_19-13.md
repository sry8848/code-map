# Code Map｜数据结构与 SQLite 表结构讨论记录

> 状态：**V0.2，已确定 AI 方法分析协议**  
> 用途：记录目前达成的共识，为后续 TypeScript 引擎实现提供依据。  
> 注意：**表的职责及存储策略已讨论并认可；具体字段和 SQL DDL 是最小落地草案，尚未经过真实工程实现验证。**

## 1. 产品目标与数据建模原则

Code Map 从用户指定的入口方法开始，追踪项目内的静态调用关系。AI **逐个阅读方法的完整源码**，理解输入、输出及方法内部逻辑，自主划分业务步骤，再把真实调用点关联到相应步骤，最终生成交互式代码地图。

- **逻辑步骤不是方法调用。** 一个步骤可以对应 **0、1 或多个**调用点；即使方法中没有任何调用，仍应正常拆分业务步骤。
- **静态事实与 AI 解释分开。** 分析器确定方法身份、调用位置和目标符号；AI 负责理解业务含义。AI 不应凭空生成方法目标 ID。
- 目前只确定**按方法查询、按调用者查询、接口实现关系查询、按方法复用 AI 解释**等实际访问需求，不为了未来假设增加表和抽象。
- 静态可达图不等于运行时调用轨迹；方法引用、Lambda、多态候选、代理及反射应保留语义差异。

## 2. 数据生成与使用流程

```mermaid
flowchart TD
    SRC[Java 项目源码] --> SCIP[scip-java：符号/引用/实现关系]
    SRC --> AST[JDK Tree API：语法/调用点/源码范围]
    SCIP --> JOIN[内存按文件和源码位置融合]
    AST --> JOIN
    JOIN --> DB[(SQLite：静态索引)]
    ENTRY[指定入口方法] --> BFS[按调用者 SQL 查询并 BFS/DFS]
    DB --> BFS
    BFS --> METHOD[读取完整方法源码并组装 AI 输入]
    METHOD --> CACHE{AI 解释缓存有效？}
    CACHE -->|否| AI[AI 划分逻辑步骤并引用调用点 ID]
    AI --> SAVE[逐方法持久化]
    SAVE --> MAP[关联步骤与真实调用点，组装地图]
    CACHE -->|是| MAP
    MAP --> UI[现有 Code Map 前端]
```

- **索引阶段：** SCIP 和 AST 分别读取同一源码快照，产生各自结果；在内存中做位置匹配；把**融合后的可查询事实**批量写入 SQLite。
- **生成地图阶段：** 从入口查询 `call_sites`，通过 BFS/DFS 发现可达方法；逐个查询 AI 缓存，缺失的才调用模型。
- **数据保存节奏：** 静态索引完整融合后通过事务提交；每个方法的 AI 解释完成并通过必要验证后立即保存，支持中断后复用。
- **不单独持久化邻接表或入口可达子图。** `call_sites` 表已经是调用图的有向边事实；`SELECT ... WHERE caller_method_id = ?` 就是在获取某个方法的邻接关系。遍历队列和 `visited` 保存在内存即可。
- 调用点的**源码位置必须保留**；BFS/DFS 找出可达集合通常不依赖调用顺序，但后续 AI 阅读和步骤挂接需要知道调用在源码中的位置。源码顺序不等同于实际运行顺序。

## 3. 原始数据与持久化策略

| 数据                             | 保存位置             | 原因                           |
| ------------------------------ | ---------------- | ---------------------------- |
| 原始 SCIP 索引（`.scip`，或转换出的 JSON） | **可选文件产物**       | 便于调试、重新融合；不需要每次生成地图都重新读取     |
| 原始 AST 提取结果                    | **临时内存/文件，可选保留** | 主要用于与 SCIP 融合，不需要把整棵 AST 持久化 |
| 融合后的方法定义、调用点、实现关系              | **SQLite**       | 后续按方法 ID / 调用者高频查询           |
| AI 方法解释（含步骤）                   | **SQLite**       | 调用模型成本高；跨入口复用、支持中断后恢复        |
| BFS/DFS 队列、visited、临时查询缓存      | **内存**           | 计算成本低、属于一次运行状态               |
| 入口可达子图                         | **内存**           | 可从 SQLite 重新遍历，不预存每个入口的子图    |
| 最终地图数据                         | **输出文件**         | 交给现有前端加载；无须再复制进 SQLite       |

**不以“是否会丢失”为唯一持久化标准。** 数据生成开销、重复查询频率、是否需要跨任务复用、能否判断过期，也是判断依据。

**关于原始 JSON：** SCIP 的原生结果不必是 JSON；JDK AST API 也不自带固定 JSON 协议。两份 JSON 可以作为实现时的中间文件，但不是数据库的数据模型要求。处理一次后，后续查询融合结果，不重复逐次扫描原始 JSON。

## 4. 第一版数据库划分

采用 **一个被分析项目对应一个 SQLite 数据库** 的方案，暂时不建全局 `projects` 表。数据库文件具体位于项目内的隐藏目录还是 Code Map 的缓存目录，**尚未确定**。

| 表名                 | 粒度             | 核心信息                            | 典型查询              |
| ------------------ | -------------- | ------------------------------- | ----------------- |
| `methods`          | 每个可索引方法一行      | SCIP 方法 ID、签名、文件路径、方法源码范围       | 根据方法 ID 取定义及源码位置  |
| `call_sites`       | 每个真实调用位置一行     | 调用点 ID、调用者 ID、目标 symbol、调用类型、位置 | 根据调用者 ID 获取其全部调用点 |
| `method_relations` | 每条方法实现/覆写关系一行  | 基方法 ID、实现方法 ID                  | 查询某接口/父类方法的实现候选   |
| `method_analyses`  | 每份 AI 方法解释缓存一行 | 缓存键、方法 ID、解释 JSON（含步骤）          | 根据缓存键复用已生成解释      |
| `index_metadata`   | 一个项目索引的元信息     | 源码指纹、分析器版本、索引版本                 | 判断已有静态索引是否有效      |

第一版**不建立**单独的 `logic_steps`、`call_graph`、`reachable_subgraphs`、`projects` 表。`files` 是否独立建表尚无必要性证据，当前用 `methods.file_path` 定位文件。

### 4.1 位置结构（逻辑类型）

```ts
type SourceRange = {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset?: number;
  endOffset?: number;
};
```

- 内部约定使用 **0 起始**行列；范围为**左闭右开**；输出给用户时转换为 1 起始。
- 如保存 offset，应统一编码单位，并确保与同一源码快照一致；SCIP/JDK 的位置转换需验证，包括非 ASCII 字符。
- 可用 JSON 字段保存完整范围；若需要 SQL 按源码位置排序，额外保存可索引的 `call_start_offset`。是否所有节点都存 offset，待实现时根据 AST 输出校准。

### 4.2 方法定义：`methods`

**最小事实字段：**

```ts
type Method = {
  methodId: string;       // 完整 SCIP symbol；项目库内唯一
  filePath: string;       // 项目根目录相对路径
  signature: string;      // 实际方法签名
  sourceRange: SourceRange;
};
```

- 保存**源码中可确认的方法/构造器**。SCIP 可能同时出现合成符号（例如 Lombok 生成方法），不能将所有定义无差别认作可读取源码的方法。
- 源码正文原则上从对应 Java 文件按源码位置读取，不在此表复制整个源码。源码版本变化后，旧位置不得继续当作当前事实使用。

### 4.3 调用点：`call_sites`

```ts
type CallSite = {
  callSiteId: string;               // 某次调用的唯一 ID
  callerMethodId: string;           // 调用发生在哪个方法中
  targetSymbol: string | null;      // 完整 SCIP 目标 symbol；可能不存在于 methods
  kind: "invocation" | "constructor" | "method_reference" | "constructor_reference";
  nameRange: SourceRange;           // 方法名或构造器符号位置
  expressionRange: SourceRange;     // 完整调用/引用表达式位置
};
```

- **一次调用位置一条记录**，即使同一个调用者重复调用同一目标也不能合并。
- `targetSymbol` 是**编译期解析目标**，不保证当前索引中存在同 ID 定义；JDK、外部依赖以及未纳入的模块都可能没有本地方法定义。`null` 表示未解析，不能猜测。
- `method_reference` 是方法引用，不等于当前位置执行方法体；是否向下展开待调用图策略确定。
- 由 AST 识别真实调用语法、SCIP 补充目标 symbol；避免把 `@Operation(summary = ...)` 等注解属性引用误计为调用边。
- 保存位置用于构建 AI 输入和按源码顺序查询。步骤通过调用点 ID 关联，见第 4.5 节。**不用**单独设计 `call_order` 字段。

### 4.4 实现关系：`method_relations`

```ts
type MethodRelation = {
  baseMethodId: string;
  implementationMethodId: string;
};
```

- 表示接口方法/父类方法与实现或覆写方法的**静态关系**。
- 实现目标是**候选**，不应声称运行时一定会进入该实现；Spring 注入、反射和代理等运行时选择另行处理。
- 某些方法关系可能指向当前索引未包含定义的外部方法，不应因此被无声删除。

### 4.5 AI 方法解释：`method_analyses`

`methods` 与 `method_analyses` **分表**：静态代码定义和 AI 解释来自不同阶段，更新与失效条件不同；一个方法未来也可能存在不同模型或提示词版本的解释。

#### AI 输入

```ts
interface MethodAnalysisInput {
  method: {
    signature: string;
    source: string;
  };

  context?: string;

  callSites: {
    id: string;
    expression: string;
    line: number;
    targetSignature?: string;
  }[];
}
```

- `method.signature` 是静态索引记录的当前方法真实签名。
- `method.source` 是当前方法的完整源码，附带从 1 开始的真实文件行号。
- `context` 是可选的必要类级上下文，例如当前方法使用的字段或常量声明。
- `callSites` 提供 SCIP 与 AST 已识别的调用点，帮助 AI 理解调用语义并关联逻辑步骤。
- `callSites[].id` 是本次输入中引用真实调用点的 ID。
- `callSites[].expression` 是调用表达式。
- `callSites[].line` 是调用所在的真实文件行号，从 1 开始。
- `callSites[].targetSignature` 在目标方法签名已解析时提供。

程序从 SQLite 的 `methods` 表读取文件路径和源码范围，使用 Node.js 文件 API 读取本地源码文件，再截取完整方法源码并添加真实行号。读取方法源码时复用已有静态索引，无需重新运行 SCIP 或 AST，也无需在 SQLite 中复制完整源码。

#### AI 输出

```ts
interface FieldDescription {
  name: string;
  summary: string;
  detail?: string;
}

interface LogicStep {
  text: string;

  tone:
    | "normal"
    | "condition"
    | "loop"
    | "finally"
    | "error";

  sourceLines: {
    start: number;
    end: number;
  }[];

  calls: {
    callSiteId: string;
    label: string;
    execution: "certain" | "conditional" | "unknown";
  }[];
}

interface MethodAnalysisOutput {
  meaning: string;

  input: {
    summary: string;
    fields: FieldDescription[];
  };

  output: {
    summary: string;
    fields: FieldDescription[];
  };

  steps: LogicStep[];
}
```

- `meaning` 是 AI 对当前方法总体功能的中文解释。
- `input.summary` 概述方法输入，`input.fields` 逐项解释输入参数或关键输入信息。
- `output.summary` 概述方法返回结果或执行效果，`output.fields` 逐项解释结构化返回结果中的关键字段。
- `FieldDescription` 用 `name` 标识字段，用 `summary` 概述字段含义。可选的 `detail` 补充复杂字段的说明，可用于前端悬浮提示。
- `steps` 由 AI 根据完整方法源码自主拆分，保持真实的处理顺序和条件关系。`steps[].text` 说明该阶段实际完成的业务逻辑，`steps[].tone` 指定展示类型。
- `steps[].sourceLines` 记录源码依据。行号从 1 开始，范围包含 `start` 和 `end`，一个步骤可以关联多个不连续的代码片段。
- `steps[].calls` 列出属于当前步骤的真实调用点。`callSiteId` 必须来自输入的 `callSites[].id`，`label` 说明该调用在步骤中的业务作用，`execution` 表达 AI 对执行条件的判断，无法确定时使用 `unknown`。

#### 步骤划分与调用点关联

AI 按业务意图、数据处理阶段和控制逻辑划分步骤。一个步骤可以引用 0 个、1 个或多个真实调用点。即使方法没有可展开的调用，参数检查、计算、条件处理和返回结果也可以分别构成步骤。多个调用共同完成一个业务目标时，可以放在同一步骤中。`callSites` 只提供辅助信息，调用数量和调用图的完整性均不决定步骤数量。

1. 静态分析识别真实调用点，并为每个调用点提供 ID。
2. AI 阅读完整源码和调用点列表，自主组织逻辑步骤，在 `steps[].calls` 中引用属于该步骤的调用点 ID。
3. 程序按 `callSiteId` 查询静态索引中的真实调用目标，将其关联到对应步骤。目标解析情况以索引记录为准，AI 不能创建调用目标。
4. `sourceLines` 用于展示步骤的源码依据。同一行可能包含多个调用，调用归属以 `callSiteId` 为准。

#### 程序职责与持久化

AI 只输出 `MethodAnalysisOutput`。完整方法 SCIP ID、方法签名、源码文件路径和调用目标的 SCIP symbol 来自静态索引。程序负责目录结构、页面布局，并根据分析结果生成步骤的最终唯一 ID。

程序将方法 ID 和缓存键与本次 AI 请求关联。缓存键覆盖实际 AI 输入、模型及 Prompt 版本，具体指纹算法待定。每个方法分析通过校验后，程序立即保存对应缓存记录，将完整 `MethodAnalysisOutput` 序列化为 JSON 写入 `method_analyses.analysis_json`。步骤随分析结果保存，无需建立独立的 `logic_steps` 表。

#### 与现有 Code Map 前端的映射

现有 `map-data.js` 使用 `methods[].meaning`、`methods[].inputs`、`methods[].inputNote`、`methods[].output`、`methods[].steps` 和独立的 `calls` 数组。后续由地图组装模块进行字段映射。

```ts
mapMethod.meaning = analysis.meaning;

mapMethod.inputNote = analysis.input.summary;
mapMethod.inputs = analysis.input.fields;

mapMethod.output = analysis.output;
```

地图组装模块根据 `analysis.steps` 组装前端步骤和独立的 `calls` 数组，并补充步骤 ID、方法 ID、调用目标和布局信息。`steps[].calls[].execution` 中的 `unknown` 须保留其不确定性，未经确认不得转换为前端的 `certain`。具体前端表现策略后续确定。

### 4.6 索引元信息：`index_metadata`

最少需要记录：

- `source_fingerprint`：用于识别源码及相关构建输入变化；生成算法待定。
- `analyzer_version`：SCIP/AST 及转换器版本信息。
- `index_version`：融合规则/数据模型版本信息。

原则：**先判断索引有效性，再决定是否重新执行分析器**。仅依靠 Git commit 不足以覆盖未提交修改。

## 5. 最小 SQL 草案（字段级，尚未冻结）

以下是能支持当前查询方式的**最小可执行轮廓**，用于说明表边界和索引。`source_range_json` 等 JSON 文本列是当前的低复杂度选择；字段细节后续结合真实生成结果调整。

```sql
CREATE TABLE methods (
    method_id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    signature TEXT NOT NULL,
    source_range_json TEXT NOT NULL
);

CREATE TABLE call_sites (
    call_site_id TEXT PRIMARY KEY,
    caller_method_id TEXT NOT NULL,
    target_symbol TEXT,
    kind TEXT NOT NULL,
    call_start_offset INTEGER NOT NULL,
    name_range_json TEXT NOT NULL,
    expression_range_json TEXT NOT NULL
);
CREATE INDEX idx_call_sites_caller_position
    ON call_sites(caller_method_id, call_start_offset);

CREATE TABLE method_relations (
    base_method_id TEXT NOT NULL,
    implementation_method_id TEXT NOT NULL,
    PRIMARY KEY (base_method_id, implementation_method_id)
);

CREATE TABLE method_analyses (
    cache_key TEXT PRIMARY KEY,
    method_id TEXT NOT NULL,
    analysis_json TEXT NOT NULL
);
CREATE INDEX idx_method_analyses_method
    ON method_analyses(method_id);

CREATE TABLE index_metadata (
    singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
    source_fingerprint TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    index_version TEXT NOT NULL
);
```

**典型查询：**

```sql
-- 读取方法定义
SELECT * FROM methods WHERE method_id = ?;

-- 读取该方法全部调用点，按源码位置排序
SELECT * FROM call_sites
WHERE caller_method_id = ?
ORDER BY call_start_offset;

-- 查看接口/父类方法的静态实现候选
SELECT implementation_method_id FROM method_relations
WHERE base_method_id = ?;

-- 根据输入指纹查找已缓存 AI 解释
SELECT analysis_json FROM method_analyses WHERE cache_key = ?;
```

**注意：** 不为 `call_sites.target_symbol` 强加必须引用 `methods.method_id` 的外键，因为目标经常属于外部依赖或未索引模块。来源方法、范围有效性等由索引生成阶段校验；需要哪些数据库外键与约束，待真实实现时再决定。

## 6. BFS/DFS 的数据访问方式

```ts
const queue = [entryMethodId];
const visited = new Set<string>();

while (queue.length > 0) {
  const current = queue.shift()!; // BFS 示意；大规模队列可改为游标
  if (visited.has(current)) continue;
  visited.add(current);

  const calls = storage.getCallSitesByCaller(current);
  for (const call of calls) {
    // 只对索引内存在定义且按当前策略允许展开的目标继续遍历。
    // 实现候选、方法引用和静态边界的具体策略待讨论。
  }
}
```

- `call_sites` 是**持久化的边集合**；邻接表可以按需 SQL 查询，无须再存一份。
- 一次任务中可用内存 `Map` 缓存已查询方法或调用点，避免重复 SQL；不是必须先将整个数据库加载到内存。
- BFS/DFS 不影响当前数据库逻辑模型。是否让 AI 逐方法决定继续深入、还是先确定静态边界，**后续另行讨论**。

## 7. 数据版本、一致性与中断恢复

1. SCIP、AST 必须对应**同一源码快照**；不能把一边读取到构建生成文件旧版、一边读取到新版的结果直接匹配。
2. 静态索引应在融合与校验完成后，使用 SQLite 事务一次性替换并更新 `index_metadata`；不能把半成品标记为有效索引。
3. 已有 AI 缓存不能仅凭相同方法 ID 就复用；只有输入指纹匹配才可读取。
4. 中断时可以重新进行便宜的入口遍历；已保存且仍有效的逐方法 AI 解释继续复用。
5. 当前不引入任务队列表、Redis、预计算可达闭包或独立图数据库。

## 8. 当前仍待讨论的问题

1. **BFS/DFS 深入边界**。边界是静态预先确定，还是由 AI 逐方法决定是否继续深入？如何处理第三方、生成源码和多态候选？
2. **SQLite 数据库文件位置**。保存在项目内隐藏目录，还是 Code Map 的集中缓存目录？
3. **静态索引指纹与失效规则**。如何覆盖未提交源码、构建配置和生成代码？何时复用原始 SCIP 文件？
4. **实际索引细节**。包括 CallSite ID 生成、完整源码范围持久化、生成方法与构造器边界，以及 SQLite 外键和索引的实际表现。
5. **复杂方法的真实 AI 输出效果**。用复杂方法验证步骤划分、源码范围和调用点关联的实际表现。

---

**本版结论：** 每项目一个 SQLite 数据库；优先持久化 `methods`、`call_sites`、`method_relations`、`method_analyses`、`index_metadata` 五种数据；业务步骤先放在 AI 解释 JSON 中。原始 SCIP/AST 结果可留作文件但非必需；BFS/DFS 状态与入口子图保持内存临时数据；最终地图作为输出文件。**静态调用图用于找到要阅读的方法，AI 对方法内部逻辑的自由拆解才是产品核心。**
