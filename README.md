# FontLedger

Evidence-backed font license data. 这是 **数据仓**：独立自建字体授权事实型数据集，由 Node.js/TypeScript 脚本完成发现、清洗、校验、监控与发布；GitHub Actions 负责编排。

项目说明、决策与竞品验证见上一个目录 `../docs/`（尤其是 `repositioning-execution-plan.md` 与 `data-pipeline-github-actions.md`）。

## 定位

- 不镜像字体文件，不导入任何现成第三方数据库。
- 只记录可追溯的官方来源、版本/文件关系、License、Evidence 与用途规则。
- `unknown` 与 `conflicting` 是一等状态，不默认推断为允许。
- 双层模型：
  - **deep**：人工核对的深度样本（CJK + 版本差异 + 自定义 Foundry），逐文件存储。
  - **catalog**：Google Fonts 当前在架的 OFL 目录（约 1,860 家族），自动导入、OFL 模板规则、`needs_review`，合并为 bundle 存储。

## 快速开始

```sh
npm install
npm run typecheck
npm test
npm run pipeline      # discover → fetch → normalize → validate
```

单步执行：

```sh
npm run discover      # 读取 datasets/sources.json，生成候选（重复运行 discoveredAt 稳定）
npm run enrich        # 拉取 Google Fonts 元数据，建立候选 → 显示名/官方页/排序索引
npm run promote -- --all              # 将匹配元数据的 OFL 排队候选提升为 catalog（--batch N 分批）
npm run fetch         # 并发抓取官方授权文本（--force / --concurrency N），内容寻址去重
npm run import-files  # 从 pinned commit 抓取 deep 版本字体文件元数据（--force / --family X / --concurrency N）
npm run normalize     # 规范化为 schema，绑定版本与证据；deep 逐文件、catalog bundle
npm run validate      # 结构 / 引用 / 规则 / 合规门禁 + Golden Dataset 回归
npm run monitor       # 检查上游 commit / License hash / Release tag / 链接可用性（写入漂移事件历史）
npm run release       # 生成 dist/dataset.json、dist/freshness.json 与 SHA256SUMS
npm run inspect-font -- path/to/font.ttf   # 本地字体元数据（fontkit）
npm run lockfile -- generate --project ../my-app --dataset dist/dataset.json --release data-v0.5.0
npm run lockfile -- drift --lock ../my-app/font-license.lock.json --dataset dist/dataset.json --release data-v0.5.0 --json report.json --sarif report.sarif
npm run license-diff -- source --source gf-inter --json artifacts/license-diff.json --rss artifacts/license-diff.xml
npm run license-diff -- backtest --cases evaluation/license-diff/cases.json --json artifacts/license-diff-backtest.json
```

discover 上游扫描需要 `GITHUB_TOKEN`（匿名 API 限流 60 次/小时，共享出口 IP 很容易耗尽）：

```sh
GITHUB_TOKEN=$(gh auth token) npm run discover
```

`import-files` 同样会读取 `GITHUB_TOKEN`（Contents / Trees API），首次全量约 600MB 下载，只保留 sha256/size 元数据。

## 别名注册表与人工来源补充

`datasets/aliases.json` 是站点搜索、inspector 与 lockfile 共用的人工维护别名唯一数据源，结构为 `{ alias, family, kind, sourceUrl, note }`，`kind` 仅允许 `variable_package` / `icon_variant` / `legacy_name` / `vendor_alias`。`normalize` 会把别名合并进对应家族的 `aliases`（排序去重），`validate` 校验 schema、HTTPS 来源、未知家族、自别名、与其他家族名/别名/重复别名的冲突，以及是否已应用；`licenya/scripts/fetch-dataset.mjs` 原样把 `family.aliases` 导出到运行时 `catalog.json`，无需新增 release 字段。首批条目：`Inter Variable` → `Inter`（Fontsource CSS），`Google Material Icons Filled` / `Material Icons Filled|Outlined|Round|Sharp|Two Tone` → `Material Icons`（Google Fonts CSS / 图标页）。没有共享授权证据的名称（例如 `Google Sans Display` 与 `Google Sans`）不建立别名，站点侧保持显式 `unknown`。

Google Fonts 之外的开源家族走既有 deep 流程，不批量导入第三方数据库、不提交字体二进制：

