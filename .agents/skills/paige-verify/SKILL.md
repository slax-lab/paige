---
name: paige-verify
description: Verifies Paige changes with fresh evidence, and drives bug fixes from a failing test. Use when fixing a bug, before reporting work complete, before opening a PR, or when reviewing a change.
---

# 验收变更

## 修复缺陷

1. 用公版书或合成内容写一个会失败的测试。
2. 确认测试因为这个缺陷而失败。
3. 找到根因，做最小修复，不放宽测试。

## 验收

1. 对照变更说明，逐条检查验收标准。
2. 运行仓库检查和改动涉及的应用测试：

       node scripts/check.mjs
       node --test scripts/check.test.mjs

3. 涉及发送、删除、同步或切换账号时，检查成功、取消、失败和重复操作。
4. 界面改动附上截图。截图只含公版书或合成内容。
5. 检查完整 diff，确认没有[不能公开的内容](../../../AGENTS.md#仓库是公开的)。

## 报告

    版本：<分支、base、HEAD>
    验收：<逐条结论与证据>
    检查：<命令、退出码、通过／失败／跳过的数量>
    平台：<已覆盖／未覆盖>
    评审：<评审的 SHA 与结论，或“未执行”>
    未完成：<阻塞项或后续项>

没有运行的检查写“未运行”。不要把计划或部分通过写成完成。
