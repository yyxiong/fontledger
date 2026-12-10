# 数据方法论

> 数据仓：https://github.com/yyxiong/fontledger

## 原则

- **Evidence-first**：每条用途结论必须有官方 URL、hash、获取时间与核验状态。
- **Unknown is valid**：证据不足返回 `unknown`，不默认推断为允许。
- **Version-aware**：授权绑定到具体版本 / 文件；家族级标签不能代替版本级证据。
- **Rule-first**：标准 License 用确定性规则；AI 只作为非标准文本的候选解析。
- **Append-only evidence**：新证据写新文件，不覆盖旧证据；冲突保留并标记 `conflicting`。
- **Official display name**：家族 `name` 以官方 specimen 页或上游仓库 `METADATA.pb` 为准，不得直接取目录 slug（曾把 `lxgwwenkaitc` 误作显示名，正确为 `LXGW WenKai TC`）。
- **No legal overclaim**：输出是信息辅助，不是法律意见。

## 流水线

`npm run pipeline` = `discover → fetch → normalize → validate`。

1. **discover**：从 `datasets/sources.json` 生成候选，固定上游 commit。
2. **fetch**：https 条件请求抓取官方授权文件，计算 SHA256；默认只存 URL/hash/元数据，不存全文（`textStorage: external_only`）。
3. **normalize**：映射到 schema，生成 Family / Version / File / License / Evidence / UsageRule；11 个用途维度；`conditional` 必须带条件。
4. **validate**：Zod schema、ID 唯一、引用完整、规则合法、无字体二进制、输出确定性。

`npm run monitor` 检查上游 commit 变化并写入 `datasets/changes/pending.json`，由 GitHub Actions 开 Issue。
`npm run release` 生成 `dist/dataset.json` 与 `dist/SHA256SUMS`。

## 已知边界

- cmap 覆盖不证明 shaping 正确，也不证明地区字形符合目标地区。
- 字体文件内嵌版权字段不等于完整法律授权；`fsType` 只是技术提示。
- 第三方 License 原文与字体文件不在本仓库重新许可或分发。
