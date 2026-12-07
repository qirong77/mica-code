import type { Database } from 'bun:sqlite';
import type { MachineRegistration, MachineRepository } from '../application/ports.js';

/** The database is already scoped to a single account. */
export class SqliteMachineRepository implements MachineRepository {
  constructor(private readonly db: Database) {}

  register(machine: MachineRegistration, nameKey: string): MachineRegistration | null {
    const { machineId, machineName, runtimeUrl } = machine;
    return this.db.transaction(() => {
      const owner = this.db
        .query<{ machine_id: string }, [string]>('SELECT machine_id FROM machines WHERE name_key = ?')
        .get(nameKey);
      if (owner && owner.machine_id !== machineId) return null;

      this.db.query(`INSERT INTO machines (machine_id, machine_name, name_key, runtime_url) VALUES (?, ?, ?, ?)
        ON CONFLICT(machine_id) DO UPDATE SET
          machine_name = excluded.machine_name,
          name_key = excluded.name_key,
          runtime_url = COALESCE(excluded.runtime_url, machines.runtime_url)
        WHERE machines.machine_name <> excluded.machine_name
          OR machines.name_key <> excluded.name_key
          OR (excluded.runtime_url IS NOT NULL AND machines.runtime_url IS NOT excluded.runtime_url)`)
        .run(machineId, machineName, nameKey, runtimeUrl ?? null);
      const stored = this.db
        .query<{ machineId: string; machineName: string; runtimeUrl: string | null }, [string]>(
          'SELECT machine_id AS machineId, machine_name AS machineName, runtime_url AS runtimeUrl FROM machines WHERE machine_id = ?',
        )
        .get(machineId);
      if (!stored) throw new Error('Registered machine disappeared during transaction');
      return {
        machineId: stored.machineId,
        machineName: stored.machineName,
        ...(stored.runtimeUrl ? { runtimeUrl: stored.runtimeUrl } : {}),
      };
    }).immediate();
  }

  /** 该账号下已登记的机器，按名字排序；设置页用它画下拉列表。 */
  list(): MachineRegistration[] {
    return this.db
      .query<{ machineId: string; machineName: string; runtimeUrl: string | null }, []>(
        'SELECT machine_id AS machineId, machine_name AS machineName, runtime_url AS runtimeUrl FROM machines ORDER BY name_key',
      )
      .all()
      .map(({ machineId, machineName, runtimeUrl }) => ({
        machineId,
        machineName,
        ...(runtimeUrl ? { runtimeUrl } : {}),
      }));
  }
}
