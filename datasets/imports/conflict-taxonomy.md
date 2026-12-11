# 字体授权冲突分类法（Conflict Taxonomy）

本文件定义 FontLedger 中 `conflicting` 状态的分类口径。冲突是**保留的事实**：当同一字体家族/版本存在两份或更多内容不同的官方授权文本时，系统记录全部来源与 hash，将版本与全部 11 维用途规则标为 `conflicting`，并把 `reviewedAt` 保持为 `null`，等待人工复核。冲突标签**不是法律结论**，不表示授权无效、不可用或存在侵权；它只表示「自动流水线无法安全地二选一」。

## 判定机制

1. 来源在 `datasets/sources.json` 中声明：
   - `licenseUrl`：当前 pin 对应的授权文本；
   - `licenseHistory`：同源历史 revision 或另一官方来源的授权文本；
   - `conflict`：`{ "type": ..., "note": ... }`，说明差异点与适用版本。
2. `fetch` 抓取全部 URL，按内容 SHA256 去重后生成 evidence。
3. `normalize` 汇总该候选关联的全部 evidence：
   - 不同 `contentHash` ≥ 2 → 版本 `verificationStatus = conflicting`，11 维规则全部 `conflicting`，`ruleVersion = conflict-v1`；
   - 只有 1 个 hash → 按正常授权模板处理。
4. `validate` 强制：`conflicting` 规则至少 2 条 evidence 且至少 2 个不同 `contentHash`；冲突版本必须携带 `conflict` 元数据；冲突规则必须有说明性 `conditions`。

## 类型

### `source_mismatch` — 发布包与上游仓库不一致

同一授权的字面文本在两个官方发布渠道（如 Google Fonts 目录 vs 上游 foundry 仓库）内容不同，常见于版权行、保留字体名（RFN）、许可 URL 或排版差异。

- 不推断哪个版本「更权威」；两者都是官方来源，差异留待复核。
- 示例：
  - **Inter**：`google/fonts` OFL 与 `rsms/inter` LICENSE 的版权行与许可说明不同。
  - **Noto Sans TC**：`google/fonts` OFL 含 Adobe 版权与 RFN `Source`；`notofonts/noto-cjk` LICENSE 为通用 OFL，文本不同。

### `license_revision` — 同一种授权的文本修订

同一 SPDX 授权（如 OFL-1.1）在不同 revision 间发生非实质性修订：版权年份、著作权人、项目名、许可 URL 等变化，但授权种类未变。

- 典型触发：上游 pin 前进后，官方文本的作者/年份行变化；`licenseHistory` 保留旧 revision。
- 示例：
  - **Roboto**、**Montserrat**、**Playfair Display**、**Fira Code**、**Noto Sans Thai**、**Noto Sans KR**、**Inter** 的旧 revision 与当前 OFL 文本存在版权行/RFN 差异。
  - **Noto Sans SC**：`google/fonts` 两个 revision 的 OFL 文本 hash 不同。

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

每条冲突必须满足：

- `Version.conflict = { type, note }`，`type` 取上述枚举，`note` 写明差异点与适用版本/commit；
- 规则 `conditions` 包含冲突类型、说明、适用版本、pin commit，以及每条 evidence 的 URL、短 hash 与 revision；
- `reviewedAt = null`；
- `datasets/changes/conflicts.json` 记录 `sourceId / familyId / versionId / familyName / type / note / evidenceIds / hashes`，作为监控与复核入口。

## 免责声明

冲突状态是数据事实的保留，不是法律意见，也不构成对可用性、侵权风险或授权有效性的判断。任何商业使用前，请直接向权利人或法律顾问确认。FontLedger 不提供法律结论。
