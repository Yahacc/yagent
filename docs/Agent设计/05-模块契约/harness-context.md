# harness/context：上下文装配

拥有快照生成与校验规则。输入是平台预设、应用清单和可信主体的资源选择，不消费浏览器提交的文件路径、SDK 配置或凭据。

| 本地类型 | 字段与语义 |
| --- | --- |
| `ResolveEnvironmentInput` | `actorId: Id`：可信授权主体；`applicationId?: Id`：所选应用，缺省通用；`selectedResourceIds: Id[]`：请求选择的资源标识，必须按可信主体核验授权；没有额外资源时为空。 |

| 端口 | 输入 → 输出 |
| --- | --- |
| `listApplications` | 可信 `actorId: Id` → [ApplicationView[]](./contracts.md)，其中资源列表按主体当前可见范围过滤。 |
| `resolveEnvironment` | `ResolveEnvironmentInput` → `RuntimeEnvironmentSnapshot` 或装配错误。 |
| `verifyEnvironment` | `actorId`、原 `RuntimeEnvironmentSnapshot` → 校验通过或资源变化错误；不返回改写后的快照。 |

- 系统提示顺序为平台基础、应用说明；其余资源按来源与稳定标识锁定。只装载平台显式选择、清单或获准用户配置中的资源，不使用默认目录发现。应用只能引用平台允许的模型配置、PI 扩展、MCP 和工具。
- 校验 schema 版本、引用形状、资源可访问性、确切版本和注册名称冲突。无效声明或重复名称为 `INVALID_MANIFEST`；创建时必要资源缺失或未授权为 `RESOURCE_UNAVAILABLE`，可选资源不可用则剔除并给出诊断。
- 通过 [MCP 查询端口](./integrations-mcp-client.md) 获取清单中显式声明的 Prompt。以锁定内容及参数注册为提示模板；连接、Prompt 名称和来源版本应可追溯，凭据不进入快照。
- 恢复时，原已装配资源不可静默降级；锁定条目缺失、版本变更或权限撤回返回 `RESOURCE_CHANGED`。创建时已剔除的资源不会自动补入旧会话。装配校验不取代每次工具调用和产物读取的实时授权。

验收：同一固定输入解析出相同的资源选择、版本和提示顺序；缺失可选资源不会影响基础会话；恢复时授权被撤回会明确阻止新运行。
