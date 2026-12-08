import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  readSessionContent,
  readSessionContextAnalysis,
  readSessionDetails,
  writeSession,
} from '../api.js';
import { SESSION_CONTEXT_UPDATED_EVENT } from '../contextView.js';
import { useAutoSave } from '../useAutoSave.js';
import { ConversationPane } from './ConversationPane.js';
import { ContextPane } from './ContextPane.js';
import { TextEditor } from './TextEditor.js';
import { SystemPromptPane } from './SystemPromptPane.js';
import { TurnTimingPane } from './TurnTimingPane.js';
import { Button, Empty, SaveStatus, Tag } from './Ui.js';
import type { ConfigWebSessionDetails } from '../../src/shared/types.js';

export type SessionDetailTab = 'conversation' | 'context' | 'timing' | 'prompt' | 'raw';

/** 宿主自带的页签（桌面端的用量 / 子代理）：内容由宿主渲染，这里只负责接入标签条。 */
export type SessionDetailExtraTab = {
  id: string;
  label: string;
  content: ReactNode;
};

const CONVERSATION_TAB = { id: 'conversation' as string, label: '对话记录' };
const CONTEXT_TAB = { id: 'context' as string, label: 'Context 分析' };
const TIMING_TAB = { id: 'timing' as string, label: '耗时' };
const PROMPT_TAB = { id: 'prompt' as string, label: '系统提示词' };

/**
 * 会话详情：一份快照的几个观察角度。
 *
 * 「对话记录」看模型实际收到/产出了什么，「Context 分析」看这些内容各自占了多大体积，
 * 「系统提示词」看每轮请求开头真正发出去的那几十 KB（角色 + AGENT.md + skills + 插件段落）。
 * 落盘的 JSON 本身不是观察角度而是工具，所以从页签里拿出去，放在标签条右端当开关。
 * 几个视图读同一个 sessionId 的不同投影，所以放在同一个
 * 组件里：桌面端的会话详情、上下文弹窗与配置页的 Sessions 页都用它，同一个会话在任何入口
 * 都不会长得不一样。
 */
