import { AccountObjects } from './application/account-objects.js';
import { readConfig } from './config.js';
import { createSessionServer } from './http/server.js';
import { StorageRepositoryAdapter } from './application/storage-adapter.js';
import { openUserDatabase, ObjectStore } from './storage/index.js';
import { SessionReadWorkerPool } from './storage/read-worker-pool.js';

export async function startFromEnvironment() {
  const config = readConfig();
  const database = await openUserDatabase(config.dataRoot, config.userId);
  const reads = await SessionReadWorkerPool.open(database.path, config.userId);
  const files = new AccountObjects(database.sessions, new ObjectStore(config.dataRoot, config.userId));
  const server = createSessionServer(
    {
      repository: new StorageRepositoryAdapter(database.sessions, files, reads),
      objects: files,
    },
    { ...config, pluginData: database.pluginData, settings: database.settings, machines: database.machines },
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
    database.close();
    throw error;
  }
  const maintain = () => files.maintain().catch(() => console.warn('session-service: object maintenance deferred'));
  void maintain();
  const timer = setInterval(maintain, 15 * 60_000);
  timer.unref();
  server.once('close', () => {
    clearInterval(timer);
    void files.exclusive(async () => {
      await reads.close();
      database.close();
    });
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
