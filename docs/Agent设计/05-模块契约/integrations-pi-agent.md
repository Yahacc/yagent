# integrations/pi-agent：运行宿主适配

实现 `harness/application` 持有的运行端口。AgentSession 管理模型回合、队列、上下文、压缩、重试与扩展生命周期；适配器不裁决产品终态。PI SDK 实例、事件、消息类型和凭据不越出模块。

| 端口类型 | 字段与语义 |
| --- | --- |
| `RuntimeSession` | `piSessionRef: Id`：稳定的 PI 会话引用；`checkpointRef: Id`：该句柄建立时所用的持久上下文位置。实际 SDK 句柄保持私有。 |
| `RuntimeEvent` | `message.delta` 带 `text: string`（临时显示片段）；不承载产品开始或结束，工具事件从治理后的记录产生。 |
| `RuntimeSettlement` | `finished`：含 `reply: string`（完整助手正文）与 `checkpointRef: Id`（已持久化候选检查点）；`stopped`：宿主已停止；`failed`：明确失败且含 `error: ProductError`；`indeterminate`：不能确认宿主已停止且含 `error: ProductError`。 |

| 端口操作 | 输入 → 输出 |
| --- | --- |
| `createRuntime` | 已校验快照 → `RuntimeSession` 及其初始检查点。 |
| `restoreRuntime` | 快照、`piSessionRef/checkpointRef` → `RuntimeSession` 或明确恢复错误。 |
| `runRuntime` | 会话句柄、`runId`、正文、安全工具桥和事件接收方 → `RuntimeSettlement`。 |
| `stopRuntime` | 会话句柄、`runId` → 发出停止请求，不表示已停止；停止确认由 `runRuntime` 结算返回。 |
| `closeRuntime` | 会话句柄 → 扩展、MCP、监听和运行资源关闭，关闭失败可观察。 |

- 恢复从产品检查点读取 PI 持久会话；不擅自加载较新的未提交分支，也不从 `RunView` 重建 transcript。结算前等待正在执行的工具返回，或者明确转入无法确认状态，并隔离该运行的迟到回调。屏蔽回调不等于停止；适配器只有在确认宿主静止或隔离其会话写入和工具派发能力后，才可允许原会话继续运行。
- 根据快照显式装载模型、提示、Skill、模板、资源与工具。适配器为每个模型可见工具注册治理包装，并通过绑定当前运行的安全工具桥调用 harness/tools。扩展配置或检查点无效时显式失败。未知写动作交由 Harness 核对。

验收：恢复只能读到指定检查点；停止失败不产生 `stopped`；PI 原生事件不直接出现在公共 SSE。

