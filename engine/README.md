# Code Map Engine

基于 `index.scip` 构建项目本地 SQLite 方法底图，供宿主 AI Agent（或后续 API 调度层）查询方法上下游连接、切取方法源码并按内容指纹 `digest` 复用 AI 解释缓存。

## 运行环境要求

- **Node.js >= 24.0.0**（使用内置 `node:sqlite` 与 `node:util`）。若系统默认 `node` 版本较低，请先在当前终端切换至 `nvm-windows` 的 `v24.18.0`：
  ```powershell
  $env:PATH = "$env:NVM_HOME\v24.18.0;$env:PATH"
  ```
- **Java 源码自动索引环境**（未显式传入 `--scip` 时需要）：JDK 17+、Maven / Gradle 以及 `scip-java`（Windows 下请使用 `cs install --contrib scip-java` 安装兼容 NTFS 的 `0.12.3`；Linux/macOS 可使用 `0.12.x` 或 `org.scip-code:scip-java >= 0.13.0`；也可通过环境变量 `CODE_MAP_SCIP_JAVA_BIN` 指定可执行文件路径）。
- 构建与测试：
  ```powershell
  npm ci
  npm run typecheck
  npm run build
  npm test
  ```

## 数据库存储约定

- 默认数据库路径：`<project>/.code-map/graph.sqlite`（创建 `.code-map/` 时自动写入 `.gitignore` 忽略全部产物，不污染目标仓库 Git 状态；也可通过 `--db` 指定外部路径）。
- `rebuild` 命令在单事务内全量刷新 `methods`、`call_edges`、`impl_edges` 三张静态表，**不会清空** `method_explanations`（按方法内容指纹 `digest` 存储的 AI 加工缓存）。
- 生成 `index.scip` 到读取源码期间请保持目标项目源码一致；若后续修改了源码但未重新运行 `rebuild`，`source` 命令会通过现场重算 `digest` 标记 `stale: true`。

## CLI 命令用法

成功时标准输出仅打印 JSON（退出码 `0`）；出错时标准错误打印原因（退出码 `1`）。

```powershell
# 1. 从项目源码自动生成 .code-map/index.scip 并全量构建/刷新静态方法底图（也可传 --scip 直接复用已有索引）
node dist/app/index.js rebuild --project <项目根目录> [--lang java] [--scip <index.scip路径>] [--db <sqlite路径>] [--include-tests]

# 2. 按方法名、类名、文件路径或注解片段查找候选方法
node dist/app/index.js find --project <项目根目录> --query "/mobile/home" [--limit 30]

# 3. 查询指定方法的直接上游调用者 + 向下 depth 层可达子图（自动穿透项目内接口实现）
node dist/app/index.js subgraph --project <项目根目录> --method "CmsPortalController#mobileHome" --depth 4

# 4. 批量切取指定方法的 1-based 带行号源码、内部调用列表及 digest 新鲜度状态
node dist/app/index.js source --project <项目根目录> --method "CmsPortalController#mobileHome" --method "CmsChannelServiceImpl#tree"
```