1. 在 `datasets/sources.json` 增加官方仓库来源，pin 到不可变 release tag/commit，记录 `officialUrl`、`expectedLicense`、`foundry`、`version` 与指向该 commit 的 `licenseUrl`（例如 Paper Mono：`paper-design/paper-mono` `v1.000`，`LICENSE.txt` pinned commit）。
2. 运行 `npm run discover && npm run fetch && npm run normalize && npm run metrics && npm run validate`，生成 candidate、append-only evidence、family/version 与来自真实许可证文本的 11 条用途规则；所有新家族初始状态保持 `needs_review`，不推断为 `allowed`。
3. 在 `datasets/CHANGELOG.md` 记录来源依据、pin/commit、许可证 hash 与规模变化；仅当官方包/仓库实际使用某别名时才添加进 `aliases.json`。
4. 后续扩容以站点 inspector 覆盖测试中的高频未命中名称为准，逐一提供官方来源与证据，不做无依据批量扩容。

## Pin 审核操作说明

`sources.json` 中每个来源的 `pinnedCommit` 是数据集引用上游的锚点。审核流程：

1. **触发**：`npm run monitor` 报告 `needsPin`（无 pin）或 `pinned ≠ latest`（上游前进），详见 `datasets/changes/pending.json`。
2. **确认**：检查上游 `repoPath` 的最新 commit 是否影响我们引用的内容（`OFL.txt` / `LICENSE.txt` 等）。用 `gh api repos/<owner>/<repo>/commits?path=<repoPath>&per_page=1` 查看；对 release 型仓库优先 pin release tag 对应的 commit（不可变）。
3. **更新**：改 `sources.json` 的 `pinnedCommit` 与 `licenseUrl`（URL 中嵌入同一 commit），提交信息注明依据（release tag / commit 日期 / diff 结论）。
4. **重跑**：`npm run fetch && npm run normalize && npm run validate`。若 License 文本内容 hash 变化，会生成新的 append-only evidence；默认按实质性冲突把该版本标记为 `conflicting` 等待人工复核。仅当 curated `conflict` 明确为 `type: license_revision` + `materiality: non_substantive`（例如仅版权署名/FAQ URL 变化、许可正文与 RFN 未变）时，才保留双份证据而不标冲突（见 `datasets/imports/conflict-taxonomy.md`）。
5. **留痕**：`datasets/CHANGELOG.md` 记录 pin 变更。

数据策略：pin 前进**不自动跟随**；monitor 只报告差异，重 pin 必须人工确认后提交。

## 新鲜度与处理 SLA

- `monitor` 每 6 小时运行一次，维护 `datasets/changes/{pending,license-hashes,releases,drift-events}.json`。
- `drift-events.json` 是 append-only 的漂移事件历史：`firstDetectedAt` 记录首次发现，snapshot 恢复正常后写入 `resolvedAt`。
- `npm run release` 由上述输出与 evidence 生成 `dist/freshness.json`：每家族的 `lastVerifiedAt`（evidence 最后获取/核验）、`checkedAt`（monitor 最后检查）、`upstreamPending`、`pendingSince` 与原因。站点从 Release 资产读取，不新增 network 请求。
- **SLA**：已发现的 commit / License hash 漂移在 **7 天内**完成复核；无法复核的链接保持 `unavailable` 并在发布说明中保留。漂移标记不改变既有授权结论。
- **D9 指标**：`npm run metrics` 计算"漂移首次检测 → 事件解决"的日中位天数（`d9DriftResolutionDays`），同时输出已解决/未解决事件数；无已解决事件时为 `null`。事件未变化时重跑输出与 manifest 均保持稳定。

## 社区证据修正闭环

站点记录页的“报告修正”会打开预填的 `license-correction.yml` issue。自动流程只处理**公开证据/链接追加**：

