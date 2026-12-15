# 字体授权冲突分类法（Conflict Taxonomy）

本文件定义 FontLedger 中 `conflicting` 状态的分类与判定口径。冲突是**保留的事实**：当同一字体家族/版本存在两份或更多内容不同的官方授权文本，且差异属于实质性条款变化或无法安全判断为编辑性修订时，系统记录全部来源与 hash，将版本与全部 11 维用途规则标为 `conflicting`，并把 `reviewedAt` 保持为 `null`，等待人工复核。冲突标签**不是法律结论**，不表示授权无效、不可用或存在侵权；它只表示「自动流水线无法安全地二选一」。

## 核心判定规则

**多个不同 `contentHash` 不等于自动冲突。** 是否升级为 `conflicting` 取决于 curated `conflict` 元数据中的 `materiality`：

| 条件 | 版本 / 规则结果 | 证据与记录 |
| --- | --- | --- |
| 只有 1 个 `contentHash` | 正常按授权模板处理 | 关联全部证据 |
| ≥2 个 hash，`conflict.materiality = substantive`（默认） | `verificationStatus = conflicting`，11 维规则 `conflicting` / `conflict-v1` | 全部 evidence 保留；写入 `changes/conflicts.json`；`reviewedAt = null` |
| ≥2 个 hash，且 `conflict.type = license_revision`、`materiality = non_substantive` | 版本 `needs_review`，不写 `conflict`；规则按正常授权模板生成 | 全部 evidence（含历史 revision）保留；**不写入** `changes/conflicts.json`；快照与版本/证据 diff 继续展示 |
| ≥2 个 hash，但缺少 `conflict` 元数据 | 保守标为 `conflicting`（占位 note） | `validate` 报错要求人工补充 curated 元数据 |

### 实质性（`substantive`）判定

满足任一条件即属于实质性变化，必须标为 `conflicting`：

- 授权种类或版本改变（如 Apache-2.0 → OFL-1.1、CC BY-SA → Apache-2.0）；
- Reserved Font Name（RFN）被新增、删除、改名，或其他与修改版本命名相关的限制变化；
- 使用许可、限制、义务、再分发、修改、嵌入、终止、担保责任、专利/商标等规范性条款文本发生变化；
- 附加条款、多许可聚合、文件级例外，或不同官方渠道的文本存在文字差异（`source_mismatch` 等）；
- 无法确认差异仅为署名/编辑性修订时，默认按实质性处理并等待人工复核。

### 非实质性（`non_substantive`）修订

仅 `license_revision` 可以声明 `non_substantive`，且必须同时满足：

- 授权种类与 SPDX 标识不变（例如仍为 OFL-1.1）；
- 差异仅限版权年份/著作权人/项目署名、许可 FAQ URL、换行/空白/排版等非规范性内容；
- 已对照 canonical 文本确认 RFN 与许可正文条款未发生变化；
- 来源在 `datasets/sources.json` 中声明了 `licenseHistory`，用于保留旧 revision 证据。

`validate` 门禁强制：

- `non_substantive` 只能用于 `license_revision`，其他类型直接 schema 报错；
- 声明 `non_substantive` 的 source 必须有非空 `licenseHistory`；
- `conflicting` 版本必须带 curated `conflict` 且 `materiality = substantive`；
- `conflicting` 规则至少 2 条 evidence、至少 2 个不同 `contentHash`、非空说明性 `conditions`、`reviewedAt = null`；
- 非 `conflicting` 版本不得携带 `conflict` 元数据。

社区修正流程在没有 curated 依据时一律按 `substantive` 处理；只有维护者核对文本后显式写入 `non_substantive` 才会降级为非冲突 revision。

## 类型

### `source_mismatch` — 发布包与上游仓库不一致

同一授权的字面文本在两个官方发布渠道（如 Google Fonts 目录 vs 上游 foundry 仓库）内容不同，可能涉及版权行、保留字体名（RFN）、许可 URL 或说明文字。不同渠道无法用「非实质性修订」自动消解，默认按实质性冲突保留。

- 不推断哪个版本「更权威」；两者都是官方来源，差异留待复核。
- 示例：
  - **Inter（Google Fonts 版本）**：`google/fonts` OFL 与 `rsms/inter` LICENSE 的版权行与许可说明不同。
  - **Noto Sans TC**：`google/fonts` OFL 含 Adobe 版权与 RFN `Source`；`notofonts/noto-cjk` LICENSE 为通用 OFL，文本不同。
  - **Noto Sans KR**：同上，Google Fonts 与 notofonts 文本不同。

