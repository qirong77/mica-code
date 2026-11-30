import { renameSync, rmSync, writeFileSync } from 'node:fs';

export type LiveActivity =
  | { id: string; kind: 'reasoning'; text: string; at: number }
  | {
      id: string;
      kind: 'tool';
      name: string;
      status: 'running' | 'completed' | 'error';
      at: number;
      finishedAt?: number;
    };

/** Display only. Never include provider payloads, tool arguments/results, or prompts. */
export type LiveTurnDisplay = {
  baseRevision: number;
  savedRevision: number;
  text: string;
  textTruncated?: true;
  activity: LiveActivity[];
};

/** Called only by the lease owner. Atomic replacement keeps readers off partial JSON. */
export function writeLiveTurn(
  path: string,
  sessionId: string,
  token: string,
  sequence: number,
  display: LiveTurnDisplay,
): boolean {
  const tempPath = `${path}.${token}.tmp`;
  try {
    const json = JSON.stringify({ ...display, version: 1, sessionId, token, sequence });
    if (Buffer.byteLength(json) > 512 * 1024) return false;
    writeFileSync(tempPath, json, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(tempPath, path);
    return true;
  } catch {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      /* best effort */
    }
    return false;
  }
}
