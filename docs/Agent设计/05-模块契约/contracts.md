# contracts：共享数据类型

只保存供两个以上模块共享的业务结构与边界 schema。HTTP 路由、浏览器状态、PI SDK 参数、实体的磁盘格式不属于本模块。来自 HTTP、应用包、模型或磁盘的数据由各入口按相应 schema 校验，不依赖类型断言。

## `contracts/application-pack`

| 类型 | 字段与语义 |
| --- | --- |
| `ApplicationPackManifest` | `schemaVersion: integer`：主清单结构版本，当前为 `1`；`id: Id`：包标识；`version: string`：不可变发布版本；`name: string`：用户可见名称；`modelConfigRef?: Id`：平台注册的确切模型配置版本引用，省略使用平台显式默认版本；`resources: ResourceRef[]`：显式引用；`tools: ToolDeclaration[]`：请求启用的工具；`requiredArtifactKinds: string[]`：成功交付必须覆盖的产物类别，空数组表示不强制产生文件。 |
| `ResourceRef` | `id: Id`：包内资源标识；`kind`：`instruction / skill / material / custom / template / extension / mcp`；`source`：`package` 表示包内相对路径，`platform` 表示平台注册项；`target: string`：路径或注册标识；`prompt?: { name: string; arguments: Record<string, string> }`：仅 MCP Prompt 声明使用，指定获准名称与参数；`version?: string`：平台注册项必须提供确切版本，包内项随包版本锁定；`required: boolean`：不可解析时是否阻止装配。 |
| `ApplicationView` | `id/version/name`：已发布不可变应用身份；`resources: ResourceOption[]`：主体当前可选的资料资源。 |
| `ResourceOption` | `id: Id`：可选择资源标识；`name: string`：展示名称；`kind: material / custom`：资料或自定义资源；`revision: string`：当前可选确切版本。 |
| `ToolDeclaration` | `name: string`：模型可见工具注册名；`config?: Json`：经工具 schema 校验的领域配置，不含授权或凭据。 |

## `contracts/runtime-environment`

| 类型 | 字段与语义 |
| --- | --- |
| `RuntimeEnvironmentSnapshot` | `id: Id`：不可变快照标识；`application?: { id: Id; version: string }`：精确包版本，缺省为通用 Agent；`systemPrompt: string`：按确定顺序组合的提示正文；`modelConfigRef: Id`：不含凭据、指定确切版本的模型配置引用；`workspaceRef: Id`：服务端分配的工作目录引用，不表示访问授权；`resources: ResolvedResource[]`：已验证且含确切版本的系统提示、Skill、模板、资料、自定义资源、PI 扩展和 MCP 连接；`mcpPrompts: ResolvedMcpPrompt[]`：解析所得 MCP Prompt 内容、参数和来源版本；`tools: ToolDeclaration[]`：运行可见工具；`requiredArtifactKinds: string[]`：本会话的成功交付要求；`diagnostics: ResourceDiagnostic[]`：可选资源未装配原因。 |
| `ResolvedMcpPrompt` | `connectionRef: Id`：非秘密连接标识；`connectionRevision: string`：连接配置确切版本；`name: string`：Prompt 名称；`arguments: Record<string, string>`：固定参数；`messages: { role: user / assistant; text: string }[]`：锁定的提示消息；`contentRevision: string`：响应内容可定位或校验的版本。 |
| `ResolvedResource` | `id: Id`：装配内资源标识；`kind`：沿用 `ResourceRef.kind`；`origin: string`：平台、应用版本或用户选择的可追溯来源；`locator: string`：供服务端适配器使用的不透明定位符；`revision: string`：对应内容或配置的确切版本。 |
| `ResourceDiagnostic` | `resourceId: Id`：资源标识；`code`：`RESOURCE_UNAVAILABLE / ACCESS_REVOKED`；`message: string`：无敏感定位信息的说明。 |

## `contracts/product-session`

