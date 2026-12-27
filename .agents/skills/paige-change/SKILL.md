---
name: paige-change
description: Designs a small Paige change with explicit scope, data boundaries and acceptance checks. Use when adding or changing product behavior, interfaces, stored data or development guidance.
---

# 设计变更

1. 用 `rg` 查找现有代码和规格。没有代码时，写“尚未实现”。
2. 把需求标为已确认、建议或未决。未决的产品问题交给 Luca 决定。
3. 写变更说明，位置和格式见[开发与交付](../../../docs/development.md#变更说明)。

变更说明要回答：

- 目标与非目标：本次让谁完成什么，哪些事留到以后。
- 不变行为：哪些现有行为不能受影响。
- 接口与数据：输入、输出、保存位置、所属设备、是否同步和删除方式。
- 数据去向：读取什么、发给谁、何时确认、取消后停止什么。
- 平台：手机、桌面和墨水屏各要验证什么。不涉及的平台写“不涉及”。
- 验收：每条写明输入、操作、预期结果和对应的测试。

已有实施授权时，直接完成授权范围内的工作。只修改目标需要的文件。
