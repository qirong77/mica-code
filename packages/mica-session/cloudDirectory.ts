/** A complete first page can be kept in memory on a single cloud connection.
 * A paged listing has no stable base, so continue normal pagination in that case. */
type Row = { id: string; updatedAt: number; running?: boolean };
type Page = {
  sessions: Row[];
  nextCursor?: string | null;
  version?: string;
  delta?: boolean;
  baseVersion?: string;
  removed?: string[];
  runningIds?: string[];
};

export function createCloudDirectory(fetchPage: (since?: string) => Promise<Page>) {
  let baseline: Page | undefined;
  let pending: Promise<Page> | undefined;

  async function refresh(): Promise<Page> {
    const previous = baseline;
    const page = await fetchPage(previous?.version);
    if (!Array.isArray(page?.sessions)) throw new Error('Invalid cloud session list');
    if (!page.delta) {
      baseline = page.version && !page.nextCursor && page.sessions.length < 5000 ? page : undefined;
      return page;
    }
    if (!previous || !page.version || page.baseVersion !== previous.version || page.nextCursor ||
        !Array.isArray(page.removed) || !Array.isArray(page.runningIds) ||
        page.sessions.some((row) => !row?.id || !Number.isFinite(row.updatedAt))) {
      baseline = undefined;
      throw new Error('Invalid cloud session list delta');
    }
    const running = new Set(page.runningIds);
    if (!page.sessions.length && !page.removed.length &&
        previous.sessions.every((row) => (row.running === true) === running.has(row.id))) {
      baseline = { ...previous, version: page.version };
      return baseline;
    }
    const index = new Map(previous.sessions.map((row) => [row.id, row]));
    for (const id of page.removed) index.delete(id);
    for (const row of page.sessions) index.set(row.id, row);
    if (index.size >= 5000) {
      baseline = undefined;
      return fetchPage();
    }
    const sessions = [...index.values()].map((row) => {
      if (running.has(row.id)) return row.running ? row : { ...row, running: true };
      if (!row.running) return row;
      const { running: _running, ...rest } = row;
      return rest;
    });
    sessions.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    baseline = { sessions, version: page.version, nextCursor: null };
    return baseline;
  }

  return () => (pending ??= refresh().finally(() => { pending = undefined; }));
}
