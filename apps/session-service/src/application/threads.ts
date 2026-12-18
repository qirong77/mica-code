import { ServiceError, invalid, type ThreadDocument, type ThreadsRepository } from './ports.js';

export const MAX_THREAD_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_THREAD_FILE_PATH = 200;
export const MAX_THREAD_FILES = 4000;

/** Thread id: same shape as the on-disk folder name. Decoded from the URL segment first. */
export function threadId(segment: string): string {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    throw invalid('Invalid thread id');
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || id.includes('..')) throw invalid('Invalid thread id');
  return id;
}

function threadPath(value: unknown): string {
  if (typeof value !== 'string') throw invalid('thread file path must be a string');
  if (!value || value.length > MAX_THREAD_FILE_PATH) throw invalid('Invalid thread file path');
  if (value.startsWith('/') || value.includes('\\') || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw invalid('Invalid thread file path');
  }
  return value;
}

/** Validate the `document` field: version 1 + a bounded map of relative text file paths. */
export function readThreadDocument(input: unknown): ThreadDocument {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('thread document must be an object');
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== 'version' && key !== 'files')) {
    throw invalid('Unexpected thread document field');
  }
  if (raw.version !== 1) throw invalid('thread document version must be 1');
  if (!raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) {
    throw invalid('thread document files must be an object');
  }
  const entries = Object.entries(raw.files as Record<string, unknown>);
  if (entries.length > MAX_THREAD_FILES) throw invalid('Too many thread files');
  const files: Record<string, string> = {};
  for (const [path, value] of entries) {
    if (typeof value !== 'string') throw invalid(`thread file ${path} must be a string`);
    files[threadPath(path)] = value;
  }
  const document: ThreadDocument = { version: 1, files };
  if (Buffer.byteLength(JSON.stringify(document)) > MAX_THREAD_DOCUMENT_BYTES) {
    throw new ServiceError(422, 'payload_too_large', `Thread document exceeds ${MAX_THREAD_DOCUMENT_BYTES} bytes`);
  }
  return document;
}

export function expectedRevisionOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid('expectedRevision must be a non-negative integer');
  }
  return value;
}

export function putThread(
  repository: ThreadsRepository,
  id: string,
  body: Record<string, unknown>,
): Promise<unknown> | unknown {
  if (!Object.hasOwn(body, 'document')) throw invalid('document is required');
  if (Object.keys(body).some((key) => key !== 'document' && key !== 'expectedRevision')) {
    throw invalid('Unexpected thread field');
  }
  return repository.putThread(id, readThreadDocument(body.document), expectedRevisionOf(body.expectedRevision));
}

export async function getThread(repository: ThreadsRepository, id: string) {
  const thread = await repository.getThread(id);
  if (!thread) throw new ServiceError(404, 'not_found', `Thread ${id} does not exist`, { entity: 'thread', id });
  return thread;
}
