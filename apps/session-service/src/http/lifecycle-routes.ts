import { invalid, type LifecycleRepository } from '../application/ports.js';
import { sessionId, usageSource } from '../application/lifecycle-input.js';

type Body = Record<string, unknown>;
type Query = { cursor?: string; limit?: number };
type Result = { status: number; data: unknown };

export async function lifecycleRoute(
  repo: LifecycleRepository,
  method: string,
  path: string,
  session: { id: string; action?: string } | undefined,
  parseBody: () => Promise<Body>,
  parsePage: () => Query,
  params: () => URLSearchParams,
): Promise<Result | undefined> {
  if (path === '/v1/usage') {
    if (method === 'POST')
      return { status: 200, data: await repo.recordAccountUsage(await parseBody()) };
    if (method === 'GET') {
      const query = params();
      const scope = query.get('sessionId');
      const standalone = query.get('standalone');
      const source = query.get('source');
      if (standalone !== null && (standalone !== 'true' || scope !== null))
        throw invalid('Use either standalone=true or sessionId');
      return { status: 200, data: await repo.listAccountUsage({
        ...parsePage(),
        sessionId: scope === null ? standalone === null ? undefined : null : sessionId(scope),
        source: source === null ? undefined : usageSource(source),
      }) };
    }
  }
  if (!session) return;
  if (method === 'POST' && session.action === 'fork')
    return { status: 201, data: await repo.forkSession(sessionId(session.id), await parseBody()) };
  if (method === 'PATCH' && session.action === undefined)
    return { status: 200, data: await repo.patchSession(sessionId(session.id), await parseBody()) };
  if (method === 'DELETE' && session.action === undefined)
    return { status: 200, data: await repo.deleteSession(sessionId(session.id), await parseBody()) };
}
