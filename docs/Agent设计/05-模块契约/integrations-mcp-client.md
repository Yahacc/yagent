# integrations/mcp-client：MCP 查询适配

实现 `harness/context` 定义的查询端口。负责 MCP Prompt/resource 查询、受限传输和连接信息解析；AgentSession 的 MCP tools/resources 仍由 PI 适配器装配，运行期调用经统一工具治理。传输类型与凭据不向 Harness 或 Web 公开。

| 端口类型 | 字段与语义 |
| --- | --- |
| `McpQueryScope` | `actorId: Id`：可信授权主体；`connectionRef: Id`：非秘密连接配置标识；`revision: string`：确切连接配置版本。 |
| `McpPromptInput` | `name: string`：获准 Prompt 名称；`arguments: Record<string, string>`：已校验参数名和值，无参数时为空。 |
| `McpPromptContent` | `messages: { role: user / assistant; text: string }[]`：按来源顺序返回受支持的文本消息；`revision: string`：能定位或校验此次响应内容的稳定版本。 |
| `McpResourceContent` | `mediaType: string`：已确认的媒体类型；`content: ByteStream`：受大小限制的只读内容；`revision: string`：资源内容版本。 |

| 查询 | 输入 → 输出 |
| --- | --- |
| `getPrompt` | `McpQueryScope`、`McpPromptInput` → `McpPromptContent`。 |
| `readResource` | `McpQueryScope`、`uri: string`（授权连接内资源定位，不作为任意网络地址直接访问）→ `McpResourceContent`。 |

- 每次查询以可信连接引用解析传输与凭据，验证主体和具体能力的当前授权；不给包或模型直传网络端点或凭据的权限。失败区分 `MCP_ACCESS_DENIED`、`MCP_NOT_FOUND`、`MCP_UNAVAILABLE` 和 `MCP_CONTENT_UNSUPPORTED`，由装配器按必要性映射；不返回凭据或底层传输错误正文。
- 装配器决定 Prompt 参数及映射方式，并锁定解析所得文本、参数与来源版本；恢复不得用远端新内容替换原快照。非文本或超限响应显式失败，不截断后作为完整资源返回。

验收：用获准连接读取指定 Prompt；权限撤回后拒绝查询；远端内容变化不会改变既有快照。

