# Code Map 基础架构

Code Map 用于将项目真实代码转化为面向阅读者的交互式代码地图：底层通过静态索引构建全项目“方法底图”，再由 AI 在底图上圈定业务链路范围、按需阅读方法完整源码并拆解业务逻辑步骤，最后组装为交互式前端页面。所有确定性的索引、切片与缓存设计均服务于**减少 AI 搜索与重复分析的 Token 开销**。

## 技术栈与运行模式

- **`engine/`**：独立的 Node.js（`>= 24.0.0`）+ TypeScript（ESM）工程，编译产物位于 `engine/dist/`。
- **多语言静态提取架构（Java 已落地）**：通过统一的语言分析器契约分离“源码 → `index.scip` 生成”与“`index.scip` → 方法底图提取”两步。Java 侧自动调度本机 `scip-java` 与 Maven / Gradle 从项目源码生成 `.code-map/index.scip`，再通过官方 `@scip-code/scip` 与 `@bufbuild/protobuf` 在 Node.js 内解码并结合源码提取项目自有真实方法、调用边与接口实现边。
- **本地存储与缓存**：使用 Node.js 24 内置 `node:sqlite`（`DatabaseSync`），零 C++ 原生编译依赖。默认落库于被分析项目的 `.code-map/graph.sqlite`（自动生成 `.code-map/.gitignore` 防止污染目标仓库 Git 状态）。静态底图支持单事务原子全量重建，AI 单方法加工结果通过内容指纹 `digest` 独立持久缓存复用。
- **`Core + CLI` 双模兼容架构**：
  - **订阅账号 / 宿主 Agent 模式（优先）**：宿主 AI（如 Antigravity、Codex、Claude Code）通过调用 `engine` 的标准 JSON CLI 子命令查询方法底图、按需拉取未缓存方法源码并写回解释结果。
  - **API 独立运行模式（可扩展）**：外部调度器可直接 `import` `engine` 核心模块并对接大模型 SDK，100% 复用同一套存储与数据模型。
- **`code-map-template/`**：现有 Vite + JavaScript 交互式代码地图前端模板。

## 引擎目录职责

| 路径 | 职责 |
| --- | --- |
| `engine/src/contracts/` | 跨模块共享的核心图节点、连接边与数据契约（`method-graph.ts`）。 |
| `engine/src/analyzers/` | 定义跨语言统一的 `LanguageAnalyzer` 接口与路由字典（`index.ts`）；`java/` 下包含从源码调用 `scip-java` 生成索引的 `scip-indexer.ts`，以及从 `index.scip` 过滤合成符号并提取真实方法底图与 `digest` 的 `scip-extractor.ts`。 |
| `engine/src/storage/` | 基于 `node:sqlite` 管理静态底图表全量刷新与 AI 解释缓存持久化（`sqlite-store.ts`）。 |
| `engine/src/graph/` | 面向 AI 导航的方法查找、上下游及接口穿透子图查询、带 `digest` 过期核验的方法源码切片（`query-service.ts`）。 |
| `engine/src/explain/` | 预留给单方法 AI 逻辑步骤加工读写与校验。 |
| `engine/src/map/` | 预留给将圈定的方法子图与 AI 解释缓存动态装配为前端可渲染数据。 |
| `engine/src/app/` | 暴露标准 JSON CLI 入口（`rebuild` 支持从源码自动生成 `index.scip` 并入库，以及 `find` / `subgraph` / `source` 查询）及模块导出（`index.ts`）。 |

在 `engine/` 下使用 Node.js `24.18.0` 依次运行 `npm ci`、`npm run typecheck`、`npm run build` 和 `npm test` 完成验证。
