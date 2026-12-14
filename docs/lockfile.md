# Font License Lockfile + Drift Bot（EXT-01）

把项目实际使用的字体固定到一份可提交的 `font-license.lock.json`：锁定 FontLedger dataset release、家族/版本、字体文件 SHA256、使用维度、规则与证据；CI 用同一份锁文件与当前数据集做升级/漂移 diff，输出 JSON / SARIF 和明确退出码。

> 边界：本工具**不替代完整 SCA**（不扫描依赖漏洞、不分析 JS 动态加载、不做代码许可证审计），**不自动修复许可证**，也不输出法律结论。它只把 FontLedger 已记录的事实绑定到项目并报告变化。`unknown` / `conflicting` 默认阻断；锁文件必须显式固定 `data-vX.Y.Z` release，禁止静默跟随 `latest`。

## Schema

- JSON Schema：[`../schema/font-license.lock.schema.json`](../schema/font-license.lock.schema.json)（由 `npm run lockfile:schema` 从运行时 zod schema 生成，测试校验一致）。
- 顶层字段：
  - `schemaVersion`：固定 `"1.0"`。
  - `dataset`：`release`（`data-vX.Y.Z`）、`sha256`（dataset.json 内容哈希）、`schemaVersion`、`pipelineVersion`、`generatedAt`（均来自该 release，不使用本机时钟）。
  - `policy`：锁定时选择的使用维度 `dimensions` 与阻断状态 `blockingStatuses`（默认 `unknown` / `conflicting` / `restricted`）。
  - `uses[]`：每个解析后的字体使用项，包含：
    - `family` / `version`：数据集中的稳定 ID、名称、版本号、commit、验证状态；未解析时为 `null`。
    - `resolution`：`file_sha256`（文件哈希命中）或 `family_name`（家族名 + 唯一版本/元数据版本）；否则为 `unmatched` / `ambiguous_version`。
    - `sources[]`：`package.json`、`css-font-face`、`local-file` 来源与相对路径/定位符。
    - `files[]`：数据集文件与项目本地文件 SHA256、格式、文件名/路径、与数据集文件的匹配关系。
    - `dimensions[]`：选定使用维度的 `status`、`ruleId`、`ruleVersion`、`conditions`、`license`、`evidenceIds` 与证据详情（`sourceUrl`、`contentHash`、`retrievedAt`、`verifiedAt`、`verificationStatus` 等）。
    - `status` / `blocking` / `blockingReasons`：按维度最严格状态汇总。
  - `summary`：uses / resolved / unresolved / blocking 与各状态计数。

锁文件可复现：同 release + 同输入产生字节级一致输出（数组排序、键稳定、无当前时间戳）。生成器会在写入前用 zod 校验自身输出。

## 扫描与解析

复用并扩展 DIF-08 的批量扫描思路：

1. **`package.json`**：读取 `dependencies` / `devDependencies` / `peerDependencies` / `optionalDependencies` 中的 `@fontsource/*` 与 `@fontsource-variable/*`，把包名转成家族名并按规范化名称精确匹配数据集；不做模糊/许可证字符串推断。
2. **CSS `@font-face`**：递归扫描项目 `.css`（跳过 `node_modules`、`.git`、`dist`、`build`、构建缓存等），解析 `font-family`、`src: url(...)`、`font-weight`、`font-style`。本地 URL 关联项目字体文件并计算 SHA256；远端 URL 保留在 `sources[].urls`。
3. **本地目录**：递归扫描 `.ttf` / `.otf` / `.woff` / `.woff2` / `.ttc` 并计算 SHA256。优先用文件哈希精确匹配数据集 `FontFile`；否则用 fontkit 读取家族名/版本，精确匹配数据集家族并解析版本。

解析规则：

- 文件哈希匹配优先于 CSS 别名/家族名。
- 家族有多个版本且无文件哈希或字体元数据版本可唯一定位时，返回 `ambiguous_version` 并阻断，不猜测“最新版本”。
- 数据集找不到的包/CSS 家族/本地字体，或找不到使用规则（`rule_missing`）的维度，均记为 `unknown` 并阻断。
- 每个解析后的使用项写出该版本全部数据集文件哈希（若有），并附加项目本地文件哈希。

## CLI

```sh
# 生成锁文件（必须显式指定 release）
npm run lockfile -- generate \
  --project ../my-app \
  --dataset dist/dataset.json \
  --release data-v0.5.0 \
  --out ../my-app/font-license.lock.json \
  --dimensions commercial_website,mobile_app

# 对比锁文件与当前数据集，输出 JSON / SARIF
npm run lockfile -- drift \
  --lock ../my-app/font-license.lock.json \
  --dataset dist/dataset.json \
  --release data-v0.5.1 \
  --json artifacts/font-license-drift.json \
  --sarif artifacts/font-license-drift.sarif
```

可选参数：

