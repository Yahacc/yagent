# harness/delivery：交付与产物

拥有候选核验、产物归属及访问规则。PI 文本里出现的路径或链接不是已交付产物。

| 本地类型 | 字段与语义 |
| --- | --- |
| `PreparedDelivery` | `delivery: Delivery`：拟公开的引用；`records: ArtifactRecord[]`：等待应用用例随运行终态原子提交的产物记录，与公开引用一一对应。 |
| `ArtifactContent` | `ref: ArtifactRef`：已核验的公开元数据；`content: ByteStream`：只读字节流，打开失败不得下发成功元数据。 |

| 端口 | 输入 → 输出 |
| --- | --- |
| `prepareDelivery` | `sessionId/runId`、对应 `RuntimeEnvironmentSnapshot`、成功调用产生的 `ArtifactCandidate[]` → `PreparedDelivery` 或 `DELIVERY_INVALID`。 |
| `openArtifact` | 可信 `actorId`、`sessionId/artifactId` → `ArtifactContent`，或 `NOT_FOUND / STORAGE_UNAVAILABLE`。 |

- 确认候选与已成功调用的工具记录对应，内容位于受控存储，将拟发布内容冻结并持久化，确认可重读后校验名称、大小、类型及必需类别。无产物要求且没有候选时，交付为空数组；必需产物缺失、不匹配或候选校验失败时，不能提交 `completed`。
- 候选准备完成不使产物可见。索引随归属运行的 `completed` 一并提交；按会话和产物双重匹配，每次读取核验当前归属与授权，存储位置不对浏览器公开。

验收：模型文本提及的路径不自动变为产物；另一个会话的有效产物 ID 不可下载；产物准备成功但终态提交失败时不可下载。
