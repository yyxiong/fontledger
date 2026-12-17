# Dataset changelog

> 格式：`data-vX.Y.Z (YYYY-MM-DD) — 摘要`。由 `npm run release` 与人工审核共同维护。

## data-v0.6.0 (2026-12-15)

冲突口径修订与证据/历史能力补齐：多 hash 不再自动判冲突，仅 curated `materiality=substantive` 的差异升级为 `conflicting`，非实质性 `license_revision` 保留双证据与快照 diff。

- 冲突元数据新增 `materiality`（`substantive` 默认 / `non_substantive`）；`non_substantive` 仅允许 `license_revision`，且来源必须声明 `licenseHistory`；`validate` 强制 `conflicting` 版本必须为 `substantive`、非冲突版本不得携带 `conflict`。
- 冲突收敛为 **10 个家族 / 10 个版本 / 110 条 conflicting 规则**：Montserrat、Playfair Display、Noto Sans SC 因 RFN/正文变化保持 `conflicting`；Roboto、Inter 4.1（rsms/inter）、Noto Sans Thai、Fira Code 的署名/FAQ URL 修订降级为 `needs_review`，保留全部证据、版本/证据 diff 与快照；Inter 家族仍因 Google Fonts 来源的 `source_mismatch` 保持冲突。`changes/conflicts.json` 与 `sources.json` 同步更新。
- 新增条款级 License Diff（EXT-02）：段落/句子级确定性 diff、变化类型标注、11 维映射、JSON/RSS 输出、人工复核队列、DIF-02 冲突回填、DIF-12 issue 草稿与回测 harness。
- 新增 Review History 事件账本（EXT-09，`datasets/history/reviews/`，1924 条事件）与 License 文本快照/真实变更回测（EXT-08，1464 个快照）；新增 Font License Lockfile + Drift Bot（EXT-01，`schema/font-license.lock.schema.json` 与 `lockfile` 命令）。
- 当前规模：1906 families / 1914 versions / 107 files / 5 licenses / 1465 evidence / 21054 usage rules；D1 来源可追溯 100%、D2 版本级绑定 100%、D2b 文件绑定 92.00%；`validate` + Golden Dataset 9/9 通过。

## data-v0.5.0 (2026-12-11)

DIF-03 版本差异视图：补录 3 个历史版本，站点样张页支持同家族 A/B 版本对比。

- 新增历史来源：`google-roboto@2.138`（Apache-2.0，2017-05-25）、`gf-opensans@apache`（Apache-2.0，2016-09-26）、`adobe-source-han-sans@1.000`（Apache-2.0，2014-07-11），均指向官方 commit 与授权文本。
- `Source` / `Candidate` / `Version` 增加可选 `commitDate`；discover/normalize 全链路透传；多版本家族按提交日期排序（缺失时回退版本号），不再依赖来源顺序。
- 多版本家族增至 6 个：Source Han Sans（3）、Noto Sans SC（3）、Inter（2）、Roboto（2）、Open Sans（2）、Noto Sans TC（2）；Roboto、Open Sans、Source Han Sans 出现真实许可证或规则差异（OFL-1.1 ↔ Apache-2.0）。
- 站点样张页新增版本对比：license、11 个用途维度 status/conditions、证据数量与 commit 的 A/B 矩阵；条件差异单独展开；`?a=<versionId>&b=<versionId>` 可分享并刷新复现；无 JS 时降级为最新版本摘要；仍只请求单家族切片。
- 当前规模：1906 families / 1914 versions / 21054 rules / 1465 evidence；D1 100%、D2 100%、D2b 92.00%。

## data-v0.4.0 (2026-12-11)

DIF-02 冲突语料扩展：**14 个冲突版本 / 13 个家族 / 4 类冲突**（`license_revision` 7、`source_mismatch` 3、`license_change` 2、`additional_terms` 2）。

