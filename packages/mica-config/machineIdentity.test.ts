import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  machineSelfIds,
  normalizeMachineIdentityId,
  readMachineIdentity,
  readMachineSelfIds,
  writeMachineIdentity,
} from './machineIdentity.js';

const OLD = '7a0a9f76-5994-4357-8ebb-cfd7ead1cb43';
const CURRENT = 'a1ab0763-c41d-40a0-ad63-a498123f2234';
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function homeFile() {
  const home = mkdtempSync(join(tmpdir(), 'mica-identity-'));
  homes.push(home);
  return join(home, 'machine.json');
}

describe('machine identity history', () => {
  it('keeps retired ids so a machine still recognizes its own old work', () => {
    const path = homeFile();
    writeFileSync(
      path,
      JSON.stringify({ version: 1, id: CURRENT, name: 'Mac', createdAt: '2026-11-29T17:17:41.032Z', previousIds: [OLD] }),
    );
    expect(readMachineSelfIds(path)).toEqual([CURRENT, OLD]);
    expect(readMachineIdentity(path)?.previousIds).toEqual([OLD]);
  });

  it('drops unusable history entries instead of rejecting the whole identity', () => {
    const path = homeFile();
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        id: CURRENT,
        name: 'Mac',
        createdAt: '2026-11-29T17:17:41.032Z',
        previousIds: [OLD, 'not-a-machine', CURRENT.toUpperCase()],
      }),
    );
    expect(readMachineIdentity(path)?.previousIds).toEqual([OLD]);
  });

  it('records the previous id when the identity is rewritten with a new id', () => {
    const path = homeFile();
    writeMachineIdentity({ id: CURRENT, name: 'Mac' }, path);
    writeMachineIdentity({ id: OLD, name: 'Mac' }, path);
    expect(JSON.parse(readFileSync(path, 'utf8')).previousIds).toEqual([CURRENT]);
    expect(machineSelfIds(readMachineIdentity(path))).toEqual([OLD, CURRENT]);
  });

  it('normalizes ids case- and whitespace-insensitively', () => {
    expect(normalizeMachineIdentityId(` ${CURRENT.toUpperCase()} `)).toBe(CURRENT);
    expect(normalizeMachineIdentityId('nope')).toBeNull();
  });
});
