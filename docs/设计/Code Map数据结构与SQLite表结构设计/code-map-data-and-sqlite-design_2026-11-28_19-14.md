# Code Map｜数据结构与 SQLite 表结构设计（V0.3）

> 状态：**V0.3，静态方法底图与查询 CLI 已落地并通过 BizEdu 真实验收**  
> 用途：记录当前已实施的底座架构、SQLite 表结构、内容寻址缓存机制，以及后续 AI 加工与渲染装配的衔接协议。

## 1. 核心目标与架构原则

1. **终极目标与省 Token 准则**：最终产物是面向阅读者的交互式代码地图（目录 → 文件 → 方法卡片 → 业务逻辑步骤与调用连线）。一切程序侧的静态提取、图查询与本地持久化，唯一目的都是**免去 AI 盲目全文搜索的开销，并让已分析的方法跨地图、跨会话零 Token 复用**。
2. **`Core + CLI` 兼容“订阅账号优先 + 未来 API 扩展”**：
   - 订阅账号宿主（Codex / Antigravity / Claude Code）是“AI 在外、引擎在内（控制反转）”，由宿主 Agent 调用本地 CLI 查询底图、领取未缓存源码并回写解释；
   - API 模式是“引擎在外、AI 在内”，未来只需在外层增加薄调度器直接 `import` 同一套核心库。
3. **不重复造宿主已有的轮子**：宿主 Agent 自带极速文件树与 `ripgrep` 搜索（还能覆盖 `.yml` / `.xml` 等非 Java 配置），因此引擎不维护冗余的类概览搜索排名系统，专注解决 `grep` 无法准确回答的问题：**编译期精确的方法连接关系、接口到实现类的映射、单方法源码精准切片与内容指纹缓存**。
4. **静态底图无脑全量重建 + AI 解释按内容指纹（`digest`）持久隔离**：
   - MVP 阶段项目代码变更后，静态方法底图直接单事务清空重灌，不做高复杂度的增量图更新；
   - AI 加工结果按方法内容指纹 `digest` 存储在独立表中，不与静态表建级联删除外键，天然保证全量重建不丢缓存、同文件行号平移不失效、方法内部修改自动失效。

---

## 2. 端到端数据流与分层架构

```mermaid
flowchart TD
    SRC["Java 项目源码 + index.scip"] -->|"rebuild 命令\nscip-extractor.ts"| STATIC[("SQLite 静态底图表\nmethods / call_edges / impl_edges\n(每次全量事务覆盖)")]
    STATIC -->|"find / subgraph / source 命令\nquery-service.ts"| AGENT["宿主订阅账号 Agent\n(或未来 API 调度器)"]
    AGENT -->|"1. 在底图上圈定本次地图范围 MapSpec\n2. 仅对未命中缓存的方法生成步骤解释"| CACHE[("SQLite 持久缓存表\nmethod_explanations\n(按 digest 内容寻址，持久保留)")]
    STATIC -->|"提供最新路径、绝对行号、连接关系"| HYDRATE["动态渲染装配层 (后续阶段)"]
    CACHE -->|"按 digest 匹配提供职责、出入参、步骤"| HYDRATE
    HYDRATE --> UI["交互式代码地图前端"]
```

---

## 3. 已落地的 SQLite 数据库与表结构

- **技术选型**：Node.js 24 内置 `node:sqlite`（`DatabaseSync`），启用 `WAL` 日志模式与 `busy_timeout = 5000`，零第三方原生二进制依赖。
- **默认存储路径**：`<projectRoot>/.code-map/graph.sqlite`（创建 `.code-map/` 时自动写入 `.gitignore` 内容 `*`，确保不污染目标仓库 Git 状态；支持 `--db` 覆盖）。

### 3.1 完整 SQL DDL

