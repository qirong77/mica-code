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

  let runtimeUrl: string | undefined;
  if (body.runtimeUrl !== undefined) {
    if (typeof body.runtimeUrl !== 'string' || body.runtimeUrl.length > 2048) {
      throw invalid('runtimeUrl must be an HTTP(S) URL');
    }
    const raw = body.runtimeUrl.trim();
    if (raw) {
      try {
        const parsed = new URL(raw);
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.pathname !== '/' ||
          parsed.search ||
          parsed.hash
        ) {
          throw new Error();
        }
        runtimeUrl = parsed.origin;
      } catch {
        throw invalid('runtimeUrl must be an HTTP(S) origin without credentials, query, or fragment');
      }
    }
  }

  const registered = await repository.register(
    { machineId, machineName, ...(runtimeUrl !== undefined ? { runtimeUrl } : {}) },
    nameKey,
  );
  if (!registered) throw new ServiceError(409, 'machine_name_conflict', 'Machine name is already in use');
  return registered;
}
