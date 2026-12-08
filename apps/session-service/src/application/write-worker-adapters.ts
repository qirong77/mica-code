import type {
  MachineRegistration,
  MachineRepository,
  ObjectStore,
  SettingRecord,
  SettingsRepository,
  StoredObject,
} from './ports.js'
import type { PluginDataRecord, PluginDataRepository } from '../storage/plugin-data.js'
import type { ObjectStore as FileObjectStore } from '../storage/object-store.js'
import type { SessionWriteWorker } from '../storage/write-worker-pool.js'
import type { SessionReadRepository } from './read-repository.js'

export class WorkerSettingsRepository implements SettingsRepository {
  constructor(
    private readonly writer: SessionWriteWorker,
    private readonly reads: SessionReadRepository,
  ) {}

  getSetting(key: string): Promise<SettingRecord> {
    return this.reads.getSetting?.(key) ?? (this.writer.request('settings.get', key) as Promise<SettingRecord>)
  }

  putSetting(key: string, value: unknown, expectedRevision?: number): Promise<SettingRecord> {
    return this.writer.request('settings.put', key, value, expectedRevision) as Promise<SettingRecord>
  }
}

export class WorkerMachineRepository implements MachineRepository {
  constructor(
    private readonly writer: SessionWriteWorker,
    private readonly reads: SessionReadRepository,
  ) {}

  register(machine: MachineRegistration, nameKey: string): Promise<MachineRegistration | null> {
    return this.writer.request('machines.register', machine, nameKey) as Promise<MachineRegistration | null>
  }

  list(): Promise<MachineRegistration[]> {
    return this.reads.listMachines?.() ?? (this.writer.request('machines.list') as Promise<MachineRegistration[]>)
  }
}

export class WorkerPluginDataRepository implements PluginDataRepository {
  constructor(
    private readonly writer: SessionWriteWorker,
    private readonly reads: SessionReadRepository,
  ) {}

  get(sessionId: string, pluginId: string, kind: 'state' | 'overrides'): Promise<PluginDataRecord> {
    return this.reads.getPluginData?.(sessionId, pluginId, kind) ??
      (this.writer.request('pluginData.get', sessionId, pluginId, kind) as Promise<PluginDataRecord>)
  }

  put(
    sessionId: string,
    pluginId: string,
    kind: 'state' | 'overrides',
    value: unknown,
    expectedVersion: number,
  ): Promise<PluginDataRecord> {
    return this.writer.request(
      'pluginData.put',
      sessionId,
      pluginId,
      kind,
      value,
      expectedVersion,
    ) as Promise<PluginDataRecord>
  }
}

/** Content-addressed file I/O stays async on the HTTP process; the writer owns all ref state. */
export class WorkerObjectStore implements ObjectStore {
  constructor(
    private readonly files: FileObjectStore,
    private readonly writer: SessionWriteWorker,
    private readonly reads: SessionReadRepository,
  ) {}

  async put(data: Uint8Array, _metadata?: { mimeType?: string; operationId?: string }): Promise<StoredObject> {
    const stored = await this.files.put(data)
    // Upload completion must not queue behind a large checkpoint. The writer
    // sees this message before the follow-up checkpoint from the same client;
    // a crash can at worst leave an orphan for the periodic collector.
    void this.writer
      .request('object.forgetRetired', stored.hash)
      .catch((error) => console.warn('session-service: deferred object revive', error?.message ?? error))
    return { ...stored }
  }

  async get(hash: string): Promise<Uint8Array | null> {
    if ((await this.reads.objectState(hash)) !== 'live') return null
    return this.files.get(hash)
  }
}
