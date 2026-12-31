import type { ServerResponse } from "node:http";

/** UI Message Stream v1 的响应头；协议标识必须与客户端解析一致。 */
export const UI_MESSAGE_STREAM_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "x-vercel-ai-ui-message-stream": "v1",
  "cache-control": "no-cache, no-transform",
  // 关闭反向代理的响应缓冲，否则增量会在整段结束后才一次性到达客户端。
  "x-accel-buffering": "no",
  connection: "keep-alive",
} as const;

/** UI Message Stream v1 片段；只表达已产生或已提交的事实。 */
type UiStreamPart =
  /** 消息开始；`messageId` 即产品运行标识与助手消息标识。 */
  | { type: "start"; messageId: string }
  /** 文本块开始；`id` 与所属助手消息标识相同。 */
  | { type: "text-start"; id: string }
  /** 文本增量；`delta` 为本次新增片段，可多次追加。 */
  | { type: "text-delta"; id: string; delta: string }
  /** 文本块结束。 */
  | { type: "text-end"; id: string }
  /** 本流正常结束。 */
  | { type: "finish" }
  /** 本流以错误结束；`errorText` 只回稳定错误编码。 */
  | { type: "error"; errorText: string };

/** 向客户端写入 v1 片段的编码器。 */
export interface UiStreamWriter {
  /** 声明消息开始。 */
  start(messageId: string): void;
  /** 交付一段文本增量。 */
  delta(text: string): void;
  /** 结束文本块并结束本流。 */
  finish(): void;
  /** 以错误片段结束本流。 */
  error(errorText: string): void;
}

/**
 * 打开响应流。
 *
 * 只负责协议编码；是否发布成功结果由调用方在持久化事务确认后决定。
 * `runId` 同时作为文本块标识，与 `start` 声明的助手消息标识一致。
 */
export function openUiStream(response: ServerResponse, runId: string): UiStreamWriter {
  response.writeHead(200, UI_MESSAGE_STREAM_HEADERS);

  let textStarted = false;
  const write = (part: UiStreamPart): void => {
    response.write(`data: ${JSON.stringify(part)}\n\n`);
  };

  return {
    start(messageId: string): void {
      write({ type: "start", messageId });
    },
    delta(text: string): void {
      if (!textStarted) {
        write({ type: "text-start", id: runId });
        textStarted = true;
      }
      write({ type: "text-delta", id: runId, delta: text });
    },
    finish(): void {
      if (textStarted) write({ type: "text-end", id: runId });
      write({ type: "finish" });
      // v1 协议以 `[DONE]` 标记流结束，客户端据此停止解析。
      response.write("data: [DONE]\n\n");
      response.end();
    },
    error(errorText: string): void {
      write({ type: "error", errorText });
      response.write("data: [DONE]\n\n");
      response.end();
    },
  };
}
