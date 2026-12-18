import { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { userDatabasePath } from './connection.js';
import {
  rollbackFtsSchema,
  rollbackMachineAliasesSchema,
  rollbackSessionOriginSchema,
  rollbackThreadsSchema,
} from './schema.js';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dataRoot = resolve(argument('data-root') ?? process.env.DATA_ROOT ?? './data');
const userId = argument('user-id') ?? process.env.USER_ID ?? 'default-user';
const target = Number(argument('target') ?? 11);
if (target !== 11 && target !== 12 && target !== 13 && target !== 14 && target !== 15)
  throw new Error('Schema rollback target must be 11, 12, 13, 14 or 15');
const databasePath = userDatabasePath(dataRoot, userId);
const database = new Database(databasePath, { strict: true });

try {
  if (target === 15) {
    rollbackThreadsSchema(database, 15);
  } else if (target === 14) {
    rollbackSessionOriginSchema(database, 14);
  } else if (target === 13) {
    rollbackMachineAliasesSchema(database, 13);
  }
  const result =
    target === 13 || target === 14 || target === 15
      ? { drained: 0 }
      : rollbackFtsSchema(database, target);
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      database: databasePath,
      toVersion: target,
      drained: result.drained,
    })}\n`,
  );
} catch (error) {
  process.stderr.write(
    `Session schema rollback failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  database.close();
}
