# harness/application：会话与运行用例

拥有 `ProductSession`、`Run` 的状态与生命周期。仅通过端口调用 [上下文装配](./harness-context.md)、[运行宿主](./integrations-pi-agent.md)、[工具治理](./harness-tools.md)、[交付](./harness-delivery.md) 和 [存储](./integrations-storage-local.md)。

| 用例 | 输入 → 输出 | 约束与失败 |
| --- | --- | --- |
| `listApplications` | 可信 `actorId: Id` → [ApplicationView[]](./contracts.md) | 通过上下文端口查询已发布不可变版本及当前主体可见资料。 |
| `createSession` | 可信 `actorId: Id`、可选 `applicationId`、经形状校验的 `selectedResourceIds: Id[]` → `SessionView` | 锁定包与资源、建立 PI 会话及初始检查点，再提交产品会话和快照；任一步失败不暴露会话。 |
| `getSession` | 可信主体、`sessionId` → `SessionView` 与有序 `RunView[]` | 只读产品记录；不因 PI 或应用资源暂时不可用而拒绝查看历史。 |
| `startRun` | 可信主体、`sessionId`、`requestId`、规范化 `input` → 新运行及事件流，或已存在的 `RunView` | 先核验会话访问权，再判断请求去重。在接受运行的原子提交点再次判定去重和活动运行；同标识不同正文返回 `REQUEST_CONFLICT`，不同请求竞争返回 `RUN_ACTIVE`。 |
| `requestStop` | 可信主体、`sessionId/runId` → 已受理或 `RUN_NOT_ACTIVE` | 只向匹配的活动运行发出停止信号；同一停止意图可重复受理，终态已裁决则拒绝。 |
| `readArtifact` | 可信主体、`sessionId/artifactId` → 核验后的下载流 | 不可见、不属于会话或未提交皆不可读；不接受调用方提供的路径。 |

## 状态与提交

1. 新请求预检原快照、当前授权和 PI 检查点。原子接受时还要比较预检所用的检查点；变化则基于最新记录重新预检，不启动旧上下文。重复请求直接返回已有状态，不再次装配 PI。持久接受后发布 `run.started`，通过启动门闩才允许提示模型。
2. 启动门闩检查、停止意图与终态裁决串行。先受理停止且尚未启动则跳过宿主执行；已启动则请求停止并阻止新工具派发。先受理停止后若 PI 返回 `finished` 或 `stopped`，且确认已不再执行，则提交 `cancelled` 且丢弃候选检查点；未确认静止则为 `interrupted`。已裁决终态不被后到取消改写。停止不回滚已有副作用。
3. PI 成功结算、无未处置的工具写入不确定结果、交付校验完成且候选检查点和产物内容可持久重读后，原子提交 `completed`、PI 检查点和产物索引，再发送 `run.ended`。写入结果未知或无法确认调用结果已入账时不得报成功，返回 `TOOL_EFFECT_UNKNOWN`；其他工具局部失败是否影响终态，取决于任务与交付是否仍可完成。
4. `failed/cancelled/interrupted` 不推进产品检查点，也不公开未提交产物。宿主无法确认静止时，禁止新运行，直到确认旧宿主已停止或失去会话写入与工具派发能力；在途外部动作仍按工具规则核对。终态入账无法确认时关闭流，查明权威记录前不放行新运行。重启先恢复遗留工具记录，并将未终结运行结算为 `interrupted`，不重跑，不回滚已有外部动作。

验收：两个不同输入并发最多接受一个；重复请求不再次调用 PI；终态与检查点不会部分提交；提交失败或中断后，新任务只恢复最后确认的检查点。
