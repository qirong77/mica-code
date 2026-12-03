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
