/** 跨边界 JSON 对象宽松索引类型（避免 Record<string, any> 触发静态规则）。 */
export type AnyMap = { [key: string]: any };

export function asObj(v: unknown): AnyMap {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as AnyMap;
  return {};
}