| 类型 | 字段与语义 |
| --- | --- |
| `ProductSession` | `id: Id`：产品会话标识；`ownerId: Id`：服务端识别的归属主体；`snapshotId: Id`：固定的环境快照；`piSessionRef: Id`：适配器可恢复的 PI 会话引用；`checkpointRef: Id`：最近一次产品提交所采用的 PI 上下文检查点，创建时指向初始上下文；`createdAt: Instant`：创建时间。 |
| `Run` | `id: Id`：运行标识；`sessionId: Id`：归属会话；`requestId: Id`：会话内请求去重标识；`input: string`：通过校验并去除首尾空白的原始任务正文；`startedAt: Instant`：接受运行的时间；`result: RunResult`：当前结果。 |
| `RunResult` | `running`：无终态字段；`completed`：必须有 `reply: string`（非空最终正文）与 `delivery: Delivery`；`failed`：必须有 `error: ProductError`；`cancelled`：主动停止或发起流断连后确认停止；`interrupted`：进程中断或运行宿主无法继续确认执行。四种终态均有 `endedAt: Instant`。非成功终态不承诺已派发的外部动作未生效。 |
| `ProductError` | `code: string`：模块公开的稳定错误码；`message: string`：可展示、不含敏感信息的说明。对外统一响应只返回这两项。 |

`SessionView` 仅投影会话 `id`、关联应用标识与版本（可省略）、`createdAt`；`RunView` 投影 `id/sessionId/requestId/input/startedAt/result` 中可公开的字段，交付中的产物仅返回 `ArtifactRef`，不返回内部存储坐标。产品会话与 PI transcript 不是同一份数据。

## `contracts/tools`

| 类型 | 字段与语义 |
| --- | --- |
| `BusinessTool` | `name: string`：唯一注册名；`description: string`：模型可见用途；`inputSchema: Json`、`outputSchema: Json`：输入和成功结果结构；`effect: read / write`：是否可能产生副作用。 |
| `ToolCall` | `runId: Id`：所属运行；`callId: Id`：同一运行内稳定调用标识；`name: string`：调用工具；`input: Json`：待校验参数，不包含代表调用主体的授权字段。 |
| `AuthorizationDecision` | `kind: allow / deny`：本次授权结论；`decidedAt: Instant`：判断时间；`reasonCode?: string`：拒绝时必填。 |
| `ToolExecutionRecord` | `runId/callId: Id`：联合唯一键；`toolName: string`：实际工具；`decision?: AuthorizationDecision`：授权前校验失败时可省略；`state: rejected / dispatched / succeeded / failed / unknown`；`updatedAt: Instant`：状态更新时间；`writeScope?: Id`：写调用占用的稳定业务范围，写工具必填；`receiptRef?: Id`：已获外部回执或核对证据的引用；`error?: ProductError`：拒绝、失败或结果未确认时必填。不保存原始凭据。 |
| `ToolOutcome` | `succeeded`：含经 schema 校验的 `output: Json`，可含 `artifacts: ArtifactCandidate[]`；其他返回态为 `rejected / failed / unknown`，含 `error: ProductError`。`dispatched` 只是执行记录状态，不是模型工具返回值。 |

## `contracts/delivery`

| 类型 | 字段与语义 |
| --- | --- |
| `ArtifactCandidate` | `kind: string`：产物类别；`callId: Id`：产生候选的工具调用；`locator: Id`：服务端受控的内容定位符，不接受模型直接指定。 |
| `ArtifactRef` | `id: Id`：产物标识；`kind: string`：产物类别；`name: string`：展示及下载名称；`mediaType: string`：已核验的媒体类型；`sizeBytes: integer`：非负内容字节数。 |
| `ArtifactRecord` | `ref: ArtifactRef`：对外引用；`sessionId/runId/callId: Id`：会话、运行及工具来源；`locator: Id`：经核验的受控存储定位；`createdAt: Instant`：索引创建时间。 |
| `Delivery` | `artifacts: ArtifactRef[]`：已提交的可访问产物；空数组表示没有文件交付，不表示回复失败。 |

