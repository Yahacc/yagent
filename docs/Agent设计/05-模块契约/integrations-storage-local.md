# integrations/storage-local：本地持久化

实现使用方的端口，不拥有会话、工具或交付策略。不规定磁盘目录布局或事务实现；以原子可见、重启可恢复和不覆盖已提交结果验收。PI transcript 由 PI 适配器存取，产品存储只保存引用。

| 使用方端口 | 操作及契约 |
| --- | --- |
| PI 适配器的会话存储 | `allocatePiLocation(sessionRef)`：分配受控持久化位置；`resolvePiLocation(sessionRef)`：解析已分配位置。PI 适配器负责 PI 格式、分支和检查点读写，位置不向客户端公开。 |
| 应用的会话存储 | `createSession(session, snapshot)`：原子建立引用；`getSession(sessionId)`：读取已提交快照和运行视图所需记录；`acceptRun(run, expectedCheckpointRef)`：原子检查请求去重、活动运行和预检所用检查点，返回 `accepted / existing / active / conflict / stale_checkpoint`；`existing` 带已接受运行。先裁决重复请求，再比较活动运行与检查点。 |
| 应用的结算存储 | `commitRun(run, checkpointRef?, records)`：仅从 `running` 提交一次；成功运行、对应检查点和产物索引同一可见边界，非成功运行不推进检查点且不写产物索引；`listUnsettledRuns()` 用于启动时恢复。 |
| 工具的执行记录存储 | `claimCall(call, decision, writeScope?)`：原子检查 `runId + callId`、保存工具与规范化参数标识；写入同时检查范围占用。获准派发时写入 `dispatched`；`saveCallOutcome(record, outcome)`：提交调用结果，确认外部效果后才释放写入范围；`listUncertainCalls(runId?)`：查询 `dispatched / unknown`；`reconcileCall(runId, callId, result, receiptRef)`：保存经核实的外部结论与证据，原子解除范围占用，不触发派发。 |
| 交付的产物存储 | `stageArtifact(locator)`：校验内容、冻结并持久化字节，确认可重读后返回受控定位及元数据，但不创建公开索引；`getArtifact(sessionId, artifactId)`：读取已提交索引；`openContent(locator)`：只读已冻结内容，不接受外部路径。 |

- 仅在可核验提交后返回成功；无法判定提交结果时返回 `STORAGE_UNAVAILABLE`，调用方按原标识重读，不新建记录绕过冲突。磁盘数据损坏或版本不支持时显式失败，不用空数据覆盖已有内容。
- 启动时只让单一写入实例掌管同一存储根；排他性无法保证就拒绝启动。恢复过程中先处理未终结运行及遗留 `dispatched` 记录，无可信回执不得改成成功或明确未执行。
- 只有确认检查点和产物内容在重启后仍可读取，才可提交其索引；在提交前保留正在准备的内容，在提交后保留已引用的内容。未提交索引的内容不得对用户可见；损坏或不可读须显式失败。

验收：并发接受、重复终态提交、写入失败和重启不会造成半提交、双运行、重复执行或跨会话产物可见。
