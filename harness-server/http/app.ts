import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type {
  CreateSessionRequest,
  CreateSessionResult,
  SessionView,
} from "../../contracts/session.ts";

/** HTTP 层依赖：只表达业务入口，不引用存储或 SDK 对象。 */
export interface HttpDeps {
  /** 创建会话或按请求标识回读。 */
  create(request: CreateSessionRequest): Promise<CreateSessionResult>;
  /** 按会话标识读取公开视图。 */
  read(sessionId: string): SessionView;
}

/** 组装公开 HTTP 入口；组合根负责注入依赖与监听端口。 */
export function createHttpApp(deps: HttpDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.post<{ Body: CreateSessionRequest }>("/api/sessions", async (request, reply) => {
    const result = await deps.create(request.body ?? ({} as CreateSessionRequest));
    // 新建返回 201；同请求标识回读到既有会话返回 200，调用方可据 created 区分。
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (request) => {
    return deps.read(request.params.id);
  });

  app.setErrorHandler((error: Error, _request, reply) => {
    const code = (error as { code?: string }).code;
    const status =
      code === "INVALID_REQUEST"
        ? 400
        : code === "NOT_FOUND"
          ? 404
          : code === "WRITER_LEASE"
            ? 503
            : code === "LEGACY_DATA" || code === "RUNTIME_CONFIG"
              ? 500
      : 500;
    reply.status(status).send({
      error: code ?? "INTERNAL",
      message: error.message,
    });
  });

  return app;
}
