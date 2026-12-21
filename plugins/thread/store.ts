import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * Thread 的落盘形态：`$MICA_HOME/threads/<id>/`。
 *
 *   thread.md          主任务、最近记录索引、运行路径、约束、资源（自足，注入模型）
 *   records/<时间>-<会话>.md  每次运行一条记录
 *   meta.json          名称、id、时间、记录数（程序读）
 *
 * 附属文件（图片、日志、录屏）不在这里：只在 thread.md 的「资源」里记本机路径。
 */
export const THREADS_DIR = 'threads';
export const THREAD_META_VERSION = 1;
export const RECENT_RECORDS_KEPT = 5;
export const MAX_SUMMARY_CHARS = 200;
export const MAX_RECORD_FIELD_CHARS = 4000;
export const MAX_THREAD_MD_CHARS = 40_000;
export const MAX_READ_CHARS = 30_000;

export type ThreadMeta = {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  recordCount: number;
};

export type ThreadRecentEntry = { time: string; file: string; summary: string };

export type Thread = {
  id: string;
  name: string;
  dir: string;
  threadMd: string;
  meta: ThreadMeta;
  recent: ThreadRecentEntry[];
  /** 只在需要交接或翻阅记录时取正文。云端复用同一份文档，绑定不持久化这个读取器。 */
  records: {
    read(file: string): string | undefined;
    list(): string[];
  };
};

export function isRecordPath(file: string): boolean {
  return /^records\/[\w-]+\.md$/.test(file);
}

function localRecords(dir: string): Thread['records'] {
  const root = join(dir, 'records');
  return {
    read(file) {
      if (!isRecordPath(file)) return;
      try {
        const path = join(dir, file);
        if (lstatSync(root).isDirectory() && lstatSync(path).isFile()) return readFileSync(path, 'utf8');
      } catch {
        // 单条缺失不影响其余记录和 Thread 本身。
      }
    },
    list() {
      try {
        if (!lstatSync(root).isDirectory()) return [];
        return readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => `records/${entry.name}`)
          .filter(isRecordPath);
      } catch {
        return [];
      }
    },
  };
}

export type ThreadRecordInput = {
  summary: string;
  done: string;
  evidence?: string;
  leftovers?: string;
  artifacts?: string[];
};

export function threadsRoot(home: string): string {
  return join(home, THREADS_DIR);
}

export function isValidThreadId(id: string): boolean {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) && !id.includes('..');
}

export function clip(value: string, max: number): string {
  const text = String(value ?? '');
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)) + '…';
}

export function oneLine(value: string): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 校验 meta.json 的解析结果（本地文件与云端文档共用同一份形状）。 */
export function parseMetaValue(raw: unknown): ThreadMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const meta = raw as Record<string, unknown>;
  if (
    meta.version !== THREAD_META_VERSION ||
    typeof meta.id !== 'string' ||
    typeof meta.name !== 'string' ||
    !meta.name.trim() ||
    typeof meta.createdAt !== 'string' ||
    typeof meta.updatedAt !== 'string' ||
    typeof meta.recordCount !== 'number' ||
    !Number.isSafeInteger(meta.recordCount) ||
    meta.recordCount < 0
  ) {
    return undefined;
  }
  return {
    version: 1,
    id: meta.id,
    name: meta.name.trim(),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    recordCount: meta.recordCount,
  };
}

function readMeta(dir: string): ThreadMeta | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  } catch {
    return undefined;
  }
  return parseMetaValue(raw);
}

function readThreadMd(dir: string): string | undefined {
  try {
    return readFileSync(join(dir, 'thread.md'), 'utf8');
  } catch {
    return undefined;
  }
}

/** `## <title>` 这一节的正文（去掉首尾空行）；找不到返回空串。 */
export function sectionBody(markdown: string, title: string): string {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.findIndex((line) => line.trim() === `## ${title}`);
  if (heading < 0) return '';
  const body: string[] = [];
  for (let index = heading + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index]!.trim())) break;
    body.push(lines[index]!);
  }
  return body.join('\n').trim();
}

const RECENT_LINE =
  /^-\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s+·\s+\[([^\]]+)\]\(([^)]+)\)\s+—\s+(.+)$/;

