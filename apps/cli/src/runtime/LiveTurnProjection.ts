import type { LiveActivity, SessionTurnLease } from '@packages/mica-session/index.js';
import type { AgentRuntime, AgentRuntimeEvents } from '../agent/AgentRuntime.js';
import type { SessionController } from '../session/SessionController.js';

// Leave room for JSON escaping (up to six bytes per UTF-16 unit), metadata and IDs.
const MAX_TEXT = 48 * 1024;
const MAX_REASONING = 1536;
const MAX_ROWS = 20;
const INTERVAL = 250;
type Reasoning = Extract<LiveActivity, { kind: 'reasoning' }> & { confirmed: string };
type Row = Reasoning | (Extract<LiveActivity, { kind: 'tool' }> & { callId?: string });
type Attempt = { text: string; truncated: boolean; rows: Row[] };

// Snapshots at attempt boundaries share immutable rows; tool payloads never enter this state.
export class LiveTurnProjection {
  private state: Attempt = { text: '', truncated: false, rows: [] };
  private attempt = this.state;
  private baseRevision = 0;
  private savedRevision = 0;
  private finalTextInHistory = false;
  private serial = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly stopObserving: () => void;

  constructor(
    private lease: SessionTurnLease,
    private agent: AgentRuntime,
    controller: SessionController,
  ) {
    this.stopObserving = controller.observeTurnSaves(lease.sessionId, (revision, includesConversation) => {
      if (this.savedRevision === revision) return;
      this.savedRevision = revision;
      if (includesConversation && this.finalTextInHistory) this.checkpoint(true);
      this.schedule();
    });
    const events = agent.events;
    events.on('textAttemptStart', this.startAttempt);
    events.on('textRollback', this.rollback);
    events.on('thinkingCheckpoint', this.confirmThinking);
    events.on('thinkingRollback', this.rollbackThinking);
    events.on('thinkingReset', this.resetThinking);
    events.on('toolCall', this.call);
    events.on('toolResult', this.result);
    this.schedule();
  }

  // Text and thinking are delivered by the host's existing rollback-capable consumer.
  // Adding an unregistered listener (or a wildcard) here would change provider retries.
  text = (chunk: string): void => {
    if (!chunk) return;
    const length = this.state.text.length + chunk.length;
    // Drop a little extra when full, avoiding a whole-tail copy for every token.
    const text =
      length > MAX_TEXT
        ? (this.state.text + chunk.slice(-MAX_TEXT)).slice(-Math.floor(MAX_TEXT * 0.9))
        : this.state.text + chunk;
    this.state = { ...this.state, text, truncated: this.state.truncated || length > MAX_TEXT };
    this.schedule();
  };

  thinking = (chunk: string): void => {
    if (!chunk) return;
    const rows = this.state.rows;
    const last = rows.at(-1);
    if (last?.kind === 'reasoning') {
      this.replaceRows([
        ...rows.slice(0, -1),
        { ...last, text: (last.text + chunk.slice(-MAX_REASONING)).slice(-MAX_REASONING) },
      ]);
    } else {
      this.append({
        kind: 'reasoning',
        id: `r${++this.serial}`,
        at: Date.now(),
        text: chunk.slice(-MAX_REASONING),
        confirmed: '',
      });
    }
  };

  private startAttempt = (): void => {
    this.attempt = this.state;
  };
  // onRetry invokes this too: legacy output sinks may disable the runtime text rollback event.
  rollback = (): void => {
    if (this.state === this.attempt) return;
    this.state = this.attempt;
    this.schedule();
  };

  // turn:beforePersist / turn:abort may save a notice before terminal finalization. Once
  // the host has merged the final response, a conversation save includes that text too.
  finalResponseInHistory(): void {
    this.finalTextInHistory = true;
  }

  checkpoint(saved: boolean): void {
    if (saved) {
      if (this.baseRevision !== this.savedRevision || this.state.text) this.schedule();
      this.baseRevision = this.savedRevision;
      this.state = { ...this.state, text: '', truncated: false };
    }
    // Whether or not disk accepted this iteration, future retries start *after* it.
    this.attempt = this.state;
  }

  private replaceRows(rows: Row[]): void {
    this.state = { ...this.state, rows };
    this.schedule();
  }

  private append(row: Row): void {
    this.replaceRows([...this.state.rows, row].slice(-MAX_ROWS));
  }

  private confirmThinking = (): void => {
    this.state = {
      ...this.state,
      rows: this.state.rows.map((row) => (row.kind === 'reasoning' ? { ...row, confirmed: row.text } : row)),
    };
  };

  private discardThinking(reset: boolean): void {
    const clean = (state: Attempt): Attempt => ({
      ...state,
      rows: state.rows.flatMap((row): Row[] => {
        if (row.kind === 'tool') return [row];
        return !reset && row.confirmed ? [{ ...row, text: row.confirmed }] : [];
      }),
    });
    if (!this.state.rows.some((row) => row.kind === 'reasoning' && (reset || row.text !== row.confirmed))) {
      this.attempt = clean(this.attempt);
      return;
    }
    this.state = clean(this.state);
    this.attempt = clean(this.attempt);
    this.schedule();
  }

  private rollbackThinking = (): void => {
    this.discardThinking(false);
  };
  private resetThinking = (): void => {
    this.discardThinking(true);
  };

  private call = ({ id, name }: AgentRuntimeEvents['toolCall']): void => {
    this.append({
      kind: 'tool',
      id: `t${++this.serial}`,
      name: name.slice(0, 120),
      callId: id?.slice(0, 160),
      status: 'running',
      at: Date.now(),
    });
  };

  private result = ({ id, name, result }: AgentRuntimeEvents['toolResult']): void => {
    const index = this.state.rows.findIndex(
      (row) =>
        row.kind === 'tool' &&
        row.status === 'running' &&
        (id ? row.callId === id.slice(0, 160) : row.name === name.slice(0, 120)),
    );
    const row = this.state.rows[index];
    if (row?.kind !== 'tool') return;
    const rows = [...this.state.rows];
    rows[index] = {
      ...row,
      status: result.startsWith('工具执行失败:') ? 'error' : 'completed',
      finishedAt: Date.now(),
    };
    this.replaceRows(rows);
  };

  private schedule(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const { text, truncated, rows } = this.state;
      const activity: LiveActivity[] = rows.map((row) =>
        row.kind === 'reasoning'
          ? { kind: row.kind, id: row.id, text: row.text, at: row.at }
          : { kind: row.kind, id: row.id, name: row.name, at: row.at, status: row.status, finishedAt: row.finishedAt },
      );
      this.lease.publishLive({
        text,
        ...(truncated ? { textTruncated: true } : {}),
        activity,
        baseRevision: this.baseRevision,
        savedRevision: this.savedRevision,
      });
    }, INTERVAL);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.stopObserving();
    const events = this.agent.events;
    events.off('textAttemptStart', this.startAttempt);
    events.off('textRollback', this.rollback);
    events.off('thinkingCheckpoint', this.confirmThinking);
    events.off('thinkingRollback', this.rollbackThinking);
    events.off('thinkingReset', this.resetThinking);
    events.off('toolCall', this.call);
    events.off('toolResult', this.result);
  }
}