### `license_revision` — 同一种授权的文本修订

同一 SPDX 授权（如 OFL-1.1）在不同 revision 间发生文本变化。必须先对照 canonical 文本区分实质性条款变化与仅署名/编辑性修订，再设置 `materiality`。

**实质性示例（保持 `conflicting`）**：

- **Montserrat**：版权行变化且删除了 `with Reserved Font Names 'Montserrat'` 声明（RFN 变化）。
- **Playfair Display**：版权行变化，且 RFN 从 `'Playfair'` 改为 `"Playfair Display"`。
- **Noto Sans SC**：旧 revision 为 Google 版权且无 RFN；当前 revision 为 Adobe/Google 版权并新增 RFN `'Source'`。

**非实质性示例（`non_substantive`，不标冲突）**：

- **Roboto**：仅版权署名（`google/roboto` → `googlefonts/roboto-classic`）与 FAQ URL 变化；OFL-1.1 正文未变。
- **Inter（rsms/inter 4.1）**：仅版权署名行变化；OFL 条款正文一致（该家族的 Google Fonts 来源另因 `source_mismatch` 保持冲突）。
- **Noto Sans Thai**：仅版权署名与 FAQ URL 变化；无 RFN 差异，许可正文换行/排版变化。
- **Fira Code**：仅版权署名与 FAQ URL（及排版空白）变化；OFL 条款正文一致。

非实质性修订仍保留全部证据与快照，用于页面上的版本/证据 diff 展示；不会出现在冲突横幅与 `changes/conflicts.json` 中。

### `license_change` — 授权种类发生变化

不同 revision 或不同渠道的文本对应不同的 SPDX 授权（例如 Apache-2.0 → OFL-1.1，或 CC BY-SA 4.0 → Apache-2.0）。这是最高风险的冲突类型：用途规则可能整体改变。

- 必须保留旧文本 evidence，不得用新文本覆盖历史。
- 示例：
  - **Source Han Sans**：旧 `LICENSE.txt` 为 Apache-2.0，当前 pin 为 OFL-1.1（含 RFN `Source`）。
  - **Material Icons**：旧 `LICENSE` 为 CC BY-SA 4.0，当前 pin 为 Apache-2.0。

### `additional_terms` — 附加条款或多许可聚合

主授权文本之外还有独立适用的条款文档（商标政策、字体例外、随附组件的其他许可），两份文本内容不同但不能简单视为同一授权的 revision。

- 规则保持 `conflicting`：附加条款是否收紧某些用途，需要人工判断。
- 示例：
  - **Ubuntu**：UFL-1.0 之外，Canonical 的商标政策构成独立附加条款。
  - **DejaVu Sans**：当前 LICENSE 聚合了 Bitstream Vera 之外的 TeX Gyre 组件声明，与早期版本文本不同。

### `file_level` — 文件级例外（预留）

同一版本内个别字重/子集文件的授权文本与主授权不同。当前数据模型支持 `FontFile` 级证据，但本期未纳入真实语料；出现时按文件粒度记录，不把整版本推断为统一状态。

## 记录要求

每条 `substantive` 冲突必须满足：

- `Version.conflict = { type, materiality: "substantive", note }`，`type` 取上述枚举，`note` 写明差异点与适用版本/commit；
- 规则 `conditions` 包含冲突类型、说明、适用版本、pin commit，以及每条 evidence 的 URL、短 hash 与 revision；
- `reviewedAt = null`；
- `datasets/changes/conflicts.json` 记录 `sourceId / familyId / versionId / familyName / type / note / evidenceIds / hashes`，作为监控与复核入口。

每条 `non_substantive` 修订必须满足：

- source 的 `conflict = { type: "license_revision", materiality: "non_substantive", note }` 且声明 `licenseHistory`；
- 版本 `verificationStatus = needs_review`、不带 `conflict`，`evidenceIds` 同时保留当前与历史 revision；
- 不写入 `changes/conflicts.json`，规则不套用冲突状态，沿用正常授权模板；
- note 写明仅署名/FAQ/排版变化且许可正文未变，便于未来审计复判。

## 免责声明

冲突状态与修订分类是数据事实的保留，不是法律意见，也不构成对可用性、侵权风险或授权有效性的判断。任何商业使用前，请直接向权利人或法律顾问确认。FontLedger 不提供法律结论。