- 新增冲突分类法 `datasets/imports/conflict-taxonomy.md`（含 `file_level` 预留类型）。
- `Source`/`Candidate`/`Version` 增加 `conflict: { type, note }`；discover/normalize 全链路传递。
- 冲突版本 11 维规则使用 `conflict-v1`，`conditions` 写明类型、差异说明、适用版本/commit 与每条 evidence 的 URL/hash；`reviewedAt` 保持 null。
- `changes/conflicts.json` 扩充为 `sourceId/familyId/familyName/versionId/type/note/evidenceIds/hashes`。
- validate：冲突规则需 ≥2 evidence 且 ≥2 个不同 contentHash、非空 conditions、reviewedAt 为 null；冲突版本必须带 curated `conflict` 元数据。
- Golden Dataset：新增 5 个冲突案例（覆盖 4 类），总计 9/9 通过。
- 代表家族：Inter、Roboto、Montserrat、Playfair Display、Fira Code、Noto Sans Thai/KR/SC/TC、Source Han Sans、Material Icons、Ubuntu、DejaVu Sans。

## data-v0.1.0 (2026-12-03)

首批深度样本数据集发布：24 families / 29 versions / 4 licenses / 23 evidence / 319 usage rules，D1 来源可追溯 100%、D2 版本级绑定 100%，validate + Golden Dataset 全绿。

- CJK 覆盖：Noto Sans/Serif SC·TC·JP、Noto Sans KR/Thai/Arabic/Hebrew、Source Han Sans（2 版本）、Ma Shan Zheng、ZCOOL QingKe HuangYou。
- 版本差异（L3）：Inter、Noto Sans SC/TC、Source Han Sans 均为多版本家族，版本级独立 evidence + 用途规则绑定。
- 自定义 Foundry（L4）：IBM Plex Sans、DejaVu Sans（LicenseRef-*）+ Material Icons（Apache-2.0），全部 unknown 状态待人工解析。
- 冲突实例（L5）：Noto Sans SC license revision 冲突（两份真实 OFL.txt revision），rules 进入 conflicting 一等状态。
- 全部 evidence 指向官方域（GitHub raw），内容寻址去重；每个家族 100% 有 officialUrl + pinned commit。

## Unreleased

- Phase 4 P4-1/P4-2 本地发布与站点验证（2026-12-17）：
  - 新增 append-only 历史快照 `history/releases/data-v0.10.0.json`（`datasetSha256=831463ba…`、`generatedAt=2026-12-17T15:18:08.923Z`）；修复 `validate` 按语义版本排序 release 快照文件并补回归测试；`npm run validate` 通过（Golden Dataset 11/11）。
  - `npm run release` 连续两次生成一致的 `dist/dataset.json`、`dist/freshness.json`、`dist/history.json`、`dist/SHA256SUMS`（三项 `sha256sum -c` 全 OK），并交叉校验 dataset hash、3 个 history 快照、freshness families/时间/监控计数与 manifest 记录数全部一致；`npm run release:data -- --dry-run --tag=data-v0.10.0` 仅本地生成 notes，未创建 GitHub Release。
  - `licenya` 使用本地 release 产物离线构建 preview 通过（`data-v0.10.0 · 1994 families · 106 family manifests`），新增 `e2e/phase4-preview.spec.ts` 并更新两处旧 E2E 断言；针对性 E2E 23/23、`licenya` typecheck/单测 41 文件 321 项通过；未提交、未推送、未发布 Release、未部署生产。详见 `../../docs/phase4-release-site-2026-12-17.md`。

