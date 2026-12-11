import type { Database } from 'bun:sqlite';
import type { MachineRegistration, MachineRepository } from '../application/ports.js';

/** The database is already scoped to a single account. */
export class SqliteMachineRepository implements MachineRepository {
  constructor(private readonly db: Database) {}

  register(machine: MachineRegistration, nameKey: string): MachineRegistration | null {
    const { machineId, machineName } = machine;
    return this.db.transaction(() => {
      const owner = this.db
        .query<{ machine_id: string }, [string]>('SELECT machine_id FROM machines WHERE name_key = ?')
        .get(nameKey);
      if (owner && owner.machine_id !== machineId) return null;

      this.db.query(`INSERT INTO machines (machine_id, machine_name, name_key, previous_ids_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(machine_id) DO UPDATE SET
          machine_name = excluded.machine_name,
          name_key = excluded.name_key,
          previous_ids_json = excluded.previous_ids_json
        WHERE machines.machine_name <> excluded.machine_name
          OR machines.name_key <> excluded.name_key
          OR machines.previous_ids_json <> excluded.previous_ids_json`)
        .run(machineId, machineName, nameKey, JSON.stringify(machine.previousIds));
      const stored = this.db
        .query<{ machineId: string; machineName: string; previousIds: string }, [string]>(
          `SELECT machine_id AS machineId, machine_name AS machineName,
                  previous_ids_json AS previousIds
             FROM machines WHERE machine_id = ?`,
        )
        .get(machineId);
      if (!stored) throw new Error('Registered machine disappeared during transaction');
      return { ...stored, previousIds: JSON.parse(stored.previousIds) as string[] };
    }).immediate();
  }

  /** 该账号下已登记的机器，按名字排序；设置页用它画下拉列表。 */
  list(): MachineRegistration[] {
    return this.db
      .query<{ machineId: string; machineName: string; previousIds: string }, []>(
        `SELECT machine_id AS machineId, machine_name AS machineName,
                previous_ids_json AS previousIds
           FROM machines ORDER BY name_key`,
      )
      .all()
      .map(({ machineId, machineName, previousIds }) => ({
        machineId,
        machineName,
        previousIds: JSON.parse(previousIds) as string[],
      }));
  }
}
