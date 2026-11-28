# Code Map 数据结构与 SQLite 表结构设计变更记录

## 2026-11-10 19:13，V0.1 → V0.2

- 上一版本为 [V0.1](code-map-data-and-sqlite-design_2026-11-10_18-33.md)，文件名时间取自原文最后修改时间。
- 当前版本为 [V0.2](code-map-data-and-sqlite-design_2026-11-10_19-13.md)。
- 第 4.5 节确定 AI 输入输出结构、方法源码读取方式、调用点 ID 关联规则、JSON 持久化职责与现有前端字段的映射。
- 第 2 节和第 4.3 节同步采用调用点 ID 关联规则。第 8 节移除已确定的两项协议，保留索引和遍历相关议题，并列出复杂方法的 AI 输出验证。

## 2026-11-28 19:14，V0.2 → V0.3

- 上一版本为 [V0.2](code-map-data-and-sqlite-design_2026-11-10_19-13.md)。
- 当前版本为 [V0.3](code-map-data-and-sqlite-design_2026-11-28_19-14.md)。
- **新增**：
  - 确立 `Core + CLI` 双模兼容架构，优先满足订阅账号宿主 Agent（控制反转调用 CLI 查图、领源码、写缓存）并兼容未来 API 调度器直接复用核心模块。
  - 引入基于方法内容指纹 `digest`（标准化方法源码 + 内部相对行偏移调用列表的 SHA-256）的内容寻址缓存机制与现场 `stale` 新鲜度校验，解决同文件行号平移复用与代码修改自动失效问题。
  - 落地 `rebuild`、`find`、`subgraph`、`source` 四个标准 JSON CLI 子命令，确定默认数据库位置为 `<projectRoot>/.code-map/graph.sqlite`（自动维护 `.code-map/.gitignore`）并采用 Node.js 24 内置 `node:sqlite`。
  - 增加后续由 AI 在方法底图上圈定地图范围（`MapSpec`，支持默认展开起点及可选框架隐式连线）再动态装配渲染的设计轮廓。
- **删除**：
  - 移除自写 JDK Tree API / `ast-grep` 双分析器方案，改为纯 SCIP 二进制提取。
  - 移除全量外部/JDK 调用点落库及 `index_metadata` 首版冗余表，源头直接剔除 Lombok 合成方法、无源码默认构造器与第三方通用基接口（如 `IService#save`）实现边。
- **修改**：
  - 数据库静态底图收敛为 `methods`、`call_edges`、`impl_edges` 三张表（每次全量原子覆盖），与 `method_explanations` 持久缓存表物理隔离且不设级联删除外键；`call_edges` 保存相对方法首行的 `rel_line` 与 `edge_index`。
  - **变更原因**：经 BizEdu 真实 `index.scip` 验证，聚焦项目自有真实源码方法后，单靠 SCIP 的 `enclosingRange` 与继承关系即可精准提取方法与连接；去掉重型双分析器与重复造轮子的搜索概览层，能以最小工程复杂度实现省 Token 与缓存复用目标。