- Phase 3 文件证据与版本深度（2026-12-17）：
  - 既有 43 个 deep 家族缺口盘点完成：42 个有文件记录，DejaVu Sans 有显式官方 `fileGapReason`；Paper Mono 补齐 6 个官方文件并修复 `discover` 保留既有候选 `files`/`tier`/`foundry`/`aliases`/`licenseHistory` 等 curated 字段；Open Sans 历史 Apache 版本补 6 个官方 TTF；Source Han Sans 1.000 与 Roboto 2.138 写入显式官方 gap（pinned commit 仅源码/资源）。
  - 87 个 Phase 2 新增 deep 家族全部具备文件记录或明确官方 gap：44 个家族 78 条文件记录（全部 `fontkit@3.0.0` parsed 技术档案），43 个家族显式官方 gap；`import-files` 对 manifest/直连文件支持增量补齐（仅下载缺失项、保留已有记录/hash、重跑跳过），gap 候选记录显式 `official file gap` failure 且不 fetch。
  - `imports/catalog-file-pilot.json` 扩展为 20 个显式高频 catalog 家族、44 个文件（全部 pin `google/fonts` commit `9710da1eacb3…`，不做全量下载）；`file-import-report.json` 记录 `catalogPilot` 元数据；修正 `validate` 对 pilot 仓库相对 `path` 与 URL 全路径的错误比较。
  - 数据一致性清理：Material Symbols 6 条文件文件名按 pinned URL 实际 basename 校正（discovery/candidates/files 三层）；移除 manifest 中被配方 include 规则排除的 2 条 `.woff` 条目（Bootstrap Icons、IBM Plex Math）；同步 `admission-report.json` 与 5 个 `admissions-phase2-*` 批次的候选 tags；清理 15 个既有 evidence 文件中 17 条指向不存在版本的孤儿 `fontVersionIds` 引用；`validate` 新增 evidence `fontVersionIds`/`fontFileIds`/`licenseIds` 引用完整性校验。
  - 14 个声明 `licenseHistory` 的 source 生成 14 条 `license-diffs/records` 与 `review-queue.json`（全部 `pending` / `pending_legal_review`），其中 9 条回填 `changes/conflicts.json` 的 `licenseDiff`；Ubuntu 外部页面内容变化未自动关联；不自动跟随新版本、不改写 `UsageRule`，冲突保持 10 个/110 条 conflicting 规则。
  - 当前规模：1994 families / 2002 versions / 241 files（239 唯一 SHA-256，缺失 hash 0）/ 6 licenses / 34 sources / 2121 candidates / 1481 evidence / 22022 rules；deep 130 families / 138 versions，86 个 deep 家族有文件、44 个有显式 gap，92 个 deep 版本有文件；catalog pilot 20 家族/44 文件；文件总大小 1,386,233,152 字节（约 1322.0 MiB），技术档案 241/241 parsed，无孤儿文件、无字体二进制入库。
  - 验证：`inspect-files --force --concurrency 8` 241/241 updated（0 failed、0 download failed）；连续两次 `normalize` 后 `datasets/` 全目录内容哈希一致（复验哈希见 `../docs/phase3-file-depth-2026-12-17.md`）；`metrics` D1 100%、D2 100%、D2b 66.67%、D9 n/a；`coverage-report`；`validate` 通过（Golden Dataset 11/11）；`typecheck` 通过；`npm test` 28 文件 / 250 测试通过（新增 `src/commands.phase3.test.ts` 4 项）。未提交、未发布 Release、未部署。详见 `../docs/phase3-file-depth-2026-12-17.md`。

