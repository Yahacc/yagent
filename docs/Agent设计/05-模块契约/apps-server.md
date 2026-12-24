# apps/server：HTTP 与 SSE

在组合根装配 Harness 和适配器。验证请求形状并解析可信调用主体，对资源归属和业务状态的最终判断由 Harness 作出。用户请求不得指定 `ownerId`、PI 会话引用或文件路径。

| 接口 | 输入 | 成功输出 |
| --- | --- | --- |
| `GET /api/applications` | 可信主体；无请求体。 | `200 { applications: ApplicationView[] }`，只含该主体可选择的已发布应用及不可变版本。每项含 `id`、`version`、`name` 和可选择资源的 `ResourceOption[]`。 |
| `POST /api/sessions` | `{ applicationId?: Id; selectedResourceIds?: Id[] }`；省略应用标识选择通用 Agent，省略资源列表表示不额外选择资料。资源标识必须在装配时核验授权。 | `201 SessionView` |
| `GET /api/sessions/:sessionId` | 会话标识；不启动 PI。 | `200 { session: SessionView, runs: RunView[] }`，运行按接受顺序返回。 |
| `POST /api/sessions/:sessionId/runs` | `{ requestId: Id, input: string }`；`input` 去掉首尾空白后为 1–8000 个 UTF-16 代码单元；同一会话内以 `requestId` 去重。 | 新运行 `200 text/event-stream`；同请求同输入已存在则 `200 application/json` 返回现有 `RunView`，不新增订阅或执行。 |
| `POST /api/sessions/:sessionId/runs/:runId/cancel` | 会话与运行标识；无请求体。 | `202` 只表示收到停止请求；终态仍从产品状态获取。 |
| `GET /api/sessions/:sessionId/artifacts/:artifactId` | 会话与产物标识；不接受路径。 | `200` 内容流，媒体类型与下载名称以产物记录为准。 |

## AI SDK UI Message Stream v1

以 [AI SDK UI 数据流协议](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol#data-stream-protocol) 为线协议：`Content-Type: text/event-stream; charset=utf-8`、`x-vercel-ai-ui-message-stream: v1`。每个连接对应一次运行，不支持增量回放；先发 `start`（`messageId` 为 `runId`），再映射 yagent 事件。Server 适配自定义 POST 运行端点到 assistant-ui 自定义 runtime 的请求处理与流消费，不要求使用 AI SDK JavaScript 包。

| yagent 事件 | 线上承载与字段 |
| --- | --- |
| `run.started` | 首个业务数据段 `data-yagent-run-started`，`data: { run: RunView }`，持久化后才发。 |
| `message.delta` | 标准 `text-start / text-delta / text-end`，每个文本段使用流内唯一 `id`；增量正文放在 `delta`，只供临时展示。 |
| `tool.updated` | `data-yagent-tool`，`data: { runId, callId, name, state }`；`state` 为已记录的执行状态，不含原始参数或回执。 |
| `resource.diagnostic` | `data-yagent-diagnostic`，`data: { runId, diagnostic: ResourceDiagnostic }`。 |
| `run.ended` | `data-yagent-run-ended`，`data: { run: RunView }`；已提交的唯一终态。先结束开放的文本段，再发送此段，随后 `finish` 和 `[DONE]`。 |

发起流断连时请求停止，重新读取会话确认实际结果。流开始后无法提交结果或确认终态时，以协议错误或断流通知，不发虚构的 `data-yagent-run-ended`。`finish` 或 `[DONE]` 只表示传输结束，不表示产品运行成功。

## HTTP 失败

发流前以 HTTP 返回 `{ code, message }`：所有接口共用 `400 INVALID_INPUT`、`401 UNAUTHENTICATED`、`404 NOT_FOUND`（含不可见资源）、`503 STORAGE_UNAVAILABLE`。创建会话可返回 `503 INVALID_MANIFEST / RESOURCE_UNAVAILABLE / RUNTIME_UNAVAILABLE`；启动运行可返回 `409 RUN_ACTIVE / REQUEST_CONFLICT / RESOURCE_CHANGED`、`503 RUNTIME_UNAVAILABLE`；停止可返回 `409 RUN_NOT_ACTIVE`。合法应用引用对应的部署清单无效是服务端故障，不映射为用户输入错误。HTTP 响应禁止暴露宿主内部字段。
