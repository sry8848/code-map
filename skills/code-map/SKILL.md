---
name: code-map
description: 根据用户指定的业务或执行链路，为 Java、JavaScript、TypeScript 项目生成可交互的代码地图，支持查看源码和沿调用跳转。
---

围绕用户的问题选入口和相关内部块，用中文解释关键步骤，区分源码能证明的调用和推测。

PowerShell 用 `& "$env:NVM_HOME\v24.18.0\node.exe" "<引擎目录>\dist\app\index.js" --help` 查看命令。引擎目录为相对本文件的 `../../engine`。各业务命令带同一个 `--project <目标项目根目录>`。

1. 确认索引范围。缺索引或源码有变化时用 `index`，一次传齐 `--module java:相对目录` 或 `--module typescript:相对目录`（含 JS，根目录用 `.`）。它会替换全图，遗漏模块的缓存也会丢失。
2. 用 `search` 找入口，`subgraph` 追踪上下游，`node --view full` 查完整块。按 filePath 和从 0 开始的 ranges 读源码，留意 fileContext 中的顶层代码。复用未过期且准确的解释。
3. `savenode --input <JSON文件>` 批量保存需要补写的 `[{blockId,digest,explanation}]`。按引擎 `src/explain/explain-service.ts` 的 BlockExplanation 填写。步骤用原文件从 1 开始的行号，每步限一个片段，按返回的 edgeIndex 绑定调用。检查 failed。
4. `build --input <JSON文件> --output <索引范围外的新目录>`，输入 `{title,description,blocks:[{blockId,entry}]}`。仅在有依据时用 bridges 补充跨块关系，详见引擎 `src/map/map-builder.ts` 的 BuildInput。检查 errors 和 warnings，核对漏线后给用户 start.cmd 路径。