- Phase 2 官方来源分批扩量（2026-12-17）：
  - 在 `datasets/discovery.json` 新增 21 个 `p2-*` manifest 配方（21 个官方仓库，逐条目 pin 到不可变 commit），分批准入 87 个非 Google Fonts deep 家族（pilot 20 + cjk 49 + dev-ui 9 + system-ui 6 + icon-symbol 3），覆盖 CJK/多语言 56、开发/UI/等宽 16、系统/开源 UI 9、图标/符号 6；`imports/admission-report.json` 合计 87 条。
  - 全部 87 个家族均有 pinned 官方来源、许可证 evidence、`official_repository` 版本记录（`needs_review`）与 11 维规则；OFL 非图标 75 个家族生成 825 条模板规则（allowed 675 / conditional 75 / restricted 75），非 OFL 文本 6 个与图标/符号 6 个家族共 132 条规则保持 `unknown`，冲突数保持 10。Font Awesome 记录 `font-license-ofl-1.1` / `icon-license-cc-by-4.0`（官方 LICENSE 含 Icons CC BY 4.0 与 Fonts OFL 1.1 两节），Material Symbols 与 Bootstrap Icons 分别记录字体/图标许可标签，均不推断 allowed。
  - 为 33 个新增家族导入官方文件指纹（33 文件、33 唯一 SHA-256、0 缺失、全部含 fontkit 技术档案；总计 463,721,260 字节，仅在内存处理、不落盘）；29 个条目通过内容 hash 复用既有 evidence，新增 15 条 evidence。
  - P2-9 新增 `coverage-requests` 命令/`CoverageRequestsRecord` schema/`validate` 交叉校验、公开 issue 表单 `.github/ISSUE_TEMPLATE/family-request.yml` 与 workflow `.github/workflows/coverage-requests.yml`（按频次整理 `imports/coverage-requests.json`，仅创建 `needs_review` PR，不自动合并）；`licenya` 首页/页脚新增中英文公开请求入口。
  - Phase 2 完成时规模：1994 families / 2002 versions / 140 files（139 唯一 SHA-256）/ 6 licenses / 1481 evidence / 22022 rules（allowed 17784、conditional 1976、restricted 1976、conflicting 110、unknown 176）；deep 家族 130、deep 版本 138。验证：`typecheck`、`npm test`（27 文件 / 246 测试）、连续两次 `normalize` 内容哈希一致、`metrics`（D1 100%、D2 100%、D2b 57.25%）、`coverage-report`、`validate`（Golden Dataset 11/11）及新增站点 e2e 全部通过。未提交、未发布 Release、未部署。详见 `../docs/phase2-official-intake-2026-12-17.md`。

- Phase 1 多来源发现、准入与文件导入适配器：
  - 新增 `datasets/discovery.json` 配方与 `DiscoveryRecord` schema：`github-tree`（含既有 `tree-scan` 兼容配方）、`github-release`、受审 `manifest` 三种适配器，支持 include/exclude、license 文件名、名称提取、文件/校验和规则、标签与 pin 校验；`discover` 保留候选状态/证据/发现时间与确定性输出，不自动跟随上游。
  - 新增 `admit` 命令与 `AdmissionsInputRecord` / `AdmissionReportRecord` schema：仅将符合配方 pin 与受审清单的 `queued` 候选原子准入为 `confirmed/deep`，写入 `imports/admission-report.json`，不修改用途规则；拒绝未知/非 queued 候选、pin 过期、非官方 HTTPS/带凭据 URL、不支持 License、commit 形版本号与名称/别名冲突。
  - `SourceRecord.type` 收敛为 `SourceType` 枚举并迁移既有数据；`normalize` 从 source/recipe 传播 `Version.sourceType`，非 OFL 未复核保持 11 维 `unknown`，多 hash 冲突保持 `conflicting`。
  - `validate` 接受 recipe sourceId、校验 discovery 配方与 admission report 一致性，移除 `tree-scan` 特例；`monitor` 增加 recipe commit/tag 漂移检查。
  - `import-files`/`inspect-files` 支持多来源文件解析、可选 SHA256SUMS 校验、大小/数量限制、并发校验、重试、不安全 URL 拒绝、失败/跳过报告与幂等，字体二进制不落盘；`inspect-files` 重新核验 hash 并保留失败记录。
  - Golden Dataset 增至 11 个案例（非 OFL 未复核全 unknown、缺失 evidence 被 validate 拒绝、多 hash 证据全 conflicting）；验证：`npm run typecheck`、`npm test`（239 项）、`npm run validate`（Golden Dataset 11/11）、`npm run normalize` 连续两次零 diff 通过，既有 1907 families / 1915 versions / 21065 rules 无意外变化。未提交、未发布 Release、未部署。

