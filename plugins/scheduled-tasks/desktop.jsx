import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  Check,
  CircleStop,
  Clock3,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  TimerReset,
  Trash2,
} from 'lucide-react';
import { Alert, Button, DateField, Empty, Input, Modal, Segmented, SelectMenu, Switch, Tag } from '@mica-config-ui/web';
import './desktop.css';

const WEEKDAYS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
];
const WEEKDAY_LABEL = Object.fromEntries(WEEKDAYS.map((day) => [day.value, day.label]));
const KIND_OPTIONS = [
  { value: 'once', label: '一次' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
];
const VIEW_OPTIONS = [
  { value: 'tasks', label: '任务' },
  { value: 'history', label: '运行记录' },
];
const STATUS_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'running', label: '运行中' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'skipped', label: '已跳过' },
  { value: 'aborted', label: '已停止' },
];
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const EMPTY = {
  tasks: [],
  runs: [],
  now: Date.now(),
  today: '',
  timeZone: undefined,
  available: false,
  owner: false,
};

const blankSchedule = () => ({ kind: 'daily', time: '09:00' });
const initialDraft = (cwd = '') => ({
  name: '',
  prompt: '',
  cwd,
  schedule: blankSchedule(),
  enabled: true,
});
const errorText = (error) => (error instanceof Error ? error.message : String(error));

