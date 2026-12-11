import { ServiceError, invalid, type MachineRegistration, type MachineRepository } from './ports.js';

export async function registerMachine(
  repository: MachineRepository,
  body: Record<string, unknown>,
): Promise<MachineRegistration> {
  const { machineId } = body;
  if (typeof machineId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(machineId)) {
    throw invalid('Invalid machineId');
  }

  const machineName = typeof body.machineName === 'string' ? body.machineName.trim() : '';
  const nameKey = machineName.normalize('NFKC').trim().toLowerCase();
  if (!nameKey || machineName.length > 100 || nameKey.length > 100 || /[\p{Cc}\p{Cs}]/u.test(machineName)) {
    throw invalid('machineName must be a non-empty name of at most 100 characters without control characters');
  }

  const previousIds = Array.isArray(body.previousIds)
    ? [...new Set(
        body.previousIds
          .filter((value): value is string => typeof value === 'string')
          .map((value) => value.trim().toLowerCase())
          .filter((value) => value !== machineId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)),
      )].slice(0, 32)
    : [];
  const registered = await repository.register({ machineId, machineName, previousIds }, nameKey);
  if (!registered) throw new ServiceError(409, 'machine_name_conflict', 'Machine name is already in use');
  return registered;
}
