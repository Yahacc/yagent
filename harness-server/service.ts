import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type { ModelRef } from "../contracts/session.ts";
import { createHttpApp } from "./http/app.ts";
import { buildSnapshot } from "./modules/agent-runtime/build-snapshot.ts";
import { createSession, readSession } from "./modules/session/create-session.ts";
import { startHost } from "../pi-adaptor/host.ts";
import { openStorage, type Storage } from "./storage/database.ts";
import { SessionStore } from "./storage/session-store.ts";
import { acquireWriterLease, type WriterLease } from "./storage/writer-lease.ts";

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

/** 已启动的服务：对外地址、存储与关闭入口。 */
export interface RunningService {
  /** 公开访问地址，例如 `http://127.0.0.1:3000`。 */
  url: string;
  /** 产品库入口，仅用于核对原子性等内部事实。 */
  store: SessionStore;
  /** 停止监听、关闭存储并释放写互斥。 */
  close(): Promise<void>;
}

/**
 * 启动服务组合根。
 *
 * 顺序固定为：取得写互斥 → 打开产品库 → 组装入口 → 监听。
 * 任一步失败都释放已取得的资源，避免残留租约阻塞下次启动。
 */
export async function startService(config: ServiceConfig): Promise<RunningService> {
  const lease = acquireWriterLease(config.dataDir);
  let storage: Storage | undefined;
  let app: FastifyInstance | undefined;

  try {
    storage = openStorage(config.dataDir);
    const store = new SessionStore(storage.db);
    const runtime = {
      build: (sessionId: string) =>
        buildSnapshot(
          {
            principalRef: config.principalRef,
            modelRef: config.modelRef,
            systemPrompt: config.systemPrompt,
            dataDir: config.dataDir,
          },
          sessionId,
        ),
    };

    app = createHttpApp({
      create: (request) => createSession({ store, runtime, host: { start: startHost } }, request),
      read: (sessionId) => readSession(store, sessionId),
    });
    await app.listen({ port: config.port, host: config.hostname ?? "127.0.0.1" });

    const address = app.server.address() as AddressInfo;
    return {
      url: `http://${config.hostname ?? "127.0.0.1"}:${address.port}`,
      store,
      close: async () => {
        await app?.close();
        store.close();
        lease.release();
      },
    };
  } catch (error) {
    await app?.close();
    storage?.close();
    lease.release();
    throw error;
  }
}