- Phase 0 候选池清理与覆盖度量：新增 `triage` 命令及 `TriageReport` / `TriageDecisions` / `CoverageReport` schema，新增 `coverage-report` 命令并接入 `validate`（schema、确定性、dismissed 引用一致性）。
- `imports/triage-report.json`（确定性、无时间戳）：119 个 queued 候选分类为 18 个 `already_deep` + 101 个 `not_in_gf_metadata`，0 个 `duplicate_name` / `stale_pin` / 未分类；`imports/triage-decisions.json` 逐条记录 119 条人工 `dismiss` 决定并已应用，当前候选状态 confirmed 1915 / dismissed 119 / queued 0。
- `imports/coverage-report.json` 基线：1907 families / 1915 versions / 107 files（106 唯一 SHA-256，0 缺失）/ 5 licenses / 34 sources / 2034 candidates / 1466 evidence / 21065 rules；规则状态 allowed 17109、conditional 1901、restricted 1901、conflicting 110、unknown 44。
- 验证：`npm run typecheck`、`npm test`（220 项）、`npm run validate`（Golden Dataset 9/9）通过；未提交、未发布 Release、未部署。

- 新增人工别名注册表 `datasets/aliases.json` 与 `AliasRecord` schema：`normalize` 将别名合并进 `family.aliases`（排序去重、重复运行稳定），`validate` 门禁校验 HTTPS 来源、未知家族、自别名、与其他家族名/别名/重复别名冲突以及是否已应用。
- 首批有来源别名：`Inter Variable` → `Inter`（Fontsource `@fontsource-variable/inter` CSS）；`Google Material Icons Filled`、`Material Icons Filled|Outlined|Round|Sharp|Two Tone` → `Material Icons`（Google Fonts 图标 CSS / 官方图标页）。`Google Sans Display` 不建立别名，保持显式 `unknown`。
- 新增 deep 人工来源 **Paper Mono**（`paper-design/paper-mono` `v1.000`，pin commit `e6eaea…`，OFL-1.1，`LICENSE.txt` 内容 hash `6c09ddf0…`；officialUrl `https://paper.design/mono`）：生成 1 family / 1 version / 1 evidence / 11 条 OFL 用途规则，版本状态保持 `needs_review`。
- 当前规模：1907 families / 1915 versions / 107 files / 5 licenses / 1466 evidence / 21065 usage rules；`npm test`（214 项）、`npm run typecheck`、`npm run metrics`、`npm run validate`（Golden Dataset 9/9）通过。
- 本地验证生成 `data-v0.9.0` release 历史快照与 `dist/` 产物（dataset hash `184ac1eeb40bb601`，含别名与 Paper Mono 切片；`licenya` 构建 3872 页通过）；未创建 GitHub Release、未提交、未部署。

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
- 里程碑 B1（discover 升级）：
  - Git Trees API（`?recursive=1`）扫描 google/fonts `ofl/` 目录，自动发现新家族候选（status=queued，待人工确认）。
  - ETag `If-None-Match` 条件请求 + `imports/discover-cache.json` 缓存，304 复用路径列表。
  - `Candidate.status`（queued/confirmed/dismissed）：queued/dismissed 不进入 fetch/normalize；人工确认状态不因重跑降级。
  - 实测：pinned commit 扫描发现 2000 个新家族候选；重复运行 diff 为空。
- 里程碑 B2（Source Han Sans pin）：
  - `adobe-source-han-sans` pin 到 `6c709ca72d3d7c46ab42ebecc1a26e7d69595a37`（2.005R release，2025-06-18）；`licenseUrl` 同步指向 pinned commit。
  - LICENSE.txt 内容 hash 与此前 `release` 分支抓取一致，evidence 复用无冲突。
  - README 增加「Pin 审核操作说明」（monitor 触发 → 人工确认 → pin 更新 → 重跑 → 留痕）。