```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

-- 1. 项目真实源码方法表（静态底图顶点）
CREATE TABLE IF NOT EXISTS methods (
  method_id TEXT PRIMARY KEY,        -- SCIP 方法 symbol（local 符号加 local:<filePath># 前缀）
  name TEXT NOT NULL,                -- 方法短名称，如 mobileHome
  file_path TEXT NOT NULL,           -- 相对项目根目录的 / 分隔路径
  start_line INTEGER NOT NULL,       -- 0-based 包围起始行（SCIP enclosingRange，含方法级注解）
  start_col INTEGER NOT NULL,        -- 0-based 包围起始列（UTF-16）
  end_line INTEGER NOT NULL,         -- 0-based 包围结束行
  end_col INTEGER NOT NULL,          -- 0-based 包围结束列（左闭右开）
  signature TEXT NOT NULL,           -- 方法注解与声明签名（SCIP signatureDocumentation.text）
  has_body INTEGER NOT NULL,         -- 1 = 有方法体；0 = 接口或 abstract 纯声明
  digest TEXT                        -- has_body=1 时为 SHA-256 内容指纹；has_body=0 时为 NULL
);
CREATE INDEX IF NOT EXISTS idx_methods_name ON methods(name);
CREATE INDEX IF NOT EXISTS idx_methods_file ON methods(file_path);
CREATE INDEX IF NOT EXISTS idx_methods_digest ON methods(digest);

-- 2. 项目内方法调用边表（每次调用位置存一行，支持正反向快速导航）
CREATE TABLE IF NOT EXISTS call_edges (
  caller_method_id TEXT NOT NULL,    -- 调用发起方 method_id
  edge_index INTEGER NOT NULL,       -- 方法内按源码位置从 0 递增的稳定序号
  callee_method_id TEXT NOT NULL,    -- 指向的项目内目标 method_id
  rel_line INTEGER NOT NULL,         -- 相对于 caller.start_line 的行偏移（line - start_line）
  line INTEGER NOT NULL,             -- 0-based 绝对行号
  start_col INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  PRIMARY KEY (caller_method_id, edge_index)
);
CREATE INDEX IF NOT EXISTS idx_call_edges_callee ON call_edges(callee_method_id);

-- 3. 项目自有接口实现 / 方法覆写边表（单向：基方法 -> 实现方法）
CREATE TABLE IF NOT EXISTS impl_edges (
  base_method_id TEXT NOT NULL,      -- 项目内接口或父类被覆写方法 method_id
  impl_method_id TEXT NOT NULL,      -- 项目内具体实现类方法 method_id
  PRIMARY KEY (base_method_id, impl_method_id)
);
CREATE INDEX IF NOT EXISTS idx_impl_edges_impl ON impl_edges(impl_method_id);

-- 4. AI 单方法加工持久缓存表（rebuild 静态底图时严禁清空此表！）
CREATE TABLE IF NOT EXISTS method_explanations (
  digest TEXT PRIMARY KEY,           -- 方法内容寻址指纹
  explanation_json TEXT NOT NULL,    -- AI 生成的单方法结构化解释 JSON
  updated_at TEXT NOT NULL           -- ISO 时间戳，便于后续按需垃圾回收清理
);
```

---

## 4. 关键静态提取与缓存一致性机制

### 4.1 真实方法筛选与噪声源头剔除
1. **Lombok 合成方法与隐式默认构造器剔除**：
   - 仅保留同时具备 `nameRange` 与 `enclosingRange`、满足 `containsRange(enclosingRange, nameRange)` 且两者范围不重合、并且源码切片以 `}`（`has_body = 1`）或 `;`（`has_body = 0`）结尾的方法定义。
   - 编译器生成的无范围默认构造器及 `enclosingRange` 落在 `@Data` / 字段名上的 Lombok getter/setter 在提取源头即被过滤，不进入底图。
2. **第三方通用基接口防串线与单向消重**：
   - `impl_edges` 仅保留 `base_method_id` 与 `impl_method_id` **均存在于本项目 `methods` 表**中的实现关系（如 MyBatis-Flex `IService#save` 等第三方框架基接口在源头直接剔除，防止不同业务模块的 `ServiceImpl#save` 互相串线）。
   - 针对 `scip-java` 在接口方法与实现类方法两侧同时写入 `isImplementation: true` 的对称特性，结合类型级（`#` 符号）继承关系判定方向，严格只保留 `基方法 -> 子类实现方法` 的单向边。