export function SessionDetailView({
  sessionId,
  defaultTab = 'conversation',
  extraTabs = [],
  showHead = true,
}: {
  sessionId: string;
  /** 默认落在哪个页签。缺省是第一个（对话记录）：打开详情先看这条会话发生了什么。 */
  defaultTab?: SessionDetailTab;
  extraTabs?: SessionDetailExtraTab[];
  showHead?: boolean;
}) {
  const [header, setHeader] = useState<ConfigWebSessionDetails | null>(null);
  const [tab, setTab] = useState<string>(defaultTab);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [rawContent, setRawContent] = useState('');
  const [rawSavedContent, setRawSavedContent] = useState('');
  const [rawLoaded, setRawLoaded] = useState(false);
  const [turnTimings, setTurnTimings] = useState(header?.turnTimings);
  const [timingsLoading, setTimingsLoading] = useState(false);
  const timingsRequestRef = useRef<{
    sessionId: string;
    promise: Promise<ConfigWebSessionDetails>;
  } | null>(null);
  const contextPreloadedRef = useRef<string | null>(null);

  const lastUpdatedAtRef = useRef<string | null>(null);
  const headerRef = useRef<ConfigWebSessionDetails | null>(null);
  headerRef.current = header;
  const panelId = useId();
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const rawRef = useRef({ rawContent, rawSavedContent, rawLoaded });
  rawRef.current = { rawContent, rawSavedContent, rawLoaded };

  const dirty = rawContent !== rawSavedContent;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  // 原始文件开关关掉时回到的那个视图（不一定是进来时的默认页签）。
  const lastViewRef = useRef<string>(defaultTab === 'raw' ? 'conversation' : defaultTab);
  useEffect(() => {
    if (tab !== 'raw') lastViewRef.current = tab;
  }, [tab]);
  const running = header?.turnState === 'running';
  const hasHeader = header !== null;

  function requestTurnTimings() {
    if (timingsRequestRef.current?.sessionId === sessionId) {
      return timingsRequestRef.current.promise;
    }
    const promise = readSessionDetails(sessionId, { includeTurnTimings: true }).finally(() => {
      if (timingsRequestRef.current?.promise === promise) timingsRequestRef.current = null;
    });
    timingsRequestRef.current = { sessionId, promise };
    return promise;
  }

  useEffect(() => {
    if (header?.turnTimings) setTurnTimings(header.turnTimings);
  }, [header?.turnTimings]);

  // The header is deliberately light. Warm the heavier observation views after
  // first paint so clicking their tabs does not start a cold cloud round trip.
  useEffect(() => {
    if (!hasHeader || turnTimings !== undefined) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setTimingsLoading(true);
      void requestTurnTimings()
        .then((next) => {
          if (!cancelled) setTurnTimings(next.turnTimings ?? []);
        })
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) setTimingsLoading(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasHeader, sessionId, turnTimings]);

  useEffect(() => {
    if (!hasHeader || contextPreloadedRef.current === sessionId) return;
    contextPreloadedRef.current = sessionId;
    const timer = window.setTimeout(() => {
      void readSessionContextAnalysis(sessionId).catch(() => undefined);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [hasHeader, sessionId]);

  useEffect(() => {
    if (tab !== 'timing' || turnTimings !== undefined || timingsLoading) return;
    let cancelled = false;
    setTimingsLoading(true);
    void requestTurnTimings()
      .then((next) => {
        if (!cancelled) setTurnTimings(next.turnTimings ?? []);
      })
      .catch((loadError) => {
        if (!cancelled) {
          setTurnTimings([]);
          setError(formatError(loadError));
        }
      })
      .finally(() => {
        if (!cancelled) setTimingsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, tab, turnTimings, timingsLoading]);

  // 半句 JSON 不写盘：本地先解析一遍，解析不过就只显示提示，等内容合法再落盘。
  const jsonError = useMemo(() => {
    if (!dirty) return null;
    try {
      JSON.parse(rawContent);
      return null;
    } catch (parseError) {
      return formatError(parseError);
    }
  }, [dirty, rawContent]);

  const autoSave = useAutoSave<{ id: string; content: string }, ConfigWebSessionDetails>({
    save: async ({ id, content }) => {
      await writeSession(id, content);
      return readSessionDetails(id);
    },
    onSaved: (next, saved) => {
      lastUpdatedAtRef.current = next.updatedAt;
      setHeader(next);
      setRawSavedContent(saved.content);
      setVersion((value) => value + 1);
    },
  });
  const { schedule } = autoSave;

  // turn 结束时补一次：运行中敲的内容被 editRawContent 直接跳过，没人再催它写盘。
  useEffect(() => {
    if (running) return;
    const latest = rawRef.current;
    if (!latest.rawLoaded) return;
    if (latest.rawContent === latest.rawSavedContent || jsonError) return;
    schedule({ id: sessionId, content: latest.rawContent });
  }, [running, jsonError, schedule, sessionId]);

  // 快照在磁盘上变了（本轮跑完、另一个进程写了它）就重载页签内容。
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let refreshing = false;
    let queuedContextUpdate = false;
    async function refresh(showLoading: boolean, contextUpdated = false) {
      if (refreshing) {
        if (contextUpdated) queuedContextUpdate = true;
        return;
      }
      refreshing = true;
      if (showLoading) setLoading(true);
      try {
        const next = await readSessionDetails(sessionId);
        if (cancelled) return;
        const previous = headerRef.current;
        const changed = !previous || !sameSessionHeader(previous, next);
        // 什么都没变就不要 setHeader：每 2 秒换一个新对象会让整棵详情重渲染一遍。
        if (changed) setHeader(next);
        if (contextUpdated || (lastUpdatedAtRef.current !== null && lastUpdatedAtRef.current !== next.updatedAt)) {
          setVersion((value) => value + 1);
        }
        lastUpdatedAtRef.current = next.updatedAt;
        // 读成功就清掉上一次的错误；null → null 不触发重渲染。
        setError((current) => (current ? null : current));
      } catch (loadError) {
        if (!cancelled) setError(formatError(loadError));
      } finally {
        refreshing = false;
        if (!cancelled && showLoading) setLoading(false);
        if (!cancelled && queuedContextUpdate) {
          queuedContextUpdate = false;
          void refresh(false, true);
        }
      }
    }
    const onContextUpdate = (event: Event) => {
      if (!dirtyRef.current && (event as CustomEvent<{ sessionId: string }>).detail?.sessionId === sessionId) void refresh(false, true);
    };
    window.addEventListener(SESSION_CONTEXT_UPDATED_EVENT, onContextUpdate);
    void refresh(true);
    timer = window.setInterval(() => {
      // 正在编辑原始文件时不要用磁盘上的版本盖掉手上的改动。
      if (dirtyRef.current) return;
      void refresh(false);
    }, 5000);
    return () => {
      cancelled = true;
      window.removeEventListener(SESSION_CONTEXT_UPDATED_EVENT, onContextUpdate);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [sessionId]);

  /** 改动当场登记写盘：切页签/卸载不会丢掉已经开始的那一次保存。 */
  function editRawContent(next: string) {
    setRawContent(next);
    if (!rawLoaded || running) return;
    if (next === rawSavedContent) return;
    try {
      JSON.parse(next);
    } catch {
      return;
    }
    schedule({ id: sessionId, content: next });
  }

  async function openRawTab() {
    setTab('raw');
    if (rawLoaded) return;
    await reloadRaw();
  }

  /** 原始文件不是页签而是开关：再点一次回到刚才那个视图。 */
  function toggleRawTab() {
    if (tab === 'raw') {
      setTab(lastViewRef.current);
      return;
    }
    void openRawTab();
  }

  async function reloadRaw() {
    try {
      const next = await readSessionContent(sessionId);
      setRawContent(next.content);
      setRawSavedContent(next.content);
      setRawLoaded(true);
    } catch (loadError) {
      setError(formatError(loadError));
    }
  }

  // 页签只放「看同一份快照的不同角度」：对话记录在前（打开详情就是为了读它），宿主自带的
  // 页签（桌面端用量 / 子代理）跟在后面。原始文件是工具而不是角度，见标签条右端那个开关。
  const tabs = [
    CONVERSATION_TAB,
    CONTEXT_TAB,
    TIMING_TAB,
    PROMPT_TAB,
    ...extraTabs.map((item) => ({ id: item.id, label: item.label })),
  ];
  // 提示词 / 原始文件（编辑器内部滚动）、对话记录（工具栏固定、只滚正文）与耗时（明细
  // 自带滚动）都自己就是滚动容器，外面这层不滚；Context 分析整块跟页签一起滚。
  const fillBody = tab === 'raw' || tab === 'prompt' || tab === 'conversation' || tab === 'timing';

  /** 标签条按 WAI-ARIA 的 tablist 走：方向键在页签之间移动，焦点跟着选中的那一个。 */
  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const target = tabs[next]!;
    setTab(target.id);
    tabRefs.current[target.id]?.focus();
  }

  if (loading && !header) return <div className="page-loading">正在加载 Session…</div>;
  if (!header) {
    return <Empty description={error ?? '读不到这个会话：文件可能已被删除'} />;
  }

  return (
    <div className="session-detail">
      {showHead ? <SessionHead session={header} /> : null}
      <div className="session-detail-nav">
        <div className="session-tabs" role="tablist" aria-label="Session 视图">
          {tabs.map((item, index) => (
            <button
              key={item.id}
              ref={(element) => {
                tabRefs.current[item.id] = element;
              }}
              type="button"
              role="tab"
              id={`${panelId}-${item.id}`}
              aria-controls={panelId}
              aria-selected={tab === item.id}
              tabIndex={(tab === 'raw' ? lastViewRef.current : tab) === item.id ? 0 : -1}
              className={`session-tab${tab === item.id ? ' session-tab-active' : ''}`}
              onClick={() => setTab(item.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <Button
          variant="ghost"
          size="compact"
          aria-controls={panelId}
          pressed={tab === 'raw'}
          title="直接查看、编辑落盘的会话 JSON"
          onClick={toggleRawTab}
        >
          原始 JSON
          {dirty && tab !== 'raw' ? <span className="session-tab-dirty">●</span> : null}
        </Button>
      </div>

      {error ? <div className="ui-alert session-detail-alert">{error}</div> : null}

      <div
        className={`session-tab-body${fillBody ? ' session-tab-body-fill' : ''}`}
        id={panelId}
        role={tab === 'raw' ? 'region' : 'tabpanel'}
        aria-label={tab === 'raw' ? '原始文件' : undefined}
        aria-labelledby={tab === 'raw' ? undefined : `${panelId}-${tab}`}
      >
        {/* 同一会话只刷新数据，不随快照版本重建页签：保留内容和展开状态，避免运行中闪烁。 */}
        {tab === 'conversation' ? (
          <ConversationPane key={`conversation:${sessionId}`} sessionId={sessionId} refreshToken={version} />
        ) : null}
        {tab === 'context' ? (
          <ContextPane key={`context:${sessionId}`} sessionId={sessionId} refreshToken={version} />
        ) : null}
        {/* 耗时明细可达 MB 级：只在打开这个页签时按需读取，不拖慢详情首屏。 */}
        {tab === 'timing' ? (
          turnTimings === undefined ? (
            <div className="page-loading">{timingsLoading ? '正在加载耗时…' : '还没有耗时记录'}</div>
          ) : (
            <TurnTimingPane timings={turnTimings} />
          )
        ) : null}
        {tab === 'prompt' ? (
          <SystemPromptPane
            key={`prompt:${sessionId}`}
            sessionId={sessionId}
            refreshToken={version}
            contextWindowSize={header.contextWindowSize}
          />
        ) : null}
        {extraTabs.map((item) => (tab === item.id ? <div key={item.id}>{item.content}</div> : null))}
        {tab === 'raw' ? (
          <div className="session-raw">
            <div className="session-pane-toolbar">
              <span className="session-pane-facts">
                <span className="muted-text">会话快照 JSON · 改动会写回磁盘</span>
                <SaveStatus saving={autoSave.saving} saved={autoSave.status === 'saved'} />
                {running ? <span className="muted-text">运行中，暂停写盘</span> : null}
                {jsonError && !running ? <Tag tone="red">JSON 未写完</Tag> : null}
                {dirty && !jsonError && !running ? <Tag tone="blue">待写入</Tag> : null}
              </span>
              <Button
                title={dirty ? '先撤回改动再重新读取' : '重新从磁盘读取'}
                disabled={dirty || running}
                onClick={() => void reloadRaw()}
              >
                重新读取
              </Button>
            </div>
            <div className="editor-host session-raw-editor">
              <TextEditor value={rawContent} language="json" readOnly={running} onChange={editRawContent} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 详情头部：三行——标题（状态、更新时间靠右）、目录、一行事实。
 *
 * 事实用「标签 + 值」横排而不是小号大写标签压在上面：中文标签大写没有变化，反而多占一倍
 * 行高；横排之后同一行塞得下 5 项，正文就能多留一条消息的高度。标签压暗、值用正文色，
 * 一眼看到的是一列数值而不是一片灰字。
 */
function SessionHead({ session }: { session: ConfigWebSessionDetails }) {
  const status = presentStatus(session.turnState);
  return (
    <header className="session-detail-head">
      <div className="session-detail-title">
        <h2 title={session.title}>{session.title}</h2>
        <Tag tone={status.tone} dot>
          {status.label}
        </Tag>
      </div>
      <span className="session-detail-updated" title={formatDate(session.updatedAt)}>
        更新 {formatShortDate(session.updatedAt)}
      </span>
      <p className="session-detail-path" title={session.cwd} dir="rtl">
        <bdi dir="ltr">{shortenDir(session.cwd)}</bdi>
      </p>
      <dl className="session-detail-facts">
        <MetaFact
          label="模型"
          value={session.model}
          suffix={session.providerId}
          title={`${session.providerId} · ${session.model}`}
        />
        <MetaFact label="角色" value={session.role} />
        <MetaFact label="消息" value={`${session.messageCount} 条`} />
        <MetaFact label="请求" value={`${session.usageCount} 次`} />
        {(session.contextWindowSize ?? 0) > 0 ? (
          <MetaFact label="上下文" value={formatTokenCount(session.contextWindowSize ?? 0)} />
        ) : null}
        <MetaFact label="文件" value={formatBytes(session.fileSizeBytes)} />
      </dl>
    </header>
  );
}

function MetaFact({ label, value, suffix, title }: { label: string; value: string; suffix?: string; title?: string }) {
  return (
    <div className="session-detail-fact">
      <dt>{label}</dt>
      <dd title={title ?? value}>
        <span className="mica-picker-label">{value}</span>
        {suffix ? <span className="mica-picker-meta session-detail-fact-suffix">· {suffix}</span> : null}
      </dd>
    </div>
  );
}

/** 上下文窗口这类「整数 + 万」的量：1M / 200k，比 1048576 好读。 */
function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

function shortenDir(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 4) return cwd;
  return `…/${parts.slice(-4).join('/')}`;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString();
}

/** 头部那一行只要「什么时候」，日期年份用不到：今天看得懂就够了，完整时间在 title 里。 */
function formatShortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (input: number) => String(input).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatBytes(value: number): string {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 两次读盘的头部是否等价。
 *
 * 轮询每 2 秒一次，绝大多数时候文件根本没变：拿 updatedAt 之外的几个展示字段逐项比，
 * 一致就不 setHeader。cwd 也要比——换项目目录是按会话改的，它不会动 updatedAt。
 */
function sameSessionHeader(previous: ConfigWebSessionDetails, next: ConfigWebSessionDetails): boolean {
  return (
    previous.updatedAt === next.updatedAt &&
    previous.title === next.title &&
    previous.cwd === next.cwd &&
    previous.turnState === next.turnState &&
    previous.messageCount === next.messageCount &&
    previous.usageCount === next.usageCount &&
    previous.fileSizeBytes === next.fileSizeBytes &&
    previous.role === next.role &&
    previous.model === next.model &&
    previous.providerId === next.providerId &&
    previous.contextWindowSize === next.contextWindowSize
  );
}

function presentStatus(turnState: string): { tone: 'default' | 'green' | 'red' | 'blue'; label: string } {
  switch (turnState) {
    case 'running':
      return { tone: 'blue', label: '运行中' };
    case 'completed':
      return { tone: 'green', label: '已完成' };
    case 'aborted':
      return { tone: 'default', label: '已中止' };
    case 'error':
      return { tone: 'red', label: '错误' };
    default:
      return { tone: 'default', label: turnState || '未知' };
  }
}
