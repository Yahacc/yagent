# 议题跟踪器：本地 Markdown

本仓库使用本地 Markdown 维护普通实现 issue 和 Wayfinder 决策地图。普通实现 issue 记录本轮计划的任务、验收条件、执行证据和交付结果。

拆分、执行与验收的口径以[流程指南](../PROCESS-GUIDE.md)为准；本文只约定文件位置、模板和状态。

稳定 Spec 按[流程指南的交付后约定](../PROCESS-GUIDE.md#7-沉淀稳定-spec)生成或更新。

## 文件约定

- 每项功能使用一个目录：`.scratch/<feature-slug>/`。
- 普通实现 issue 位于 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 开始按依赖顺序编号，每个 issue 使用独立文件。
- 新 issue 使用下面的模板。旧已完成 issue 无需补写；旧未完成 issue 进入下一批时按本模板校正字段，合并同类内容、补齐缺失项，不重写已有效的正文；超出单个 issue 边界的重新拆分。

## 约束

写 issue 和拆批时就地按本节执行；数值与流程指南的[计划拆分](../PROCESS-GUIDE.md#4-计划拆分)一致，任一处变更时两处同步。

**拆分与开工**

- 每项交付一个可观察、可独立验收的结果。必须一起生效的规则和数据变更归入同一 issue。
- 默认最多涉及 **5 个实际模块**；单个实现步骤的实现与自验预计合计不超过 **4 小时**，评审与等待另计。
- 超出模块数或工时限制时先尝试拆分；因业务原子性或独立验收必须合在一起时，在 `范围与前置` 中记录理由。
- 本轮范围和验收条件经人确认、开工所需决定已明确且直接前置已验收后，issue 才可开工。

**写法**

- 单票正文（不含失效历史）默认不超过 1200 字；超出时先拆票，不靠压缩判据凑数。
- 同一事实只写一处：`What to build` 写结果，`范围与前置` 写模块与准备，验收条件写判据，互不复述。
- 模块只写名称与一句职责，不重述行为；预计只写总工时与步骤合计，不展开步骤内容。
- 验收条件按场景成组，一条一句、一句一个判据，默认不超过 8 条。
- 引用只给一次链接，指向约束所在文档；不逐章节堆链接。
- 没有内容写“无”，不为尚未出现的场景预留字段或条目。

## 普通实现 issue 模板

尖括号占位内容替换为实际内容。

```markdown
# NN: <可观察结果>

**What to build:** <场景与可观察结果，一句话说清；受总体设计或 ADR 直接约束时附链接。>

**Blocked by:** <直接前置 issue 及交付物；无前置时写 `None (can start immediately)`。>

**Status:** ready-for-agent

**范围与前置:** 模块：<名称与职责>；待确认决定：<…>；预计：<…>；复跑：<…>。

**验收条件:**

- [ ] <从正常使用入口执行的步骤及可观察判据。>

**交付记录**

- **自验** <逐项对应验收条件；记录实际结果与证据位置，标明失败和未执行的检查。>
- **独立评审** <未参与实现的一方记录通过或具体阻断项。>
- **集成验收** <集成步骤、结果及模块间契约核对。>
- **交付标识** <可追溯到已验收代码的提交或快照标识。>
```

普通实现 issue 只使用 `ready-for-agent` 和 `resolved` 两种状态。未完成、被阻断、等待恢复或已重新开放的 issue 保持 `ready-for-agent`；自验、独立评审和集成验收通过且交付标识已记录后改为 `resolved`。已完成证据失效时保留旧证据并说明失效原因，状态改回 `ready-for-agent`，重新验收后补充新证据。

## 发布与读取

发布时在对应的 `.scratch/<feature-slug>/` 下创建或更新 Markdown 文件。读取时使用给定的文件路径；只提供编号时，按当前 feature 目录和文件名约定定位。讨论历史按需追加在文件底部的 `## Comments` 标题下。

## Wayfinder 文件约定

Wayfinder 使用同一套本地 Markdown 议题跟踪器，决策地图和子 ticket 的状态语义独立于普通实现 ticket，只使用 `wayfinder:<type>` 语义。

- **地图**：`.scratch/<effort>/map.md`，记录 Destination、Notes、Decisions so far、Not yet specified 和 Out of scope。
- **子 ticket**：`.scratch/<effort>/issues/<NN>-<slug>.md`，在文件中记录 `Type: research`、`prototype`、`grilling` 或 `task`，并使用 `Status: claimed` 或 `Status: resolved`。
- **阻塞关系**：在 ticket 顶部记录 `Blocked by: NN, NN`。只有列出的文件全部处于 `resolved` 状态时，ticket 才解除阻塞。
- **前沿查询**：扫描 `.scratch/<effort>/issues/`，按编号寻找未解决、未阻塞且未认领的 ticket。
- **认领**：开始工作前将目标 ticket 的状态改为 `claimed` 并保存。
- **解决**：在 ticket 中追加 `## Answer`，写入结论后改为 `Status: resolved`，再把决策摘要和链接追加到地图的 `## Decisions so far`。