- 里程碑 B3（版本差异样本 L3）：
  - `Source` 增加 `version` 字段（官方 release 版本），discover 透传到候选；多版本家族每条 source 声明一个版本。
  - 新增 3 条历史版本 source：`adobe-source-han-sans@2.001`（2.001R）、`rsms-inter@4.1`（上游 Foundry 官方仓）、`notofonts-noto-sans-sc@2.004` / `-tc@2.004`（Sans2.004）。
  - 4 个家族均达到双版本（8 versions / 88 usage rules / 6 evidence），每版本绑定独立 evidence 与 11 条用途规则；validate 版本级引用一致性通过。
- 里程碑 B4（自定义 Foundry 样本）：
  - 新增 3 个非标准授权家族：IBM Plex Sans（`LicenseRef-IBM-Plex-License`）、DejaVu Sans（`LicenseRef-DejaVu-Font-License`）、Material Icons（Apache-2.0，非 OFL 模板）。
  - 非 OFL 文本统一走 `unknown` 路径（有证据、`LicenseRef-*` 命名合规、conditional 条件留待人工解析，不调 AI）。
  - 数据集现为 7 families / 11 versions / 4 licenses / 9 evidence / 121 rules，validate 全绿。
- 里程碑 B5（conflicting 样本 L5）：
  - 新增 `gf-noto-sans-sc@revision-review` 来源：同一候选持两份真实抓取的 OFL.txt revision（当前 hotfix2 hash `1c05c68c...` vs 2021-07-29 历史 revision `5e0da210...`）。
  - normalize 行为调整：冲突候选的用途规则进入 `conflicting` 一等状态（`conflict-v1`，不再回退 unknown），validate 的「conflicting ≥2 证据」门禁对样本生效。
  - `changes/conflicts.json` 记录矛盾 hash 对；golden case `case-conflicting` 期望同步更新。
- 里程碑 B6（样本扩充 + v0.1.0）：
  - 从 Trees API 发现队列提升 17 个家族进 sources.json（CJK Serif/JP/KR/Thai/Arabic/Hebrew、通用 sans/serif/display、monospace ×3、中文手写/标题），全部 pin `9710da1eacb3` 并带 officialUrl。
  - 数据集达 24 families / 29 versions / 319 rules / 23 evidence，validate 全绿。
- 里程碑 B7（指标自检）：
  - 新增 `metrics` 命令：D1（官方域 https 来源的 evidence 占比）与 D2（绑定具名版本/commit 的版本所辖规则占比）写入 `manifest.metrics`；数值不变不重写 manifest。
  - 当前 D1 = 100%、D2 = 100%（目标 ≥80%）。
- 里程碑 C（CI/CD 实测）：
  - 远端 `yyxiong/fontledger` 建立，validate/publish/monitor/pipeline 四 workflow 实测全绿；data-v0.1.0 Release 产物校验和一致。
  - DCO 负向测试通过（无签名提交被拦截）；数据审核 PR #2（LXGW WenKai TC）人工合并，家族数 25。
  - 安全加固：Actions 固定完整 SHA（checkout v4.2.2 / setup-node v4.4.0）；discover-cache 树路径不变不重写；bot 提交带 DCO 签名。
  - monitor 实测：上游变更 Issue 创建 + 评论去重生效（google/fonts 3 条 pin 落后待人工复核）。
- 里程碑 D（监控完备）：
  - D1/D3：License hash 监控 + 链接失效检查（单次 GET，重试 1 次），结果写入 `changes/license-hashes.json`；hash 变化 → fetch + normalize + validate → `data-bot/license-watch` PR（needs_review）；失效只标记不删历史。
  - D2：`/releases/latest` 监控，lastSeenTag 持久化（`changes/releases.json`），tag 前进报告一次 → upstream-release Issue。
  - D4（Foundry EULA 页面监控）取消：当前样本无此需求。
  - 本地 + 远端实测：29 commit 变化 / 0 license 变化 / 0 失效 / 0 新 release，无误报。
