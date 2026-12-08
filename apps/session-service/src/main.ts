import { readConfig } from './config.js';
import { createSessionServer } from './http/server.js';
import { ObjectStore } from './storage/index.js';
import { userDatabasePath } from './storage/connection.js';
import { SessionReadWorkerPool } from './storage/read-worker-pool.js';
import { SessionWriteWorker } from './storage/write-worker-pool.js';
import { SessionRepositoryRouter } from './application/repository-router.js';
import { MachineRelayHub } from './http/machine-relay.js';
import {
  WorkerMachineRepository,
  WorkerObjectStore,
  WorkerPluginDataRepository,
  WorkerSettingsRepository,
} from './application/write-worker-adapters.js';

export async function startFromEnvironment() {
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
  const timer = setInterval(maintain, 15 * 60_000);
  timer.unref();
  server.once('close', () => {
    relay.close();
    clearInterval(timer);
    void (async () => {
      await reads.close();
      await writer.close();
    })();
  });
  return server;
}

if (import.meta.main) {
  try {
    const server = await startFromEnvironment();
    const stop = () => server.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error('Session service startup failed:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  }
}