1. `correction.yml` 在 issue 带 `correction` label 时运行，`gh issue view` 读取结构化字段。
2. `npm run correction -- --issue-file <json> --report <path>` 解析 family/version/candidate，校验 HTTPS 来源、可选 SHA256、文本类型；抓取并计算内容 hash。
3. 只向 `candidates.json` 追加 `evidenceIds` 并新建 append-only `evidence/ev_<hash>.json`，写 `corrections/corr_<issue>.json` 审计记录；不覆盖旧 evidence。
4. 新 hash 与已有证据不同且 candidate 尚无 `conflict` 时，issue 必须提供 `conflict-type` + `conflict-note`，否则拒绝；不会猜测冲突类型，也不会把冲突版本标成已核验。
5. 校验通过后跑 `normalize` + `validate`，在 `data-bot/correction-<N>` 分支签名提交并创建带 `correction`、`needs_review` 的 PR，评论 issue。**不自动合并。**
6. 合并后 `publish.yml` 检测到 `datasets/corrections/` 变更，在 `AUTO_DATASET_RELEASE=true` 时创建 `data-vX.Y.Z`（patch 递增）、上传资产并在同一 job 触发站点重建。

自动流程不会修改 `UsageRule.status` / `conditions` / `reviewedAt`、许可证结论或 `licenseUrl`，也不会解析 issue 的 `expected` 自由文本（仅保留在审计记录与 PR 中供人审阅）。`metadata` / `usage_rule` / `license_text` 类型直接转 `needs_review`。

操作要点：

- **标签**：`correction` 触发；`correction-hold` 暂停处理；`needs_review` 表示等待人工。`monitor` 每 6 小时会兜底创建这些标签；首次启用可手动运行一次 `monitor`（或先手动创建 `correction`），否则模板打标时标签还不存在。
- **权限**：workflow 需要 `contents` / `issues` / `pull-requests: write`；仓库需开启 “Allow GitHub Actions to create and approve pull requests”，否则分支保留、需手动建 PR。
- **开关**：`AUTO_DATASET_RELEASE` 仓库变量默认未设置（关闭）；`LICENYA_DEPLOY_HOOK` secret 未配置时只发 warning。pilot 先用 preview deploy hook。
- **版本策略**：自动发布只递增 patch；minor/feature 版本仍人工发布。人工 `release: published` 事件继续上传资产并触发站点。
- **审核清单**：确认 issue 来源与 PR 中 `sourceUrl`/`contentHash` 一致；社区证据为 `community_submitted`、`verifiedAt: null`；冲突 PR 的 `conflict` 元数据与 issue 说明一致；确认 `git diff` 仅涉及 `datasets/`；确认 DCO 签名与 `validate`/Golden Dataset 全绿。
- **本地演练**：`npm run correction -- --issue-file /tmp/issue.json --dry-run` 可完成解析、抓取与冲突判断而不写文件。
- **内容寻址去重**：相同内容的不同 URL 会复用已有 evidence，原始 evidence 的 `sourceUrl` 不被覆盖；新 URL 保留在 correction 审计记录中。
- **旧 issue 兼容**：缺少 `correction-type` 时按 `evidence_link` 处理；若新内容导致冲突但未提供 `conflict-type`/`conflict-note`，则拒绝并转人工。

## Font License Lockfile + Drift Bot（EXT-01）

- `font-license.lock.json` 固定 dataset release、家族/版本、字体文件 SHA256、使用维度、规则与证据；schema 见 `schema/font-license.lock.schema.json`，说明与接入见 [`docs/lockfile.md`](docs/lockfile.md)。
- 扫描 `package.json` 的 `@fontsource*`、CSS `@font-face` 与本地字体目录；文件哈希优先匹配；多版本无法唯一定位、未匹配输入与 `rule_missing` 均保持 `unknown` 并阻断。
- `lockfile drift` 对比锁文件与当前数据集，输出 JSON / SARIF 与 CI 退出码（0 通过、1 阻断、2 输入错误）；`unknown` / `conflicting` / `restricted` 默认阻断，release 必须显式 `data-vX.Y.Z`，禁止静默跟随 latest。
- GitHub Action：`.github/actions/font-license-lock/action.yml`。**不替代完整 SCA，不自动修复许可证**；外部 gate（真实仓库回放、试点、接入统计）尚未完成。

## 条款级 License Diff（EXT-02）

