# application-packs：应用扩展包

每个包的输入契约是版本化 `main.json` 和实际资源。共享类型见 [`contracts/application-pack`](./contracts.md#contractsapplication-pack)。包不实现 Harness 或运行宿主，不授予权限，不存储凭据。

| 输入 | 约束 |
| --- | --- |
| 应用主清单 | `{schemaVersion,id,version,name,modelConfigRef?,resources,tools,requiredArtifactKinds}`；应用 ID 由平台注册；同一 `id + version` 内容不可就地替换。无该类声明时对应数组为空。 |
| 包内资源 | 仅 `instruction/skill/material/custom/template` 使用包内相对路径；解析后的实际位置不得越出包根目录；Skill 引用目录而非打散的配套文件。 |
| 平台引用 | `extension/mcp` 必须指向确切版本的平台注册条目；不得从清单动态加载可执行来源，或填写连接 URL、密钥及传输凭据。 |
| 工具与交付 | 仅声明已登记的工具和合法配置；声明不等于授权。必需产物类别须属于平台允许且包内工具可交付的类别。 |

预检由 `harness/context` 执行。未知结构版本、越界路径、重复标识、非法工具或未注册的必需资源拒绝装配；只有格式合法但实际不可用的可选资源可降级为诊断。通用 Agent 不需要应用包占位目录或空的 `main.json`。

验收：无应用包的通用会话独立运行；包能装配合法引用；引用不存在、路径越界和试图在清单内传入秘密不会进入运行环境。

