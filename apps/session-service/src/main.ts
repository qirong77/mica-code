import { readConfig } from './config.js';
import { createSessionServer } from './http/server.js';
import { ObjectStore } from './storage/index.js';
import { userDatabasePath } from './storage/connection.js';
import { SessionReadWorkerPool } from './storage/read-worker-pool.js';
import { SessionWriteWorker } from './storage/write-worker-pool.js';
import { SessionRepositoryRouter } from './application/repository-router.js';
import { MachineRelayHub } from './http/machine-relay.js';
import type { Server } from 'node:http';
import {
  WorkerMachineRepository,
  WorkerObjectStore,
  WorkerPluginDataRepository,
  WorkerSettingsRepository,
  WorkerThreadsRepository,
} from './application/write-worker-adapters.js';

export interface RunningSessionService {
  server: Server;
  shutdown(): Promise<void>;
}

export async function startFromEnvironment(): Promise<RunningSessionService> {
  const config = readConfig();
  const writer = await SessionWriteWorker.open(config.dataRoot, config.userId, {
    onFatal(error) {
      console.error(error.message);
      process.exitCode = 1;
      setImmediate(() => process.exit(1));
    },
  });
  const databasePath = userDatabasePath(config.dataRoot, config.userId);
  const reads = await SessionReadWorkerPool.open(databasePath, config.userId);
  const files = new ObjectStore(config.dataRoot, config.userId);
  const repository = new SessionRepositoryRouter(reads, writer);
  const relay = new MachineRelayHub();
  const server = createSessionServer(
    {
      repository,
      objects: new WorkerObjectStore(files, writer, reads),
    },
    {
      ...config,
      pluginData: new WorkerPluginDataRepository(writer, reads),
      settings: new WorkerSettingsRepository(writer, reads),
      machines: new WorkerMachineRepository(writer, reads),
      threads: new WorkerThreadsRepository(writer, reads),
      relay,
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await reads.close();
    await writer.close();
    throw error;
  }
  const maintain = () =>
    writer.request('maintain').catch(() => console.warn('session-service: object maintenance deferred'));
  void maintain();
  void writer
    .request('reconcileStaleTurns')
    .then((result) => {
      const reconciled = Number((result as { reconciled?: unknown } | undefined)?.reconciled ?? 0);
      if (reconciled > 0) console.warn(`session-service: reconciled ${reconciled} stale running turns`);
    })
    .catch((error) => console.warn('session-service: stale turn reconciliation deferred', error?.message ?? error));
  const timer = setInterval(maintain, 15 * 60_000);
  timer.unref();
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (closing) return closing;
    // Wake relay long-polls before waiting for HTTP connections. Without this,
    // a deploy stop can sit behind a 25-second command poll and look hung.
    relay.close();
    clearInterval(timer);
    closing = new Promise<void>((resolve) => {
      const force = setTimeout(() => server.closeAllConnections(), 5_000);
      force.unref?.();
      server.close(() => {
        clearTimeout(force);
        void Promise.allSettled([reads.close(), writer.close()]).finally(resolve);
      });
      server.closeIdleConnections?.();
    });
    return closing;
  };
  server.once('close', () => void shutdown());
  return { server, shutdown };
}

if (import.meta.main) {
  try {
    const service = await startFromEnvironment();
    const stop = () => {
      void service.shutdown().finally(() => process.exit(0));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error('Session service startup failed:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  }
}
