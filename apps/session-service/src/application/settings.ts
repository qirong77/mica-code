import { invalid, type SettingsRepository } from './ports.js';

export function settingKey(segment: string): string {
  let key: string;
  try {
    key = decodeURIComponent(segment);
  } catch {
    throw invalid('Invalid setting key');
  }
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(key)) throw invalid('Invalid setting key');
  return key;
}

export async function putSetting(
  repository: SettingsRepository,
  key: string,
  body: Record<string, unknown>,
) {
  if (!Object.hasOwn(body, 'value')) throw invalid('value is required');
  if (Object.keys(body).some((field) => field !== 'value' && field !== 'expectedRevision'))
    throw invalid('Unexpected settings field');
  const expected = body.expectedRevision;
  if (expected !== undefined && (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0))
    throw invalid('expectedRevision must be a non-negative integer');
  return await repository.putSetting(key, body.value, expected);
}
