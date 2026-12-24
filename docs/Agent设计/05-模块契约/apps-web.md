# apps/web：产品状态投影

只依赖 [HTTP 与 AI SDK UI Message Stream](./apps-server.md) 和公开视图。先读取应用目录，再提交所选应用和可访问资料标识创建会话。React 自定义 runtime 适配产品 JSON 请求与 AI SDK UI Message Stream v1；assistant-ui 消费标准文本段，yagent 自定义数据段驱动业务状态。`finish` 或 `[DONE]` 不代替产品终态。页面不直接操作 PI、文件系统、存储、应用包资源或工具授权。

| 本地类型 | 字段与语义 |
| --- | --- |
| `SessionScreen` | `session?: SessionView`：已加载会话；`runs: RunView[]`：服务端最近确认的运行视图；`draft: string`：未接受的输入；`pending?: PendingRun`：无终态确认的请求；`notice?: ProductError`：用户可处理的错误。 |
| `PendingRun` | `requestId: Id`：当前提交标识；`input: string`：提交时正文快照；`runId?: Id`：服务端接受后提供；`draftReply: string`：SSE 临时文本；`stopRequested: boolean`：停止已发出，不代表停止完成。 |

- 用户主动提交新任务时生成新的 `requestId`；发起结果不明确时复用原标识与原正文，不自动生成新任务。服务端返回已存在的运行视图时据实展示，不等待不存在的流。
- 用 `runId` 关联流更新；仅对当前运行追加临时回复，终态视图覆盖该投影。未收到终态即结束连接，清除或标注临时文本并重新读取会话；重读失败显示无法确认，不把草稿文本标为成功。
- `202` 后显示正在停止；若停止请求先于终态到达，之后仍以服务端已提交的裁决为准。产物操作只使用已提交的 `ArtifactRef`，服务器仍需再次核验访问权。

验收：重复提交不新增运行；断连后可查看权威状态；先到的取消响应不会覆盖后到的成功或失败记录。