- Pin 落后复核（Issue #3，2026-12-03）：
  - 对全部 21 个 google/fonts 来源做 `compare/{pinned}...{OFL.txt 最后修改 commit}` 拓扑检查，21/21 `ahead=0`：pin 之后 license 内容零变更。
  - 结论：**无需重 pin**。commit 漂移为信息性报告（上游字体文件更新不影响 license 锚点）；pin 仅在 license 内容变化时前进（保 datasetHash 可复现）。

### 修正（2026-12-04）

- `lxgwwenkaitc` 显示名修正：B6 从发现队列提升时 name 误用了目录 slug；现改为官方显示名 **LXGW WenKai TC**（familyId 相应重算 `fam_76d0411632f5e9fa`，旧记录重建式清理）。修复后 licenya 预览的 GF specimen 下载链接可用。发布 `data-v0.1.1`。

## data-v0.2.0 (2026-12-10)

F1 样本扩充：从 2000 queued 候选提升 17 个家族（16 个 CJK + Ubuntu/UFL 自定义授权），显示名均以官方 specimen 页 / 上游 `METADATA.pb` 核对（防 `lxgwwenkaitc` 类 slug 误用）。`discover → fetch → normalize → validate` 全链路重跑，数据集达 **42 families / 47 versions / 5 licenses / 36 evidence / 517 usage rules**；D1 来源可追溯 100%、D2 版本级绑定 100%；`npm test`（61 项）、`npm run typecheck`、`npm run validate`、`npm run metrics`、`npm run release` 全绿。

- 新增 CJK（16）：LXGW Marker Gothic、LXGW WenKai Mono TC、Long Cang、Liu Jian Mao Cao、Zhi Mang Xing、ZCOOL KuaiLe、ZCOOL XiaoWei、Noto Sans HK、Noto Serif HK、Noto Sans JP、Noto Serif KR、BIZ UDGothic、Shippori Mincho、Zen Maru Gothic、Zen Old Mincho、Sawarabi Gothic；统一 pin `9710da1eacb3`，tags 增加 `cjk`。
- 自定义授权（1）：Ubuntu（`LicenseRef-Ubuntu-Font-License`，`ufl/ubuntu/UFL.txt`，Dalton Maag / Canonical）；非 OFL 文本走 `unknown`，未推断为 allowed。
- 审核清单：`.github/PULL_REQUEST_TEMPLATE.md` 与 `docs/methodology.md` 增加「官方显示名核对」项。
- **L5 冲突回退修复（2026-12-10）**：
  - 根因：`discover` 重建 curated 候选只保留 `status/discoveredAt`，丢弃 `evidenceIds`；且 candidate id 含 pinnedCommit，pin 前进后旧 revision 证据必然脱钩，`changes/conflicts.json` 退化为空。
  - 修复：`discover` 按 `sourceId` 继承历史 `evidenceIds`（tree-scan 共享 sourceId 除外，仍按 candidate 保留）；`SourceRecord/CandidateRecord` 新增可选 `licenseHistory`，`fetch` 对当前 `licenseUrl` 与声明的历史 revision 一并抓取并关联证据。
  - 数据恢复：`gf-noto-sans-sc@revision-review` 声明历史 revision `beff1d8`，与当前 `2894aab` 两份 OFL 共存；该版本及 11 条用途规则回到 `conflicting`，`changes/conflicts.json` 记录 hash 对 `1c05c68c…` vs `5e0da210…`。
  - 回归：新增「跨 re-pin 保留 evidenceIds」与「licenseHistory 触发 conflicting」单测（61/61 通过）。
- 监控快照仍是 2026-12-03 的 29 条来源记录；F1 后共 30 条来源，待下次 `npm run monitor` 刷新。

### 监控灰度复盘（F4，2026-12-07）

