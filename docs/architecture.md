# Code Map 基础架构

Code Map 从用户指定的方法入口追踪调用关系，由 AI 阅读各个方法的完整源码并拆分逻辑步骤，再结合静态分析得到的调用关系生成交互式代码地图。一个逻辑步骤可以包含零个、一个或多个方法调用。

## 技术栈

- `engine/` 是独立的 Node.js + TypeScript 工程，采用 ESM。类型检查和编译使用 TypeScript，编译产物位于 `engine/dist/`。
- Java 语义分析使用 scip-java。JDK Tree API（`com.sun.source`）识别真实的调用表达式，两部分结果按源码位置匹配。Node.js 通过子进程运行独立的 JDK 工具。
- 调用关系由 TypeScript 基于内存数据和 SQLite 查询处理，SQLite 负责本地持久化。
- AI 能力封装在独立模块中，模型和 SDK 待定。未来各语言独立实现分析，并向核心引擎提供统一的结果。
- `code-map-template/` 保留现有 Vite + JavaScript 交互式地图前端。

## 引擎目录职责

| 路径 | 职责 |
| --- | --- |
| `engine/src/app/` | 协调项目索引、入口遍历、AI 分析、缓存和地图输出。 |
| `engine/src/analyzers/java/` | 分析 Java 项目，融合 SCIP 语义符号和 JDK AST 识别的调用表达式。 |
| `engine/tools/java-ast/` | 存放由 Node.js 子进程调用的 JDK Tree API 语法提取工具。 |
| `engine/src/graph/` | 查询调用关系、从入口遍历，以及处理静态分析得到的实现候选。 |
| `engine/src/explain/` | 让 AI 阅读单个方法的完整源码，拆分并解释方法的逻辑步骤。 |
| `engine/src/storage/` | 统一处理 SQLite 读写和本地持久化。 |
| `engine/src/map/` | 将静态分析事实与 AI 解释组装成交互式地图所需的数据。 |
| `engine/src/contracts/` | 预留给跨模块共享类型，具体契约待定。 |

在 `engine/` 下依次运行 `npm ci`、`npm run typecheck` 和 `npm run build`。引擎与前端的基础验证均使用 Node.js 24.18.0。
