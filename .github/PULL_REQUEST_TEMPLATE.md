## 变更内容

<!-- 简述本次改动：新增来源 / 清洗逻辑 / 规则模板 / 数据记录 -->

## 数据与权利声明

- [ ] 每条新增记录有官方 `sourceUrl`、获取日期、`verificationStatus`
- [ ] 官方显示名已核对：以官方 specimen 页或仓库 `METADATA.pb` 为准，不得直接采用 `ofl/<slug>` 目录名（曾误写 `lxgwwenkaitc`，应为 `LXGW WenKai TC`）
- [ ] 第三方 License 原文未以 CC0 重新许可；`rights` 字段已正确填写
- [ ] 未提交字体二进制文件
- [ ] `conditional` 规则带条件；`unknown` / `conflicting` 未被默认推断为 allowed
- [ ] 已运行 `npm run validate` 并通过

## DCO

所有 commit 使用 `git commit -s`（DCO 1.1），Signed-off-by 与提交者身份一致。