- 快照：`pending.json` 29 条（29 commit 漂移 / 0 needsPin），`license-hashes.json` 29 条（0 hash 变化 / 0 链接失效），`releases.json` 29 条（0 新 release / 8 条有 latestTag）。定时任务在新快照前未产生新数据，暂无「跑满一周」样本。
- 误报：commit 漂移 29/29 属信息性（pin-drift 复核 21/21 google/fonts 来源 license 内容零变更），但 `monitor.yml` 每 6h 对同一 Issue 追加评论 → 告警疲劳。建议按 `(sourceId, latest)` 去重、仅在 license hash 变化时开 Issue，或降为每日摘要。
- 漏报：`license-hashes.json` 7/29 来源 `knownHashes` 为空（如 `gf-noto-sans-sc`、`gf-notoserifsc`）；monitor 按 `evidence.sourceId === source.id` 取基线，而 OFL 文本按内容 hash 去重只归属首个抓取来源，共享来源失去基线 → `changed` 恒为 false。建议从候选 `evidenceIds` 聚合已知 hash。
- 阈值调优：hash 变化连续 2 次不同值再开 PR（抗换行/空白扰动）；链接失效区分 404（立即）与 5xx/429（连续 2–3 次 + 指数退避）；release 只作信息性 Issue 并按 tag 去重；Actions 建 PR 失败当前只是 warning，需人工核查（见 T4 报告 F2）。

## data-v0.3.0 (2026-12-11)

Google Fonts OFL 目录扩容：引入 **catalog / deep 双层模型**，数据集从 42 增至 **1,906 families / 1,911 versions / 5 licenses / 1,455 evidence / 21,021 usage rules**；D1 来源可追溯 100%、D2 版本级绑定 100%。`discover → enrich → promote → fetch → normalize → validate` 重跑，`npm test`（71 项）、`npm run typecheck`、`npm run metrics`、`npm run release` 全绿。

- 新命令 `enrich`：抓取 `https://fonts.google.com/metadata/fonts`，按「小写 + 去非字母数字」的目录 slug 建立索引，写入 `imports/gf-metadata.json`（1,903 个匹配家族 / 104 个未匹配键；0 碰撞）。记录官方显示名、specimen URL（Noto 使用 `/noto/specimen/`）、`defaultSort` 排序位与 category/latin/cjk tags；接口失败时复用缓存。
- 新命令 `promote`（`--all` | `--batch N`）：仅提升 `queued + OFL-1.1 + ofl/<dir>/OFL.txt + 元数据匹配` 的候选，写 `imports/promotion-report.json`。本次提升 **1,864** 个 catalog 候选；18 个已由 deep curated 覆盖（Roboto、Open Sans、Noto 等）不重复导入；101 个旧版/未上架目录保持 queued。
- `fetch` 加固：并发 8 的请求池、429/5xx 指数退避 3 次、按 `sourceUrl` 幂等跳过（`--force` 强制重抓）；catalog 候选抓取全失败自动退回 queued。本次 1,890 URL / 0 失败 / 1,419 条新 evidence（同文 OFL 按内容 hash 去重，1,455 条覆盖全部版本）。
- 存储分层：deep 仍逐文件写 `datasets/{families,versions,usage-rules}/`；catalog 合并为 `datasets/catalog/{families,versions,usage-rules}.json`（按 id 排序），evidence 仍 append-only 逐条。release 合并两层输出，`dist/dataset.json` 协议不变。
- normalize：catalog 使用元数据显示名、官方 URL、popularity 与 aliases（目录 slug 可搜索）；deep 保留既有名称/URL。新增 `FontFamily.tier`；`Candidate` 增加 `tier`/`officialUrl`。
- validate 新门禁：bundle + 文件统一 schema/ID/可复现检查；`normalizedName` 全库唯一；catalog 必须有 `officialUrl`、`popularity` 与至少 1 个 version；每个 version 至少 1 条 evidence。
- 当前规模：deep 42 families / catalog 1,864 families；101 个未匹配旧目录 + 18 个 deep 覆盖项保持 queued，待后续人工处理。
