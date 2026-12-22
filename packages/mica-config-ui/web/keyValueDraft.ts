/**
 * 「名称 → 值」列表与对象之间的唯一转换。
 *
 * 配置里这类字段存成对象（`{ "名字": "值" }`），界面上是一行一对：MCP 的 `env` /
 * `headers` 与服务商的请求头都走这一份，避免各页面各写一套「空名称怎么办」。
 */

export type KeyValue = { key: string; value: string };

/**
 * 对象 → 逐行列表。
 *
 * 不是字符串的值也保留下来（转成字符串），否则改配置时那一行会在界面上凭空消失，
 * 而写盘时又还在——用户看到的内容和实际保存的内容就分成两份了。
 */
export function recordPairs(value: unknown): KeyValue[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).map(([key, entry]) => ({
    key,
    value: typeof entry === 'string' ? entry : String(entry ?? ''),
  }));
}

/** 逐行列表 → 对象。名称留空的行丢弃（写不出一个没有名字的键），重名的以后一行为准。 */
export function pairsToRecord(pairs: readonly KeyValue[]): Record<string, string> | null {
  const entries = new Map<string, string>();
  for (const pair of pairs) {
    const key = pair.key.trim();
    if (!key) continue;
    entries.delete(key);
    entries.set(key, pair.value);
  }
  return entries.size > 0 ? Object.fromEntries(entries) : null;
}

/** 对象的稳定指纹：用来判断「配置被外部改过了」，只比内容不比引用。 */
export function recordKey(value: unknown): string {
  return JSON.stringify(recordPairs(value).map((pair) => [pair.key, pair.value]));
}

/**
 * 逐行检查：头一次出现不合法的名字、或与前面重名（HTTP 头名不区分大小写）的行。
 *
 * 返回 `index` 供界面把那一行标红，而不是把整块输入框标红——用户要知道改哪一行。
 */
export function rowIssue(
  pairs: readonly KeyValue[],
  isValidName: (name: string) => boolean,
): { index: number; message: string } | null {
  const seen = new Set<string>();
  for (const [index, pair] of pairs.entries()) {
    const name = pair.key.trim();
    if (!name) continue;
    if (!isValidName(name)) return { index, message: `这一行的名字不合法：${name}` };
    const lower = name.toLowerCase();
    if (seen.has(lower)) return { index, message: `与前面的 ${name} 重名（头名不区分大小写）` };
    seen.add(lower);
  }
  return null;
}