- `--block-on`（仅 generate）：默认 `unknown,conflicting,restricted`。
- `--fail-on error|warning`（仅 drift）：默认 `error`；设为 `warning` 时任何 warning 也会使退出码为 1。
- `--release` 必须是 `data-v<major>.<minor>.<patch>`；`latest` 或缺失直接报错。

### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 生成成功且无阻断项，或 drift 无阻断发现（`--fail-on` 阈值内） |
| `1` | 锁文件中存在阻断项（generate），或 drift 存在达到阈值的发现（drift） |
| `2` | 参数/输入错误（缺失/非法 release、dataset/lockfile 缺失或 schema 校验失败等） |

generate 遇到阻断项时仍会写出锁文件便于审阅，但退出码为 1，CI 应失败。

## Drift 报告

输出结构稳定可复现（无运行时间戳）：

- JSON：`schemaVersion`、`tool`、`dataset.locked/current`、`failOn`、`summary`（`usesChecked`、`errors`、`warnings`、`blocking`、`exitCode`）、`findings[]`（`code`、`severity`、`message`、`useId`/`useKey`/`family`/`dimension`、`locked`、`current`）。
- SARIF 2.1.0：`runs[0].tool.driver` 带全部 `ruleId` 描述；每个 finding 映射为 `error` / `warning` 结果，位置指向锁文件，`properties` 保留 use/维度与前后值。

主要 finding 及默认严重级别：

| code | 默认级别 | 触发 |
| --- | --- | --- |
| `status_changed` | 升级为 warning；收紧/不确定或当前阻断为 error | 使用维度规则状态变化 |
| `blocking_status` | error | 当前维度状态在 `policy.blockingStatuses` 中（默认含 `unknown` / `conflicting` / `restricted`） |
| `rule_missing` | error | 当前数据集缺少该维度规则 |
| `license_changed` | error | 规则绑定的许可证变化 |
| `evidence_changed` | error | 规则证据 ID / contentHash / sourceUrl / 验证状态变化 |
| `file_hash_changed` / `file_missing` | error | 锁定文件哈希变化或从版本缺失 |
| `family_missing` / `version_missing` / `version_changed` | error | 家族/版本或版本元数据漂移 |
| `unresolved_usage` | error | 锁文件中未解析的输入保持阻断 |
| `verification_status_changed` | 变为 conflicting/deprecated 时 error，否则 warning | 版本验证状态变化 |
| `conditions_changed` / `rule_changed` | warning | 规则条件或规则元数据变化 |
| `file_changed` / `file_added` | warning | 文件名变化或版本新增文件 |
| `dataset_release_changed` / `dataset_hash_changed` | warning（同 release 但哈希变化为 error） | 数据集 release / 内容变化 |
| `dataset_schema_changed` | warning | schema/pipeline 版本变化 |
| `family_changed` | warning | 家族名称/规范化名称变化 |

语义相关的状态、规则、许可证、证据、文件哈希变化默认阻断；仅数据集 release/hash 变化或条款/元数据措辞变化等为 warning，可用 `--fail-on warning` 提升为阻断。

## GitHub Action

仓库内 composite action：`.github/actions/font-license-lock/action.yml`。Action 会安装自身 CLI、按显式 `release` 从 `dataset-repo` 下载 `dataset.json` + `SHA256SUMS` 并做校验（也可用 `dataset` 传本地路径），然后执行 generate 或 drift。

```yaml
name: Font License Lockfile

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '0 6 * * 1'

permissions:
  contents: read
  security-events: write

jobs:
  font-license:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: yyxiong/fontledger/.github/actions/font-license-lock@main
        with:
          mode: drift
          release: ${{ vars.FONTLEDGER_DATASET_RELEASE }} # 显式 data-vX.Y.Z，不使用 latest
          lockfile: font-license.lock.json
          json-report: artifacts/font-license-drift.json
          sarif: artifacts/font-license-drift.sarif
          fail-on: error

      - if: always() && hashFiles('artifacts/font-license-drift.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: artifacts/font-license-drift.sarif
```

首次接入或升级 dataset release 时，在本地/分支运行 generate 并审阅、提交锁文件；CI 只做 drift 检查，不自动修改锁文件或许可证。多使用维度按项目实际场景通过 `dimensions` 声明；`standalone_resale` 等维度若未声明不会被检查，声明后会按规则阻断。

## 验证状态

- 已完成（本地）：schema、扫描生成、drift JSON/SARIF、退出码、GitHub Action、接入文档与单测（fixtures 覆盖 package.json / CSS / 本地字体、文件哈希、版本歧义、unknown/conflicting、漂移、可复现与 schema 同步）。
- 待完成（外部 gate，未声明通过）：10 个真实仓库回放（≥8 正确解析）、3 个试点连续 2 周无阻断性误报、≥20 项目接入或 ≥50 次周度 CI 运行、0 次不允许使用被误判为 allowed。
