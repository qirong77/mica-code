import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Pencil, Play, Plus, RotateCcw, Trash2, Zap } from 'lucide-react';
import { Alert, Button, Empty, Input, Switch, Tag } from '@mica-config-ui/web';
import {
  addAutomation,
  createAutomation,
  deleteAutomation,
  emptyAutomationData,
  normalizeAutomationData,
  recordAutomationRun,
  updateAutomation,
} from './model.ts';
import './desktop.css';

export const card = { width: 430 };

const SUGGESTIONS = [
  {
    name: '检查当前改动',
    prompt: '检查当前工作区的未提交改动，按风险分组说明：做了什么、可能的问题、建议的下一步。只读分析，不要修改文件。',
  },
  {
    name: '整理本轮上下文',
    prompt: '把当前会话已经完成的工作整理成一份短结论：完成项、仍待处理、验证证据，以及下一步最值得做的一件事。',
  },
  {
    name: '生成交接摘要',
    prompt: '为下一位接手的人写一份交接摘要，包含背景、当前状态、关键文件、已知限制和推荐的启动动作。不要泛泛而谈。',
  },
];

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function timeLabel(value) {
  if (!value) return '还未运行';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '还未运行';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? `今天 ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : date.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
}

function sessionHint(api) {
  const sessionId = api.session?.sessionId?.();
  if (!sessionId) return '先发送一条消息，才能运行到当前会话';
  return `当前会话 · ${sessionId.slice(-12)}`;
}

function shortPrompt(prompt) {
  const oneLine = prompt.replace(/\s+/g, ' ').trim();
  return oneLine.length > 92 ? `${oneLine.slice(0, 92)}…` : oneLine;
}

function newEditor() {
  return { id: null, name: '', prompt: '' };
}

/**
 * A compact, deliberately explicit automation library. It stores only reusable prompts;
 * execution still goes through the normal session queue, so the card never creates a
 * second model path or runs work in the background without a click.
 */
export default function AutomationCard({ api, onClose }) {
  const [data, setData] = useState(() => emptyAutomationData());
  const [version, setVersion] = useState(null);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [editor, setEditor] = useState(null);
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const deleteTimer = useRef(null);
  const mounted = useRef(true);

  const load = useCallback(
    async ({ quiet = false } = {}) => {
      if (!quiet) setStatus('loading');
      setError('');
      try {
        const result = await api.readData();
        const next = normalizeAutomationData(result?.value);
        if (!mounted.current) return;
        setData(next);
        setVersion(result?.version ?? null);
        setStatus('ready');
      } catch (loadError) {
        if (!mounted.current) return;
        if (!quiet) setStatus('error');
        setError(errorText(loadError));
      }
    },
    [api],
  );

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
    };
  }, [load]);

  // Another window may edit the library. This is intentionally slow: the menu is a
  // short-lived surface, and no background poll should keep a hidden card alive.
  useEffect(() => {
    if (status !== 'ready') return undefined;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load({ quiet: true });
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [load, status]);

  const persist = useCallback(
    async (next) => {
      setSaving(true);
      setError('');
      try {
        const result = await api.writeData(next, { expectedVersion: version });
        if (result?.ok === false || result?.conflict) {
          await load();
          throw new Error('自动化已在另一处更新，请重新检查后再保存');
        }
        if (mounted.current) {
          setData(next);
          setVersion(result?.version ?? version);
        }
        return true;
      } catch (saveError) {
        if (mounted.current) setError(errorText(saveError));
        return false;
      } finally {
        if (mounted.current) setSaving(false);
      }
    },
    [api, load, version],
  );

  const saveEditor = useCallback(async () => {
    if (!editor) return;
    try {
      const next = editor.id
        ? updateAutomation(data, editor.id, { name: editor.name, prompt: editor.prompt })
        : addAutomation(data, createAutomation({ name: editor.name, prompt: editor.prompt }));
      if (await persist(next)) setEditor(null);
    } catch (saveError) {
      setError(errorText(saveError));
    }
  }, [data, editor, persist]);

  const addSuggestion = useCallback(
    async (suggestion) => {
      try {
        const next = addAutomation(data, createAutomation(suggestion));
        await persist(next);
      } catch (addError) {
        setError(errorText(addError));
      }
    },
    [data, persist],
  );

  const toggle = useCallback(
    async (automation) => {
      const next = updateAutomation(data, automation.id, { enabled: !automation.enabled });
      await persist(next);
    },
    [data, persist],
  );

  const remove = useCallback(
    async (automation) => {
      if (confirmDeleteId !== automation.id) {
        setConfirmDeleteId(automation.id);
        if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
        deleteTimer.current = window.setTimeout(() => setConfirmDeleteId(null), 3000);
        return;
      }
      setConfirmDeleteId(null);
      await persist(deleteAutomation(data, automation.id));
    },
    [confirmDeleteId, data, persist],
  );

  const run = useCallback(
    async (automation) => {
      const sessionId = api.session?.sessionId?.();
      const cwd = api.session?.cwd?.() || undefined;
      if (!sessionId || !api.sessions?.send) {
        setError('当前还没有已保存的会话，请先发送一条消息');
        return;
      }
      setRunningId(automation.id);
      setError('');
      try {
        await api.sessions.send({ sessionId, cwd, prompt: automation.prompt });
        const next = recordAutomationRun(data, automation.id, 'sent', '已发送到当前会话');
        await persist(next);
      } catch (runError) {
        const message = errorText(runError);
        try {
          await persist(recordAutomationRun(data, automation.id, 'error', message));
        } catch {
          // Keep the original execution error visible if recording the failed run also fails.
        }
        setError(message);
      } finally {
        if (mounted.current) setRunningId(null);
      }
    },
    [api, data, persist],
  );

  const enabledCount = useMemo(() => data.automations.filter((item) => item.enabled).length, [data]);
  const currentSession = Boolean(api.session?.sessionId?.());

  return (
    <div className="automation-card">
      <div className="automation-card-header">
        <div className="automation-card-title-wrap">
          <span className="automation-card-icon" aria-hidden="true">
            <Zap size={15} />
          </span>
          <div className="min-w-0">
            <h2>自动化</h2>
            <p>把重复指令变成一次点击</p>
          </div>
        </div>
        <Button
          size="compact"
          variant="accent"
          icon={<Plus size={13} />}
          disabled={saving || status !== 'ready'}
          onClick={() => setEditor(newEditor())}
        >
          新建
        </Button>
      </div>

      <div className={`automation-session ${currentSession ? 'is-ready' : 'is-empty'}`}>
        <span className="automation-session-dot" aria-hidden="true" />
        <span className="min-w-0 truncate" title={sessionHint(api)}>
          {sessionHint(api)}
        </span>
        <span className="automation-session-count">{enabledCount} 条启用</span>
      </div>

      {editor && (
        <div className="automation-editor">
          <div className="automation-section-head">
            <strong>{editor.id ? '编辑自动化' : '新建自动化'}</strong>
            <span>保存后可在当前会话中一键运行</span>
          </div>
          <label className="automation-field">
            <span>名称</span>
            <Input
              autoFocus
              value={editor.name}
              maxLength={64}
              placeholder="例如：检查当前改动"
              onChange={(value) => setEditor((current) => ({ ...current, name: value }))}
            />
          </label>
          <label className="automation-field">
            <span>指令</span>
            <Input.TextArea
              value={editor.prompt}
              maxLength={8000}
              autoSize={{ minRows: 3, maxRows: 7 }}
              placeholder="写下要交给 Mica 的完整指令…"
              onChange={(value) => setEditor((current) => ({ ...current, prompt: value }))}
            />
          </label>
          <div className="automation-editor-actions">
            <Button size="compact" variant="ghost" disabled={saving} onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button size="compact" variant="accent" loading={saving} onClick={() => void saveEditor()}>
              <Check size={13} /> 保存
            </Button>
          </div>
        </div>
      )}

      {status === 'loading' && (
        <div className="automation-loading">
          <RotateCcw size={13} className="automation-spin" /> 正在读取自动化…
        </div>
      )}
      {status === 'error' && (
        <div className="automation-error-block">
          <Alert message={error || '读取自动化失败'} />
          <Button size="compact" variant="ghost" icon={<RotateCcw size={13} />} onClick={() => void load()}>
            重试
          </Button>
        </div>
      )}
      {error && status === 'ready' && <Alert message={error} />}

      {status === 'ready' && data.automations.length === 0 && !editor && (
        <div className="automation-empty">
          <Empty title="还没有自动化" description="先从一个常用流程开始，之后可以随时编辑。" />
          <div className="automation-suggestions">
            {SUGGESTIONS.map((suggestion) => (
              <button
                key={suggestion.name}
                type="button"
                className="automation-suggestion"
                onClick={() => void addSuggestion(suggestion)}
              >
                <span className="min-w-0">
                  <strong>{suggestion.name}</strong>
                  <span>{shortPrompt(suggestion.prompt)}</span>
                </span>
                <Plus size={13} aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      )}

      {status === 'ready' && data.automations.length > 0 && (
        <div className="automation-list" aria-label="自动化列表">
          {data.automations.map((automation) => (
            <div className={`automation-row ${automation.enabled ? '' : 'is-disabled'}`} key={automation.id}>
              <div className="automation-row-main">
                <div className="automation-row-title">
                  <span className="automation-status-dot" aria-hidden="true" />
                  <strong title={automation.name}>{automation.name}</strong>
                  {!automation.enabled && <Tag>已暂停</Tag>}
                </div>
                <p title={automation.prompt}>{shortPrompt(automation.prompt)}</p>
                <span className="automation-row-meta">
                  {automation.runCount ? `运行 ${automation.runCount} 次 · ` : ''}
                  {timeLabel(automation.lastRunAt)}
                </span>
              </div>
              <div className="automation-row-actions">
                <Switch
                  checked={automation.enabled}
                  label={`${automation.name}：${automation.enabled ? '已启用' : '已暂停'}`}
                  disabled={saving || runningId === automation.id}
                  onChange={() => void toggle(automation)}
                />
                <Button
                  size="compact"
                  variant="accent"
                  icon={<Play size={12} />}
                  loading={runningId === automation.id}
                  disabled={!automation.enabled || !currentSession || saving}
                  title={currentSession ? '发送到当前会话' : '先发送一条消息建立会话'}
                  onClick={() => void run(automation)}
                >
                  运行
                </Button>
                <Button
                  size="compact"
                  variant="ghost"
                  icon={<Pencil size={12} />}
                  title="编辑"
                  disabled={saving || runningId === automation.id}
                  onClick={() => setEditor({ id: automation.id, name: automation.name, prompt: automation.prompt })}
                />
                <Button
                  size="compact"
                  variant="danger-ghost"
                  icon={confirmDeleteId === automation.id ? <Check size={12} /> : <Trash2 size={12} />}
                  title={confirmDeleteId === automation.id ? '再次点击确认删除' : '删除'}
                  disabled={saving || runningId === automation.id}
                  onClick={() => void remove(automation)}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="automation-card-footer">
        <span>运行会作为正常消息发送，不会在后台偷偷执行。</span>
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </div>
    </div>
  );
}
