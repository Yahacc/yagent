# 05 模块核心数据类型与契约

按 [工程结构与分工](../04-工程结构.md) 定义各模块拥有的数据、提供的接口和必须处理的失败。共享结构由 contracts 定义。

| 工程模块 | 规格 | 权威数据或边界 |
| --- | --- | --- |
| `contracts/*` | [模块化契约源码](../../../contracts/index.ts) | MVP 当前共享错误、会话运行视图、上下文快照、产物引用和 AI SDK UI Message Stream 事件类型 |
| `apps/server` | [HTTP/SSE](./apps-server.md) | HTTP 和公开事件，不拥有业务状态 |
| `apps/web` | [界面消费契约](./apps-web.md) | 页面投影和暂存状态，不裁决服务端结果 |
| `harness/application` | [产品用例](./harness-application.md) | 会话、运行、最终提交与恢复裁决 |
| `harness/context` | [上下文装配](./harness-context.md) | 经过解析的不可变快照 |
| `harness/tools` | [工具执行](./harness-tools.md) | 执行时授权、工具调用记录与外部结果 |
| `harness/delivery` | [结果交付](./harness-delivery.md) | 产物核验、归属与访问 |
| `integrations/pi-agent` | [PI 运行端口](./integrations-pi-agent.md) | PI 会话、上下文检查点和语义事件 |
| `integrations/mcp-client` | [MCP 查询端口](./integrations-mcp-client.md) | 装配期 MCP 查询、受限传输和连接解析 |
| `integrations/storage-local` | [本地存储端口](./integrations-storage-local.md) | 使用方声明的存储契约及其落盘保证 |
| `application-packs` | [应用扩展包输入](./application-packs.md) | `main.json` 与包资源 |

## 跨模块约定

- 表中每个字段都默认必填；`?` 表示可省略。`Id` 是所属实体内不可空的稳定标识，跨边界视为不透明值；`Instant` 为 UTC RFC 3339 字符串；`Json` 为可序列化 JSON 值。客户端生成的请求标识不得用作授权证明。
- 使用方拥有端口语义，集成模块负责实现。模块接口用签名示意，未规定语言级错误传递方式；可预期失败必须映射为稳定错误码，不得依赖错误文案分支。内部 SDK 对象、栈、模型密钥和连接凭据不得出现在产品记录或客户端响应中。
- 同一会话最多一个未终结运行；会话访问、产物读取和每次工具执行分别核验。快照锁定资源选择，不替代当前授权。PI 结算不等于产品运行完成；产品终态以已提交的产品记录为准。
- 契约基线验收：无应用包完成通用任务；指定包后资源选择可复核；并发输入最多一个被接受，重复输入不重跑；取消和断连不伪造终态；异常重启不重放有副作用的调用；产物不可跨会话读取。