/** `thread.md` 的全部 `## ` 小节（保持原文顺序）。 */
export function parseThreadSections(markdown: string): { title: string; body: string }[] {
  const lines = markdown.split(/\r?\n/);
  const sections: { title: string; body: string }[] = [];
  let current: { title: string; lines: string[] } | undefined;
  const flush = () => {
    if (!current) return;
    sections.push({ title: current.title, body: current.lines.join('\n').trim() });
  };
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading && !/^###/.test(line)) {
      flush();
      current = { title: heading[1]!, lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return sections;
}

export function parseRecentRecords(markdown: string): ThreadRecentEntry[] {
  const body = sectionBody(markdown, '最近记录');
  const entries: ThreadRecentEntry[] = [];
  for (const line of body.split(/\r?\n/)) {
    const match = RECENT_LINE.exec(line.trim());
    if (!match) continue;
    entries.push({ time: match[1]!, file: match[3]!, summary: match[4]! });
  }
  return entries;
}

/** 在「最近记录」顶部插入一行索引，只保留最近 5 条；没有该节就追加到文末。 */
export function insertRecentLine(markdown: string, line: string): string {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.findIndex((item) => item.trim() === '## 最近记录');
  if (heading < 0) {
    const trimmed = markdown.replace(/\s+$/, '');
    return `${trimmed ? `${trimmed}\n\n` : ''}## 最近记录\n\n${line}\n`;
  }
  let next = lines.findIndex((item, index) => index > heading && /^##\s/.test(item.trim()));
  if (next < 0) next = lines.length;
  const entries = lines
    .slice(heading + 1, next)
    .map((item) => item.trim())
    .filter((item) => /^-\s+/.test(item));
  const block = ['', line, ...entries.slice(0, RECENT_RECORDS_KEPT - 1)];
  const tail = lines.slice(next);
  if (tail.length) block.push('');
  return [...lines.slice(0, heading + 1), ...block, ...tail].join('\n');
}

export function loadThread(home: string, id: string): Thread | undefined {
  if (!isValidThreadId(id)) return undefined;
  const dir = join(threadsRoot(home), id);
  const meta = readMeta(dir);
  if (!meta || meta.id !== id) return undefined;
  const threadMd = readThreadMd(dir);
  if (threadMd === undefined) return undefined;
  return { id, name: meta.name, dir, threadMd, meta, recent: parseRecentRecords(threadMd), records: localRecords(dir) };
}

/**
 * 从「相对路径 → 文本文件」的文档快照还原一个 Thread（云端文档走这条路）。
 * 与本地目录同一份语义：`thread.md` 必须有，`meta.json` 要能通过校验且 id 对得上。
 */
export function threadFromFiles(id: string, files: Record<string, string>): Thread | undefined {
  if (!isValidThreadId(id) || !files || typeof files !== 'object') return undefined;
  const threadMd = files['thread.md'];
  const metaText = files['meta.json'];
  if (typeof threadMd !== 'string' || typeof metaText !== 'string') return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(metaText);
  } catch {
    return undefined;
  }
  const meta = parseMetaValue(raw);
  if (!meta || meta.id !== id) return undefined;
  const records: Thread['records'] = {
    read: (file) => isRecordPath(file) && Object.hasOwn(files, file) ? files[file] : undefined,
    list: () => Object.keys(files).filter(isRecordPath),
  };
  return { id, name: meta.name, dir: '', threadMd, meta, recent: parseRecentRecords(threadMd), records };
}

export function listThreads(home: string): Thread[] {
  let names: string[];
  try {
    names = readdirSync(threadsRoot(home), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return names
    .map((id) => loadThread(home, id))
    .filter((thread): thread is Thread => Boolean(thread))
    .sort((a, b) => (a.meta.updatedAt < b.meta.updatedAt ? 1 : a.meta.updatedAt > b.meta.updatedAt ? -1 : 0));
}

function writeAtomic(file: string, content: string): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, 'utf8');
  renameSync(temp, file);
}

function writeMeta(dir: string, meta: ThreadMeta): void {
  writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
}

export function formatLocalTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatFileStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** 会话 id 的短后缀（`20261218T095030Z-eqjqrh` → `eqjqrh`），用在记录文件名里方便回溯。 */
export function sessionShort(sessionId: string | undefined): string {
  const raw = String(sessionId ?? '').trim();
  const tail = raw.includes('-') ? raw.slice(raw.lastIndexOf('-') + 1) : raw;
  const clean = tail.replace(/[^a-zA-Z0-9]/g, '').slice(-8);
  return clean || 'run';
}

export function renderRecord(
  input: ThreadRecordInput,
  meta: { time: string; sessionId?: string },
): string {
  const sections: string[] = [];
  const add = (title: string, body: string | undefined) => {
    const text = String(body ?? '').trim();
    if (text) sections.push(`## ${title}\n${text}`);
  };
  add('做了什么', clip(input.done, MAX_RECORD_FIELD_CHARS));
  add('结果与依据', input.evidence ? clip(input.evidence, MAX_RECORD_FIELD_CHARS) : '');
  add('遗留', input.leftovers ? clip(input.leftovers, MAX_RECORD_FIELD_CHARS) : '');
  const artifacts = (input.artifacts ?? []).map((item) => String(item).trim()).filter(Boolean);
  if (artifacts.length) add('产物', artifacts.map((item) => `- ${clip(item, 400)}`).join('\n'));
  const who = meta.sessionId ? ` · ${meta.sessionId}` : '';
  return `# ${meta.time}${who}\n\n${sections.join('\n\n')}\n`;
}

export type AppendRecordResult = {
  file: string;
  time: string;
  summary: string;
  threadMd: string;
};

export type RecordPlan = AppendRecordResult & { content: string; meta: ThreadMeta };

/**
 * 纯计算一条记录会写成什么：record 文件名与正文、新的 thread.md 索引、新的 meta。
 * 本地目录与云端文档共用它；`taken(file)` 判断文件名是否已被占用（本地看文件是否存在，
 * 云端看文档的 files 里有没有）。
 */
export function planRecord(
  thread: Thread,
  input: ThreadRecordInput,
  options: { now?: Date; sessionId?: string; taken?: (file: string) => boolean } = {},
): RecordPlan {
  const summary = clip(oneLine(input.summary), MAX_SUMMARY_CHARS);
  if (!summary) throw new Error('记录缺少 summary（一句话概括这次运行做了什么）。');
  const done = String(input.done ?? '').trim();
  if (!done) throw new Error('记录缺少 done（这次运行具体做了什么）。');
  const now = options.now ?? new Date();
  const time = formatLocalTime(now);
  const base = `${formatFileStamp(now)}-${sessionShort(options.sessionId)}`;
  const taken = options.taken ?? (() => false);
  let file = `records/${base}.md`;
  for (let suffix = 2; taken(file); suffix += 1) {
    file = `records/${base}-${suffix}.md`;
  }
  const content = renderRecord({ ...input, summary, done }, { time, sessionId: options.sessionId });
  const indexLine = `- ${time} · [${file}](${file}) — ${summary}`;
  const threadMd = insertRecentLine(thread.threadMd, indexLine);
  const meta: ThreadMeta = {
    ...thread.meta,
    updatedAt: now.toISOString(),
    recordCount: thread.meta.recordCount + 1,
  };
  return { file, time, summary, threadMd, content, meta };
}

/** 写一条记录：生成 records/<时间>-<会话>.md，并在 thread.md 索引里插一行、保留最近 5 条。 */
export function appendRecord(
  home: string,
  threadId: string,
  input: ThreadRecordInput,
  options: { now?: Date; sessionId?: string } = {},
): AppendRecordResult {
  const thread = loadThread(home, threadId);
  if (!thread) throw new Error(`Thread 不存在或文件损坏：${threadId}`);
  const plan = planRecord(thread, input, {
    ...options,
    taken: (file) => existsSync(join(thread.dir, file)),
  });
  mkdirSync(join(thread.dir, 'records'), { recursive: true });
  writeAtomic(join(thread.dir, plan.file), plan.content);
  writeAtomic(join(thread.dir, 'thread.md'), plan.threadMd);
  writeMeta(thread.dir, plan.meta);
  return { file: plan.file, time: plan.time, summary: plan.summary, threadMd: plan.threadMd };
}

/** 保存编辑器提交的整篇 thread.md（保留名称与 meta，只刷新 updatedAt）。 */
export function saveThreadMd(home: string, threadId: string, text: string, now = new Date()): Thread {
  const thread = loadThread(home, threadId);
  if (!thread) throw new Error(`Thread 不存在或文件损坏：${threadId}`);
  const value = String(text ?? '');
  if (!value.trim()) throw new Error('thread.md 不能为空。');
  if (value.length > MAX_THREAD_MD_CHARS) throw new Error(`thread.md 超过 ${MAX_THREAD_MD_CHARS} 字上限。`);
  writeAtomic(join(thread.dir, 'thread.md'), value);
  writeMeta(thread.dir, { ...thread.meta, updatedAt: now.toISOString() });
  return { ...thread, threadMd: value, meta: { ...thread.meta, updatedAt: now.toISOString() } };
}

/** 读 thread 目录内的相对路径；越界、不存在返回原因文案，目录则列出条目。 */
export function readThreadPath(home: string, threadId: string, relPath: string): string {
  const thread = loadThread(home, threadId);
  if (!thread) return `Thread 不存在或文件损坏：${threadId}`;
  const cleaned = String(relPath ?? '').trim().replace(/^\/+/, '') || 'thread.md';
  const base = resolve(thread.dir);
  const target = resolve(base, cleaned);
  if (target !== base && !target.startsWith(base + sep)) {
    return `路径越界：${cleaned} 不在 Thread 目录里。`;
  }
  let stats;
  try {
    stats = statSync(target);
  } catch {
    return `找不到文件：${cleaned}（thread 目录 ${thread.dir}）。`;
  }
  if (stats.isDirectory()) {
    const entries = readdirSync(target, { withFileTypes: true })
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort();
    return entries.length ? entries.join('\n') : '（空目录）';
  }
  try {
    const text = readFileSync(target, 'utf8');
    return clip(text, MAX_READ_CHARS);
  } catch (error) {
    return `读不了 ${cleaned}：${error instanceof Error ? error.message : String(error)}`;
  }
}

export const MAX_THREAD_NAME_CHARS = 60;

/** 面板和创建工具共用 thread.md 模板。运行路径接受逐行文本或 Markdown 列表。 */
export function threadMdFromFields(values: Record<string, string>): string {
  const name = String(values.name ?? '').trim();
  if (!name) throw new Error('请填写名称');
  if (/[\r\n]/.test(name)) throw new Error('Thread 名称只能有一行。');
  const goal = String(values.goal ?? '').trim();
  const paths = String(values.paths ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean);
  const constraints = String(values.constraints ?? '').trim();
  return [
    `# ${name}`,
    '',
    '## 目标',
    goal || '（未填写）',
    '',
    '## 最近记录',
    '',
    '## 运行路径',
    paths.length ? paths.map((item) => `- ${item}`).join('\n') : '-',
    '',
    '## 约束与验证',
    constraints || '-',
    '',
  ].join('\n');
}

/** 校验新建表单里的 thread.md：第一行必须是 `# 名字`；返回规范化的名字与正文。 */
export function parseNewThreadMd(threadMd: string): { name: string; threadMd: string } {
  const text = String(threadMd ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!text) throw new Error('thread.md 不能为空：第一行须为 `# 名称`，其后是「目标」等小节。');
  const lines = text.split('\n');
  const match = /^#\s+(.+)$/.exec(lines[0]!.trim());
  const name = match?.[1]?.trim() ?? '';
  if (!name) throw new Error('第一行须为 `# 名称`（如 `# 桌面端性能优化`），用于说明该 Thread 的名称。');
  if (name.length > MAX_THREAD_NAME_CHARS) throw new Error(`Thread 名称最多 ${MAX_THREAD_NAME_CHARS} 个字符。`);
  lines[0] = `# ${name}`;
  return { name, threadMd: `${lines.join('\n').trimEnd()}\n` };
}

/** 由名字生成 id：名字里的 ascii 字母数字（小写连字符）；纯中文等没有 ascii 时回落到 thread-<时间>。 */
export function threadIdBase(name: string, now = new Date()): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return ascii.length >= 2 ? ascii : `thread-${formatFileStamp(now).toLowerCase()}`;
}

export function buildNewThreadMeta(id: string, name: string, now = new Date()): ThreadMeta {
  return {
    version: 1,
    id,
    name,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    recordCount: 0,
  };
}

/** 本地新建：建 records/ 与 thread.md、meta.json；id 重名时加 -2、-3… */
export function createThread(home: string, threadMd: string, now = new Date()): Thread {
  const parsed = parseNewThreadMd(threadMd);
  const base = threadIdBase(parsed.name, now);
  const root = threadsRoot(home);
  let id = base;
  for (let suffix = 2; existsSync(join(root, id)); suffix += 1) id = `${base}-${suffix}`;
  const dir = join(root, id);
  const meta = buildNewThreadMeta(id, parsed.name, now);
  mkdirSync(join(dir, 'records'), { recursive: true });
  writeAtomic(join(dir, 'thread.md'), parsed.threadMd);
  writeMeta(dir, meta);
  return { id, name: parsed.name, dir, threadMd: parsed.threadMd, meta, recent: [], records: localRecords(dir) };
}

export function threadTask(thread: Thread): string {
  return sectionBody(thread.threadMd, '目标');
}