3. **测试与缺失生成文件处理**：
   - 默认排除 `src/test/` 测试源码（可通过 `--include-tests` 开启），防止测试桩类混入实现关系；
   - 对旧索引记录但当前磁盘不存在的生成源码文件（如清理过的 `target/generated-sources/`），记入 `skippedMissingFiles` 容错跳过，不阻断主源码建图。

### 4.2 内容寻址指纹 `digest` 与过期检测（`stale`）
- **指纹公式**：
  对 `has_body = 1` 的方法，将按 `enclosingRange` 切出的源码统一换行符为 `\n`，连同其内部有序调用边列表 `[rel_line, callee_method_id]` 序列化后计算 `SHA-256`：
  ```ts
  digest = sha256(JSON.stringify({ v: 1, src: normalizedSource, calls: edges.map(e => [e.relLine, e.calleeMethodId]) }))
  ```
- **三大收益**：
  1. **行号平移零损耗复用**：同文件上方增删代码导致方法整体下移时，方法自身源码与内部相对行偏移 `rel_line` 完全不变，`digest` 100% 命中原缓存；渲染时用 `当前最新 start_line + 相对偏移` 即可还原最新绝对行号。
  2. **修改代码自动精准失效**：方法体任意字符改动或调用重载目标变化都会改变 `digest`，绝不会将旧解释套在新代码上。
  3. **现场新鲜度保险丝（`stale` 检查）**：调用 `source` 切取源码时，程序现场重算磁盘最新源码的 `digest` 与库内记录对比；若用户在编辑器修改了文件但尚未重跑 `rebuild`，立即返回 `stale: true` 预警。
- **孤儿缓存处理**：方法删除或切换 Git 分支后留在 `method_explanations` 中的旧 `digest` 记录体积微小且切回分支即可复活命中；后续如需清理，仅需执行 `DELETE FROM method_explanations WHERE digest NOT IN (SELECT digest FROM methods WHERE digest IS NOT NULL)`。

---

## 5. 已实现的查询与构建 CLI 契约

`engine/dist/app/index.js` 提供 4 个子命令，标准输出固定为纯 JSON：

| 命令 | 参数 | 功能说明 |
| --- | --- | --- |
| `rebuild` | `--project <dir> [--scip <file>] [--db <file>] [--include-tests]` | 从 `index.scip` 原子刷新静态底图三张表，输出统计与缺失文件清单 |
| `find` | `--project <dir> --query <keyword> [--limit 30] [--db <file>]` | 按方法名、类名、路径或注解字符串（如 `/mobile/home`）定位候选方法及缓存状态 |
| `subgraph` | `--project <dir> --method <selector> [--depth 1] [--db <file>]` | 查询直接上游 `callers` 及向下 `depth` 层可达方法、调用边与接口实现边（自动穿透项目内接口到实现类） |
| `source` | `--project <dir> --method <s1> [--method <s2> ...] [--db <file>]` | 批量切取 1-based 带行号方法源码、内部有序调用点及 `stale` / `cached` 状态 |

> `--method` 支持完整 SCIP symbol，也支持 `CmsPortalController#mobileHome` 等简写后缀；遇到同名重载歧义时明确报错列出全部候选完整 ID，绝不盲猜。

---

## 6. 下一阶段待落地协议轮廓（AI 加工缓存与动态渲染装配）

底座就绪后，后续阶段将在此表结构上衔接两项轻量结构：

1. **单方法 AI 加工缓存结构（写入 `method_explanations.explanation_json`）**：
   - 包含 `meaning`（中文一句话职责）、`inputs`（参数说明与可选无参说明）、`output`（返回摘要与关键字段）、`steps`（编号业务步骤、`tone`、相对方法首行的行偏移 `relLines`、以及本步触发的 `edgeIndex` 与 `certain | conditional` 执行性质）。
2. **单张地图范围编排单（`MapSpec`）与动态渲染装配**：
   - AI 在底图上圈定范围后产出轻量 `MapSpec`（地图标题、默认展开起点 `entryMethodIds`、纳入展示的方法集合 `includedMethodIds`、以及可选用于表达拦截器/切面等框架级先后关系的隐式连线 `implicitEdges`）；
   - 渲染装配层在输出时按 `methods.digest = method_explanations.digest` 动态合并静态最新位置与缓存解释，生成前端渲染模型。
