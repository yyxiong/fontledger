# Dataset changelog

> 格式：`data-vX.Y.Z (YYYY-MM-DD) — 摘要`。由 `npm run release` 与人工审核共同维护。

## Unreleased

- 初始化数据仓结构（Node.js/TypeScript pipeline）。
- 首批官方来源种子：Inter、Noto Sans SC、Noto Sans TC、Source Han Sans。
- Schema A0 调整（`docs/decisions/0006-usage-rule-version-binding.md`）：
  - `FontVersion.version` 与 `repositoryCommit` 语义拆分（version 不再存 commit hash）。
  - `Evidence` 增加多对多显式关联（fontVersionIds/fontFileIds/licenseIds）。
  - 标准 License `officialUrl` 归位 SPDX 定义页；来源文件 hash 只留在 Evidence。
  - `FontFamily`/`Source`/`Candidate` 增加 `tags` 分类维度。
  - 目录 `fonts/` 统一更名为 `families/`；移除占位 FontFile 记录。
  - fetch 按内容 hash 去重共享 evidence（Noto SC/TC 共用同一 OFL 文本）。
- 里程碑 A（流水线可信化）：
  - normalize/validate/fetch/monitor/inspect-font 全链路单测（41 个，网络 mock，不依赖外网）。
  - validate 门禁补全：`restricted` 必有证据、`conflicting` 必须 ≥2 条证据、License `spdxId`/`licenseRef` 互斥校验、SPDX 官方 URL 校验。
  - Golden Dataset 回归：`evaluation/cases/` 4 类 case 随 validate 运行。
  - 可复现门禁：normalize 内容不变时时间戳稳定 + manifest `datasetHash`；CI 双跑 diff 检查。
