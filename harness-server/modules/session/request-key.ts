/** 稳定请求标识的最大长度，会话与运行共用同一约束。 */
export const REQUEST_KEY_MAX = 200;

/**
 * 归一化客户端稳定请求标识。
 *
 * 只接受字符串；去空白后必须非空且不超过上限，否则返回 null 由调用方给出各自的错误。
 */
export function normalizeRequestKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  return key && key.length <= REQUEST_KEY_MAX ? key : null;
}
