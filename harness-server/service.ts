import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type { ModelRef } from "../contracts/session.ts";
import { createHttpApp } from "./http/app.ts";
import { assertModelRef } from "./modules/agent-runtime/build-snapshot.ts";
import { createAgentRuntime } from "./modules/agent-runtime/runtime.ts";
import { createSessionCreator, readSession } from "./modules/session/create-session.ts";
import { acceptRun, executeRun } from "./modules/session/run-lifecycle.ts";
import { openStorage, type Storage } from "./storage/database.ts";
import { RunStore } from "./storage/run-store.ts";
import { SessionStore } from "./storage/session-store.ts";
import { acquireWriterLease } from "./storage/writer-lease.ts";

/** 启动服务所需的部署配置。 */
export interface ServiceConfig {
  /** 数据目录；服务在其下建立产品库与会话工作区。 */
  dataDir: string;
  /** 服务端确立的本地可信主体。 */
  principalRef: string;
  /** 部署提供的默认模型引用。 */
  modelRef: ModelRef;
  /** 部署提供的系统提示词。 */
  systemPrompt: string;
  /** 监听端口；0 表示由系统分配。 */
  port: number;
  /** 监听地址，默认仅本机。 */
  hostname?: string;
}

/** 已启动的服务：对外地址与关闭入口。 */
export interface RunningService {
  /** 公开访问地址，例如 `http://127.0.0.1:3000`。 */
  url: string;
  /** 停止监听、关闭存储并释放写互斥。 */
  close(): Promise<void>;
}

/**
 * 启动服务组合根。
 *
 * 顺序固定为：校验部署配置 → 取得写互斥 → 打开产品库 → 组装入口 → 监听。
 * 任一步失败都释放已取得的资源，避免残留租约阻塞下次启动。
 */
export async function startService(config: ServiceConfig): Promise<RunningService> {
  assertModelRef(config.modelRef);

  const lease = acquireWriterLease(config.dataDir);
  let storage: Storage | undefined;
  let app: FastifyInstance | undefined;

  try {
    storage = openStorage(config.dataDir);
    const store = new SessionStore(storage.db);
    const runStore = new RunStore(storage.db);
    const runtime = createAgentRuntime({
      principalRef: config.principalRef,
      modelRef: config.modelRef,
      systemPrompt: config.systemPrompt,
      dataDir: config.dataDir,
    });
    const create = createSessionCreator({ store, runtime });

    app = createHttpApp({
      create,
      open: (sessionId) => readSession(store, sessionId),
      runs: {
        accept: (sessionId, request) =>
          acceptRun({ sessions: store, runs: runStore, runtime }, sessionId, request),
        execute: (input, onDelta) => executeRun({ runs: runStore, runtime }, input, onDelta),
        get: (runId) => runStore.get(runId),
      },
    });
    await app.listen({ port: config.port, host: config.hostname ?? "127.0.0.1" });

    const { port } = app.server.address() as AddressInfo;
    const hostname = config.hostname ?? "127.0.0.1";
    return {
      url: `http://${hostname}:${port}`,
      close: async () => {
        try {
          await app?.close();
        } finally {
          try {
            storage?.close();
          } finally {
            lease.release();
          }
        }
      },
    };
  } catch (error) {
    await app?.close();
    storage?.close();
    lease.release();
    throw error;
  }
}