function pad(value) {
  return String(value).padStart(2, '0');
}
function localDate() {
  const date = new Date();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function formatTime(value, zone) {
  if (value == null) return '—';
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(
      new Date(value),
    );
  } catch {
    return new Date(value).toLocaleString();
  }
}
function relativeTime(value, now) {
  if (value == null) return '';
  const minutes = Math.round((value - now) / 60_000);
  if (minutes <= 0) return '即将执行';
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时后`;
  return `${Math.round(hours / 24)} 天后`;
}
function formatSchedule(schedule) {
  if (schedule.kind === 'once') return `${schedule.date} ${schedule.time}`;
  if (schedule.kind === 'weekly') {
    const days = schedule.weekdays.map((day) => `周${WEEKDAY_LABEL[day]}`).join('、');
    return `${days} ${schedule.time}`;
  }
  if (schedule.kind === 'monthly') return `每月 ${schedule.day} 日 ${schedule.time}`;
  return `每天 ${schedule.time}`;
}
function basename(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}
function runStatus(status) {
  return (
    { running: '运行中', completed: '完成', failed: '失败', aborted: '已停止', skipped: '已跳过' }[status] || status
  );
}
function runTone(status) {
  if (status === 'completed') return 'green';
  if (status === 'running') return 'blue';
  if (status === 'failed') return 'red';
  if (status === 'aborted') return 'amber';
  return 'default';
}

function TaskEditor({ api, task, cwds, today, onClose, onSaved }) {
  const [draft, setDraft] = useState(() =>
    task
      ? {
          name: task.name,
          prompt: task.prompt,
          cwd: task.cwd,
          schedule: task.schedule,
          enabled: task.state === 'active',
        }
      : initialDraft(cwds[0] || ''),
  );
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setDraft((old) => ({ ...old, [key]: value }));
  const updateSchedule = (value) => set('schedule', { ...draft.schedule, ...value });
  const timeValid = TIME_PATTERN.test(draft.schedule.time || '');
  const dateValid = draft.schedule.kind !== 'once' || /^\d{4}-\d{2}-\d{2}$/.test(draft.schedule.date || '');
  const dayValid =
    draft.schedule.kind !== 'monthly' ||
    (Number.isInteger(draft.schedule.day) && draft.schedule.day >= 1 && draft.schedule.day <= 31);

  useEffect(() => {
    if (!timeValid || !dateValid || !dayValid) {
      setPreview(null);
      setPreviewError(
        !timeValid ? '时间格式为 24 小时制 HH:mm' : !dateValid ? '请选择执行日期' : '每月日期须为 1 至 31',
      );
      return undefined;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void api.launcher
        .request('preview', { id: task?.id, schedule: draft.schedule })
        .then((result) => {
          if (!alive) return;
          setPreview(result);
          setPreviewError('');
        })
        .catch((caught) => {
          if (!alive) return;
          setPreview(null);
          setPreviewError(errorText(caught));
        });
    }, 220);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [api, draft.schedule, task?.id, timeValid, dateValid, dayValid]);

  const save = async () => {
    if (!draft.name.trim() || !draft.prompt.trim() || !draft.cwd.trim()) {
      setError('请填写名称、指令和工作目录');
      return;
    }
    if (!timeValid) {
      setError('执行时间须为 24 小时制 HH:mm');
      return;
    }
    if (!dateValid) {
      setError('请选择有效的执行日期');
      return;
    }
    if (!dayValid) {
      setError('每月日期须为 1 至 31 的整数');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await api.launcher.request('save', {
        id: task?.id,
        revision: task?.revision,
        name: draft.name.trim(),
        prompt: draft.prompt,
        cwd: draft.cwd.trim(),
        schedule: draft.schedule,
        ...(!task ? { enabled: draft.enabled } : {}),
      });
      onSaved(result);
    } catch (caught) {
      setError(errorText(caught));
      setSaving(false);
    }
  };

  return (
    <Modal title={task ? '编辑定时任务' : '新建定时任务'} onClose={onClose} wide>
      <div className="scheduled-modal-body">
        <label>
          <span>任务名称</span>
          <Input
            autoFocus
            value={draft.name}
            maxLength={64}
            placeholder="例如：整理本周项目进展"
            onChange={(value) => set('name', value)}
          />
        </label>
        <label>
          <span>
            交给 Mica 的指令
            <small className="scheduled-count">{draft.prompt.length} / 8000</small>
          </span>
          <Input.TextArea
            value={draft.prompt}
            maxLength={8000}
            autoSize={{ minRows: 5, maxRows: 9 }}
            placeholder="说明要完成的工作、验收标准和注意事项。到点后会以一条新会话发出这段内容。"
            onChange={(value) => set('prompt', value)}
          />
        </label>
        <label>
          <span>工作目录</span>
          <Input value={draft.cwd} placeholder="/Users/me/Projects/my-app" onChange={(value) => set('cwd', value)} />
        </label>
        {cwds.length > 0 && (
          <div className="scheduled-workspaces">
            <span>最近用过的目录</span>
            {cwds.map((cwd) => (
              <Button key={cwd} variant="ghost" size="compact" title={cwd} onClick={() => set('cwd', cwd)}>
                {basename(cwd)}
              </Button>
            ))}
          </div>
        )}
        <div className="scheduled-form-grid">
          <label>
            <span>重复方式</span>
            <Segmented
              value={draft.schedule.kind}
              options={KIND_OPTIONS}
              ariaLabel="重复方式"
              onChange={(value) => {
                const time = draft.schedule.time || '09:00';
                if (value === 'once') set('schedule', { kind: value, date: task?.schedule.date || localDate(), time });
                else if (value === 'weekly')
                  set('schedule', {
                    kind: value,
                    time,
                    weekdays: task?.schedule.weekdays || [1],
                  });
                else if (value === 'monthly')
                  set('schedule', {
                    kind: value,
                    time,
                    day: task?.schedule.day || 1,
                  });
                else set('schedule', { kind: value, time });
              }}
            />
          </label>
          <label>
            <span>时间（24 小时）</span>
            <Input
              value={draft.schedule.time || ''}
              maxLength={5}
              placeholder="09:00"
              status={timeValid ? undefined : 'error'}
              onChange={(value) => updateSchedule({ time: value })}
            />
          </label>
        </div>
        {draft.schedule.kind === 'once' && (
          <label>
            <span>执行日期</span>
            <DateField
              value={draft.schedule.date || ''}
              min={today || localDate()}
              ariaLabel="执行日期"
              invalid={!dateValid}
              onChange={(value) => updateSchedule({ date: value })}
            />
          </label>
        )}
        {draft.schedule.kind === 'weekly' && (
          <div>
            <span className="scheduled-label">星期</span>
            <div className="scheduled-weekdays">
              {WEEKDAYS.map((day) => {
                const selected = draft.schedule.weekdays.includes(day.value);
                return (
                  <Button
                    key={day.value}
                    size="compact"
                    variant={selected ? 'primary' : 'ghost'}
                    pressed={selected}
                    onClick={() =>
                      updateSchedule({
                        weekdays: selected
                          ? draft.schedule.weekdays.filter((item) => item !== day.value)
                          : [...draft.schedule.weekdays, day.value],
                      })
                    }
                  >
                    {day.label}
                  </Button>
                );
              })}
            </div>
          </div>
        )}
        {draft.schedule.kind === 'monthly' && (
          <label>
            <span>每月几号（1–31，遇短月取月末）</span>
            <Input
              value={draft.schedule.day == null ? '' : String(draft.schedule.day)}
              maxLength={2}
              placeholder="1"
              status={dayValid ? undefined : 'error'}
              onChange={(value) => {
                const digits = value.replace(/\D/g, '').slice(0, 2);
                updateSchedule({ day: digits ? Number(digits) : null });
              }}
            />
          </label>
        )}
        <div className={`scheduled-preview${preview?.nextRunAt == null ? ' is-warning' : ''}`}>
          <CalendarClock size={15} />
          <span>
            {previewError
              ? previewError
              : preview
                ? preview.nextRunAt == null
                  ? '这个时间已经过去，保存前请调整。'
                  : `下一次执行：${formatTime(preview.nextRunAt, preview.timeZone)}（${preview.timeZone}）`
                : '正在计算下一次执行时间…'}
          </span>
        </div>
        {!task && (
          <div className="scheduled-enable">
            <Switch label="保存后启用任务" checked={draft.enabled} onChange={(checked) => set('enabled', checked)} />
            <span>保存后启用任务</span>
          </div>
        )}
        {error && <Alert message={error} />}
      </div>
      <div className="scheduled-modal-actions">
        <Button onClick={onClose} disabled={saving}>
          取消
        </Button>
        <Button variant="accent" loading={saving} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </Modal>
  );
}

function TaskRow({ task, running, zone, now, canRun, onEdit, onToggle, onRun, onStop, onRemove }) {
  const next =
    task.state === 'finished' ? '已完成' : task.state === 'paused' ? '已暂停' : formatTime(task.nextRunAt, zone);
  return (
    <article className={`scheduled-task-row${running ? ' is-running' : ''}`}>
      <div className="scheduled-task-main">
        <div className="scheduled-task-title">
          <strong title={task.name}>{task.name}</strong>
          {running ? (
            <Tag tone="blue" dot>
              运行中
            </Tag>
          ) : (
            <Tag tone={task.state === 'active' ? 'green' : 'default'}>
              {task.state === 'active' ? '启用' : task.state === 'finished' ? '已完成' : '暂停'}
            </Tag>
          )}
        </div>
        <p title={task.prompt}>{task.prompt}</p>
        <div className="scheduled-task-meta">
          <span>
            <Clock3 size={13} />
            {formatSchedule(task.schedule)}
          </span>
          <span className="scheduled-mono" title={task.cwd}>
            {task.cwd}
          </span>
        </div>
      </div>
      <div className="scheduled-task-next">
        <small>{running ? '本次开始于' : task.state === 'active' ? '下次执行' : '计划'}</small>
        <b>{running ? formatTime(running.startedAt, zone) : next}</b>
        {!running && task.state === 'active' && task.nextRunAt != null && (
          <small className="scheduled-relative">{relativeTime(task.nextRunAt, now)}</small>
        )}
      </div>
      <div className="scheduled-task-actions">
        {task.state === 'finished' ? (
          <span className="scheduled-finished">一次性任务</span>
        ) : (
          <Switch
            checked={task.state === 'active'}
            label={`${task.name} 启用`}
            onChange={(checked) => void onToggle(task, checked)}
          />
        )}
        {running ? (
          <Button variant="danger-ghost" icon={<CircleStop size={14} />} onClick={() => void onStop(task)}>
            停止
          </Button>
        ) : (
          <Button
            variant="ghost"
            icon={<Play size={14} />}
            disabled={!canRun}
            title={canRun ? '立即运行一次，不改变计划时间' : '当前没有执行权'}
            onClick={() => void onRun(task)}
          >
            运行
          </Button>
        )}
        <Button variant="ghost" icon={<Pencil size={14} />} onClick={() => onEdit(task)}>
          编辑
        </Button>
        <Button
          variant="danger-ghost"
          icon={<Trash2 size={14} />}
          disabled={Boolean(running)}
          title={running ? '运行中的任务不能删除' : '删除任务'}
          onClick={() => void onRemove(task)}
        >
          删除
        </Button>
      </div>
    </article>
  );
}

export default function ScheduledTasksPage({ api }) {
  const [data, setData] = useState(EMPTY);
  const [view, setView] = useState('tasks');
  const [confirmation, setConfirmation] = useState(null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [taskFilter, setTaskFilter] = useState('all');
  const [editor, setEditor] = useState(null);
  const [cwds, setCwds] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const requestVersion = useRef(0);

  const apply = useCallback((value) => {
    if (!value || !Array.isArray(value.tasks) || !Array.isArray(value.runs)) return false;
    setData(value);
    return true;
  }, []);

  const load = useCallback(
    async (quiet = false) => {
      const version = ++requestVersion.current;
      if (!quiet) setLoading(true);
      try {
        const result = await api.launcher.request('list');
        if (version !== requestVersion.current) return;
        apply(result);
        setError('');
      } catch (caught) {
        if (!quiet) setError(errorText(caught));
      } finally {
        if (version === requestVersion.current) setLoading(false);
      }
    },
    [api, apply],
  );

  useEffect(() => {
    void load();
    void api.launcher
      .request('cwdSuggestions')
      .then((result) => {
        if (Array.isArray(result?.cwds)) setCwds(result.cwds);
      })
      .catch(() => {});
  }, [api, load]);

  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void load(true);
    };
    const timer = window.setInterval(tick, 5000);
    const visible = () => {
      if (!document.hidden) void load(true);
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [load]);

  const action = async (name, input) => {
    requestVersion.current += 1;
    setError('');
    try {
      const result = await api.launcher.request(name, input);
      if (!apply(result)) await load(true);
      return result;
    } catch (caught) {
      setError(errorText(caught));
      return null;
    }
  };

  const openSession = (sessionId) => {
    const opened = api.sessions?.open?.(sessionId);
    if (!opened) setError('当前窗口不能打开会话；请在 Mica 桌面应用里查看这条运行记录。');
  };

  const confirmAction = async () => {
    if (!confirmation) return;
    const { kind, task } = confirmation;
    setConfirmation(null);
    if (kind === 'clear') await action('clearRuns');
    else await action(kind, { id: task.id, revision: task.revision });
  };

  const runningByTask = useMemo(() => {
    const map = new Map();
    for (const run of data.runs) if (run.status === 'running') map.set(run.taskId, run);
    return map;
  }, [data.runs]);

  const runs = useMemo(
    () =>
      data.runs.filter(
        (run) =>
          (taskFilter === 'all' || run.taskId === taskFilter) &&
          (statusFilter === 'all' || run.status === statusFilter),
      ),
    [data.runs, statusFilter, taskFilter],
  );

  const taskOptions = useMemo(() => {
    const names = new Map(data.tasks.map((task) => [task.id, task.name]));
    for (const run of data.runs) if (!names.has(run.taskId)) names.set(run.taskId, run.taskName);
    return [{ value: 'all', label: '所有任务' }, ...[...names].map(([value, label]) => ({ value, label }))];
  }, [data.runs, data.tasks]);

  const enabled = data.tasks.filter((task) => task.state === 'active').length;
  const canRun = data.available && data.owner;
  const hasHistory = data.runs.some((run) => run.status !== 'running');

  return (
    <main className="scheduled-page">
      <header className="scheduled-header">
        <div>
          <div className="scheduled-eyebrow">
            <TimerReset size={15} /> SCHEDULE
          </div>
          <h1>定时任务</h1>
          <p>到点让 Mica 在指定目录开一条新会话执行；错过的计划不会补跑。</p>
        </div>
        <div className="scheduled-header-actions">
          <Button variant="ghost" icon={<RefreshCw size={14} />} onClick={() => void load()} disabled={loading}>
            刷新
          </Button>
          <Button
            variant="accent"
            icon={<Plus size={14} />}
            disabled={data.tasks.length >= 24}
            title={data.tasks.length >= 24 ? '最多保存 24 条定时任务' : '新建定时任务'}
            onClick={() => setEditor({ task: null })}
          >
            新建任务
          </Button>
        </div>
      </header>

      <div className="scheduled-toolbar">
        <Segmented value={view} options={VIEW_OPTIONS} onChange={setView} />
        <span className="scheduled-toolbar-note">
          {data.tasks.length > 0 ? `${data.tasks.length} 个任务 · ${enabled} 个启用` : '还没有任务'}
          {data.timeZone ? ` · 按 ${data.timeZone} 计算` : ''}
        </span>
      </div>

      {error && <Alert message={error} />}
      {!data.available && !loading && (
        <div className="scheduled-callout">
          <Clock3 size={18} />
          <div>
            <strong>定时执行还没有就绪</strong>
            <span>
              {data.owner
                ? '当前桌面运行时不支持后台会话；任务可以查看和编辑，但不能运行。'
                : '定时执行只在 Mica 桌面应用运行时生效。任务仍保存在本机，桌面端启动后会继续。'}
            </span>
          </div>
        </div>
      )}

      {view === 'tasks' ? (
        <section className="scheduled-list" aria-busy={loading}>
          {data.tasks.length === 0 && !loading ? (
            <Empty
              title="还没有定时任务"
              description="创建一个任务，让 Mica 在你指定的时间开始工作。"
              hint="执行时会新开一条会话，结果可以回到运行记录里查看。"
            >
              <Button variant="accent" icon={<Plus size={14} />} onClick={() => setEditor({ task: null })}>
                新建任务
              </Button>
            </Empty>
          ) : (
            data.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                running={runningByTask.get(task.id) || null}
                zone={task.timeZone || data.timeZone}
                now={data.now}
                canRun={canRun}
                onEdit={(item) => setEditor({ task: item })}
                onToggle={(item, checked) =>
                  void action('toggle', { id: item.id, revision: item.revision, enabled: checked })
                }
                onRun={(item) => setConfirmation({ kind: 'run', task: item })}
                onStop={(item) => void action('stop', { runId: item.runningRunId })}
                onRemove={(item) => setConfirmation({ kind: 'remove', task: item })}
              />
            ))
          )}
        </section>
      ) : (
        <section className="scheduled-history" aria-busy={loading}>
          <div className="scheduled-history-filters">
            <SelectMenu value={taskFilter} options={taskOptions} ariaLabel="按任务筛选" onChange={setTaskFilter} />
            <SelectMenu
              value={statusFilter}
              options={STATUS_OPTIONS}
              ariaLabel="按状态筛选"
              onChange={setStatusFilter}
            />
            <span className="scheduled-history-count">{runs.length} 条记录</span>
            {hasHistory && (
              <Button variant="ghost" onClick={() => setConfirmation({ kind: 'clear' })}>
                清空历史
              </Button>
            )}
          </div>
          {runs.length === 0 ? (
            <Empty
              title="暂无运行记录"
              description="任务执行后，结果、原因和对应的会话会显示在这里。"
              hint="每次执行只保留最近 80 条记录。"
            />
          ) : (
            <div className="scheduled-runs">
              {runs.map((run) => (
                <div className="scheduled-run" key={run.id}>
                  <div className={`scheduled-run-icon is-${run.status}`}>
                    {run.status === 'completed' ? (
                      <Check size={15} />
                    ) : run.status === 'running' ? (
                      <Clock3 size={15} />
                    ) : (
                      <CircleStop size={15} />
                    )}
                  </div>
                  <div className="scheduled-run-content">
                    <div>
                      <strong>{run.taskName}</strong>
                      <Tag tone={runTone(run.status)}>{runStatus(run.status)}</Tag>
                      <span>{run.trigger === 'manual' ? '手动运行' : '计划运行'}</span>
                    </div>
                    <p>{run.message || (run.status === 'running' ? '正在执行…' : '无附加说明')}</p>
                    <small>
                      {formatTime(run.startedAt, data.timeZone)}
                      {run.dueAt ? ` · 计划 ${formatTime(run.dueAt, data.timeZone)}` : ''}
                    </small>
                  </div>
                  <div className="scheduled-run-actions">
                    {run.status === 'running' ? (
                      <Button
                        variant="danger-ghost"
                        icon={<CircleStop size={14} />}
                        onClick={() => void action('stop', { runId: run.id })}
                      >
                        停止
                      </Button>
                    ) : (
                      run.sessionId && (
                        <Button variant="ghost" onClick={() => openSession(run.sessionId)}>
                          查看会话
                        </Button>
                      )
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {editor && (
        <TaskEditor
          api={api}
          task={editor.task}
          cwds={cwds}
          today={data.today}
          onClose={() => setEditor(null)}
          onSaved={(result) => {
            setEditor(null);
            if (!apply(result)) void load();
          }}
        />
      )}

      {confirmation && (
        <Modal title={confirmationTitle(confirmation)} onClose={() => setConfirmation(null)}>
          <div className="scheduled-confirm">
            <p>{confirmationText(confirmation)}</p>
            <div className="scheduled-modal-actions">
              <Button onClick={() => setConfirmation(null)}>取消</Button>
              <Button variant={confirmation.kind === 'run' ? 'accent' : 'danger'} onClick={() => void confirmAction()}>
                {confirmation.kind === 'remove' ? '确认删除' : confirmation.kind === 'clear' ? '清空记录' : '立即运行'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </main>
  );
}

function confirmationTitle({ kind }) {
  if (kind === 'remove') return '删除定时任务';
  if (kind === 'clear') return '清空运行记录';
  return '立即运行任务';
}

function confirmationText({ kind, task }) {
  if (kind === 'remove') return `确定删除“${task.name}”？运行记录会保留，已经产生的会话不会删除。`;
  if (kind === 'clear') return '清空所有已结束的运行记录？正在运行的记录会保留，对应的会话不会删除。';
  return `立即运行“${task.name}”？这一次不会改变原来的计划时间。`;
}