- 对同一许可证两个版本/两次抓取做段落与句子级 diff，标注变化类型并映射 11 个使用维度；支持本地文件、`https://` URL、`evidence:<id>` 与 `source`（`licenseHistory[0]` → `licenseUrl`）。
- 输出确定性 JSON / RSS 2.0；`--queue` 写入 `datasets/license-diffs/review-queue.json` 与记录并回填 DIF-02 冲突记录的 `licenseDiff` 摘要（`normalize` 自动保留回填），`--issue-dir` 生成 DIF-12 人工复核 issue 草稿。`validate` 校验记录/队列与冲突引用。
- 默认只展示“条款文本变化 + 涉及维度”，`wordingGate.status = pending_legal_review`、`externalExplanatoryCopy = null`，**不自动生成可以做/不可以做结论**；对外解释性文案与法律审查 gate 尚未通过。
- 回测：`npm run license-diff -- backtest --cases evaluation/license-diff/cases.json`。本地 12 个回归 fixture 全通过、0 误报、0 法律结论泄漏；20 个真实变更历史与人工复核 gate 尚未完成。详见 [`docs/license-diff.md`](docs/license-diff.md)。

## 质量门禁

- **门禁（validate）**：schema / ID 唯一（含 catalog bundle）/ 引用一致性 / `normalizedName` 全库唯一 / catalog 必有 `officialUrl`+`popularity` / 每个 version 至少 1 条 evidence / `conditional` 必带条件 / `allowed`、`restricted` 必有证据 / `conflicting` 必须 ≥2 条 evidence 且 ≥2 个不同 `contentHash`、带 conditions 与 curated `conflict` 元数据且 `materiality = substantive`（见 `datasets/imports/conflict-taxonomy.md`）；`non_substantive` 仅允许 `license_revision` 且必须有 `licenseHistory`；非冲突版本不得携带 `conflict` / License 必有 `spdxId` 或 `LicenseRef-*`（互斥）/ SPDX License 的 `officialUrl` 必须指向 SPDX 定义 / 不提交字体二进制。
- **Golden Dataset**：`evaluation/cases/`（标准 OFL / 自定义授权 / 冲突 / 缺失 4 类），随 validate 每次回归。
- **可复现**：normalize 对内容未变的记录保留时间戳；manifest 以 `datasetHash` 判定内容变化；CI 中第二次 normalize 必须产出与第一次完全一致的结果。

## 目录

```
src/                   Node.js/TS 实现（schema、工具函数、命令）
datasets/              自建数据集（Git 版本化，evidence append-only）
  families/            deep FontFamily 记录（逐文件）
  versions/            deep FontVersion（version + repositoryCommit 分离）
  files/               FontFile（仅有真实字体元数据时生成）
  licenses/            标准 License（officialUrl 指向 SPDX 定义）
  usage-rules/         deep 11 维用途规则（绑定到版本）
  catalog/             catalog 层合并 bundle：families/versions/usage-rules
  evidence/            append-only 证据（内容寻址，多对多关联实体）
  imports/             采集工作区：candidates、gf-metadata、promotion/fetch 报告
  corrections/         社区证据修正审计记录（append-only，按 issue 编号）
  changes/             monitor 检出的上游变更与 normalize 冲突记录
  license-diffs/       条款级 diff 人工复核队列与报告记录（可选）
docs/                  方法论与文档许可
evaluation/cases/      Golden Dataset
evaluation/license-diff/ License Diff 回归 fixture 与回测案例
fixtures/              测试字体（不提交生产字体）
schema/                对外 JSON Schema（font-license.lock.schema.json）
.github/actions/       可复用 composite GitHub Actions
.github/workflows/     CI / 清洗 / 监控 / 发布
```

## 数据模型

`FontFamily → FontVersion → FontFile`；`License → UsageRule`；`Evidence` 通过 `fontVersionIds/fontFileIds/licenseIds` 多对多关联实体。`FontFamily.tier` 区分 `deep`（人工核对）与 `catalog`（GF 目录批量导入，规则 `needs_review`）。`FontVersion.version` 是字体自身版本（nameID 5），上游锚点在 `repositoryCommit`。每条结论可追溯到官方 URL、hash、获取与核验时间。详见 `src/schema.ts` 与 `../docs/decisions/0006-usage-rule-version-binding.md`。

## 许可

- 代码：Apache-2.0（见 `LICENSE`；双许可提案见 `../docs/decisions/0005-license-policy.md`）。
- 自建事实型数据：`datasets/LICENSE-DATA`（CC0-1.0）。
- 文档与条款解释：`docs/LICENSE-DOCS`（CC BY 4.0）。
- 第三方 License 原文、字体文件、商标保留原授权；见 `NOTICE` 与每条记录的 `rights` 字段。

贡献需 DCO 1.1（`git commit -s`），并在 PR 中声明数据来源与权利。
