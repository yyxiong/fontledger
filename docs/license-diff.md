# 条款级 License Diff（EXT-02）

对同一许可证的两个版本/两次抓取做段落与句子级差异，输出事实性变化类型、受影响使用维度、人工复核队列与 RSS；结果可回流到 DIF-12 社区修正队列与 DIF-02 冲突记录。

> 边界：默认只展示“条款文本变化 + 涉及维度”，**不自动生成可以做/不可以做等法律结论**，也不替代法律意见。对外解释性文案保持 `externalExplanatoryCopy: null`，需先通过法律审查（法律 gate 当前未声明通过）。所有判定只描述文本差异与文本涉及的使用维度，人工复核后也不自动改写 `UsageRule`。

## 处理流程

1. **输入**：本地文件、`https://` URL、`evidence:<id>`（读取 evidence 的 `sourceUrl` 并重新抓取）或 `source`（`sources.json` 的 `licenseHistory[0]` → 当前 `licenseUrl`）。
2. **规范化**：去 BOM、统一换行/空白/尾随空格、压缩空行。仅引号/破折号/换行/空白差异标记为 `formattingOnly`，不产生条款级变化。
3. **段落 / 句子对齐**：按空行与条款编号切分段落；段落和句子先用规范化文本做 LCS 精确匹配，再在未匹配区间内按顺序与词集相似度配对（`unchanged` / `added` / `removed` / `modified`）。未变化句子不重复输出全文；变更句保留前后文本供复核。
4. **变化分类**：`license_replaced` / `restriction_added|removed` / `obligation_added|removed` / `scope_expanded|reduced` / `copyright_notice_changed` / `attribution_changed` / `redistribution_changed` / `modification_changed` / `commercial_use_changed` / `embedding_changed` / `termination_changed` / `warranty_liability_changed` / `patent_trademark_changed` / `definitions_changed` / `other_text_change`。
5. **11 维映射**：按文本信号映射 `commercial_website`、`logo_branding`、`mobile_app`、`desktop_software`、`print`、`merchandise`、`video`、`template`、`modification`、`redistribution`、`standalone_resale`。未点名具体载体但涉及全局条款（如责任限制、协议替换）时保守列出全部维度供人工复核；署名/版权通知变化默认关联 `template` / `modification` / `redistribution` / `standalone_resale`。
6. **报告与输出**：确定性 JSON 报告、RSS 2.0 feed、本地复核记录与队列；不含运行时间戳（RSS `pubDate` 只取显式 `--published-at` 或输入 `retrievedAt`）。

## 报告结构

`LicenseDiffReport`（`schemaVersion: "1.0"`, `tool: "fontledger-license-diff"`）：

- `id`：`diff_<16hex>`，由前后 `contentHash` 与 sourceId 决定。
- `source` / `before` / `after`：来源与前后输入元数据（`label`、`url`、`evidenceId`、`version`、`retrievedAt`、`contentHash`、`normalizedHash`、`byteLength`）。
- `identical` / `formattingOnly` / `changeTypes` / `affectedDimensions` / `summary`：总体事实与统计（段落/句子计数、`changedClauses`、`textSimilarity`、`unchangedRatio`、`substantiveChanges`）。
- `paragraphs[]` / `changes[]`：段落/句子与变更句明细（`changeTypes`、`affectedDimensions`、`signals`）。
- `conflictRefs[]`：哈希与 `changes/conflicts.json` 匹配到的冲突记录引用（`sourceId`、`versionId`、`familyId`、`familyName`、`type`、`note`）。
- `review`：`required`、`reasons`、`queueItemId`（`ldq_<16hex>`）。
- `display`：`mode: "text_change_and_dimensions_only"`，只含变更条款文本、变化类型与涉及维度。
- `wordingGate`：`{ status: "pending_legal_review", externalExplanatoryCopy: null, mode: "text_change_and_dimensions_only" }`。

复核队列位于 `datasets/license-diffs/review-queue.json`，逐条包含前后哈希、变化类型/维度、`reviewReasons`、`conflictRef`、`correctionDraft`、`wordingGate` 等；报告记录存于 `datasets/license-diffs/records/<diffId>.json`。`validate` 会校验队列/记录 schema、确定性、ID/哈希引用与冲突记录的 `licenseDiff` 引用。

## 人工复核与回流

- **DIF-02 冲突记录**：`--queue` 写入队列后，按 `sourceId` + 前后哈希匹配 `changes/conflicts.json` 并写入 `licenseDiff` 摘要（`queueItemId`、`diffId`、`changeTypes`、`affectedDimensions`、`changedClauses`、`textSimilarity`、`formattingOnly`、`wordingGate`）。`normalize` 重建冲突后自动从队列回填；`dismissed` 条目不再关联。
- **DIF-12 修正队列**：`--issue-dir` 生成 GitHub issue 正文草稿（`###` 标题与 `.github/ISSUE_TEMPLATE/license-correction.yml` 一致），`correctionType` 为 `license_text`（人工复核），不会被 `correction` 工作流自动应用。`conflictType`/`conflictNote` 来自匹配到的冲突记录。
- 队列条目被人工改为 `in_review` / `resolved` / `dismissed` 后，重复 `--queue` 不会覆盖其状态。

## CLI

```sh
# 对比两个本地文件 / URL / evidence
npm run license-diff -- diff \
  --before ./old-OFL.txt --after ./new-OFL.txt \
  --json artifacts/license-diff.json --rss artifacts/license-diff.xml

# 对比某个 source 的历史 revision 与当前 licenseUrl
npm run license-diff -- source --source gf-inter \
  --json artifacts/inter-diff.json --rss artifacts/inter-diff.xml \
  --queue --issue-dir artifacts/correction-issues

# 本地回测
npm run license-diff -- backtest \
  --cases evaluation/license-diff/cases.json \
  --json artifacts/license-diff-backtest.json
```

`diff` 常用参数：

- `--source <sourceId>`：解析来源/家族信息并限定冲突匹配到该 source。
- `--json <file>`：写出报告 JSON；`--rss <file>`：写出 RSS 2.0。
- `--queue`：实质性变化时持久化记录、upsert 复核队列并回填冲突记录。
- `--save`：仅持久化记录（不写队列）；`--issue-dir <dir>`：生成 DIF-12 issue 草稿。
- `--detected-at <iso>` / `--published-at <iso>` / `--feed-url <url>`：可选确定性时间/feed 链接。

退出码：`0` 成功；`1` 回测失败或存在法律结论泄漏（backtest）；`2` 参数/输入错误（缺失前后输入、非法 evidence/source、文件不可读、schema 校验失败等）。

## 回测与验证状态

- 回测 harness 读取 `evaluation/license-diff/cases.json`，校验格式差异判定、变化类型、11 维映射、误报与法律结论泄漏，输出 `dimensionPassRate`、`falsePositiveRate`、`legalConclusionViolations`、按 `kind` 汇总与逐例结果。
- 本地回归 fixture：12 个案例（3 个 control + 9 个变化样例）本地全部通过，维度映射 12/12、误报 0、法律结论泄漏 0。这些是**回归 fixture，不是 gate 要求的真实授权变更历史**。
- 未完成 / 未声明通过的外部 gate：20 个真实许可证变更历史回放（当前数据集有 14 个带 `licenseHistory` 的 source（其中 10 个为实质性冲突记录，4 个为保留证据的非实质性署名/FAQ 修订），尚不足以覆盖 20 个真实历史，也尚未完成人工复核 ≥90% 通过率）；误报 <10% 的真实历史统计；法律审查 gate；R1 订阅侧 ≥50 订阅者与 7 日回访 ≥30%。
