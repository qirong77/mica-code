import { setTimeout as delay } from 'node:timers/promises';

const CHUNK = 256 * 1024;
const RANGE = 1024 * 1024;
const ATTEMPTS = 6;

export type StoreConfig = { url: string; token: string; namespace: string };

export function readStoreConfig(env: NodeJS.ProcessEnv): StoreConfig | undefined {
  const { MICA_SYNC_STORE_URL: url, MICA_SYNC_STORE_TOKEN: token, MICA_SYNC_STORE_NAMESPACE: namespace } = env;
  const mode = env.MICA_SYNC_STORAGE;
  if (mode !== undefined && mode !== 'file' && mode !== 'store')
    throw new Error('MICA_SYNC_STORAGE must be file or store');
  if (mode !== 'store' && [url, token, namespace].every((v) => v === undefined)) return;
  if (mode === 'file') throw new Error('MICA_SYNC_STORAGE=file conflicts with Store configuration');
  if (!url || !URL.canParse(url)) throw new Error('MICA_SYNC_STORE_URL must be an HTTP(S) origin');
  const origin = storeOrigin(url);
  if (!token || !/^[\x21-\x7e]+$/.test(token))
    throw new Error('MICA_SYNC_STORE_TOKEN must contain a gateway bearer token');
  if (!namespace || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(namespace) || namespace.endsWith('-'))
    throw new Error('Invalid MICA_SYNC_STORE_NAMESPACE');
  return { url: origin, token, namespace };
}

function storeOrigin(url: string) {
  const base = new URL(url);
  if (
    !(
      base.protocol === 'https:' ||
      (base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
    ) ||
    base.pathname !== '/' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error(
      'MICA_SYNC_STORE_URL requires HTTPS (loopback HTTP for local gateways) and an origin without /store-api',
    );
  }
  return base.origin;
}

export class StorageError extends Error {
  readonly status = 503;
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

async function retry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof StorageError && !error.retryable) throw error;
      if (attempt >= ATTEMPTS) throw new StorageError('Store request could not be verified or completed');
      await delay(500 * 2 ** (attempt - 1));
    }
  }
}

export function createStoreClient(config: StoreConfig) {
  const base = `${storeOrigin(config.url)}/store-api/${config.namespace}`;
  async function request(path: string, init: RequestInit = {}) {
    const response = await fetch(`${base}${path}`, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${config.token}`, 'Accept-Encoding': 'identity', ...init.headers },
    });
    if (response.ok || response.status === 416) return response;
    const error = (await response.json().catch(() => ({}))) as { code?: string };
    if (response.status === 404 && error.code === 'not_found' && !init.method) return response;
    throw new StorageError(
      `Store HTTP ${response.status} (${error.code ?? 'invalid response'})`,
      response.status >= 500,
    );
  }

  // A ranged GET gives both size and bytes in one round trip. GET also carries
  // the error code distinguishing a missing key from an undeclared namespace.
  async function* ranges(key: string) {
    const path = `/${key}`;
    let total = 0,
      offset = 0,
      etag: string | null = null;
    do {
      const end = (offset ? Math.min(total, offset + RANGE) : RANGE) - 1;
      const part = await retry(async () => {
        const response = await request(path, { headers: { Range: `bytes=${offset}-${end}` } });
        if (response.status === 404 && !offset) return null;
        if (!offset && response.status === 200 && response.headers.get('content-length') === '0') {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (!bytes.length) return { bytes, size: 0, tag: response.headers.get('etag') };
        }
        if (response.status === 416 && !offset) {
          await response.body?.cancel();
          const head = await request(path, { method: 'HEAD' });
          if (head.status === 200 && head.headers.get('content-length') === '0')
            return { bytes: Buffer.alloc(0), size: 0, tag: head.headers.get('etag') };
        }
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
        const size = Number(match?.[3]);
        const last = Math.min(end, size - 1);
        const tag = response.headers.get('etag');
        if (
          response.status !== 206 ||
          !match ||
          !Number.isSafeInteger(size) ||
          size <= offset ||
          Number(match[1]) !== offset ||
          Number(match[2]) !== last ||
          !tag ||
          (offset && (size !== total || tag !== etag))
        ) {
          await response.body?.cancel();
          throw new StorageError('Invalid Store range or object changed during read', true);
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length !== last - offset + 1) throw new StorageError('Incomplete Store range', true);
        return { bytes, size, tag };
      });
      if (!part) return;
      yield { bytes: part.bytes, offset, total: part.size };
      total = part.size;
      etag = part.tag;
      offset += part.bytes.length;
    } while (offset < total);
  }

  async function read(key: string): Promise<Buffer | null> {
    let result: Buffer | null = null;
    for await (const { bytes, total, offset } of ranges(key)) {
      if (total === bytes.length) return bytes;
      result ??= Buffer.allocUnsafe(total);
      bytes.copy(result, offset);
    }
    return result;
  }

  async function matches(key: string, expected: Buffer) {
    let received = 0;
    for await (const { bytes, total, offset } of ranges(key)) {
      if (total !== expected.length || !bytes.equals(expected.subarray(offset, offset + bytes.length))) return false;
      received += bytes.length;
    }
    return received === expected.length;
  }

  async function remove(key: string) {
    await retry(async () => {
      const response = await request(`/${key}`, { method: 'DELETE' });
      if (response.status !== 204) throw new StorageError('Invalid Store delete receipt');
    });
  }

  async function write(key: string, bytes: Buffer) {
    const chunked = bytes.length > CHUNK;
    async function put(offset: number) {
      const end = Math.min(offset + CHUNK, bytes.length);
      const final = end === bytes.length;
      const response = await request(`/${key}`, {
        method: 'PUT',
        body: new Uint8Array(bytes.buffer, bytes.byteOffset + offset, end - offset) as Uint8Array<ArrayBuffer>,
        headers: {
          'Content-Type': 'application/octet-stream',
          ...(chunked
            ? {
                'X-Chunk-Offset': String(offset),
                'X-Total-Size': String(bytes.length),
              }
            : {}),
        },
      });
      const receipt = await response.json();
      if (
        receipt.key !== key ||
        (final
          ? ![200, 201].includes(response.status) ||
            receipt.size !== bytes.length ||
            !receipt.etag ||
            (chunked && receipt.complete !== true)
          : response.status !== 202 ||
            receipt.received !== end ||
            receipt.total !== bytes.length ||
            receipt.complete !== false)
      ) {
        throw new StorageError('Invalid Store write receipt', true);
      }
    }
    if (!chunked) return retry(() => put(0));

    // The agent reuses <key>.partial and does not truncate it. A failed older,
    // longer upload must never leave a tail on a shorter replacement.
    const finalOffset = Math.floor((bytes.length - 1) / CHUNK) * CHUNK;
    await retry(async () => {
      await remove(`${key}.partial`);
      let next = 0;
      let failed = false;
      async function worker() {
        while (!failed && next < finalOffset) {
          const off = next;
          next += CHUNK;
          try {
            await retry(() => put(off));
          } catch (error) {
            failed = true;
            throw error;
          }
        }
      }
      const results = await Promise.allSettled(Array.from({ length: Math.min(4, finalOffset / CHUNK) }, worker));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      // A lost final ACK may mean rename already succeeded. Replaying only the
      // last slice would publish a sparse file. Verify first, then restart all slices.
      try {
        await put(finalOffset);
      } catch (error) {
        if (error instanceof StorageError && !error.retryable) throw error;
      }
      if (!(await matches(key, bytes))) throw new StorageError('Store object failed read-back verification', true);
    });
  }

  async function list(prefix: string) {
    const keys: string[] = [];
    let cursor = '';
    do {
      const query = new URLSearchParams({ prefix, cursor, limit: '200' });
      const page = await retry(async () => (await request(`?${query}`)).json());
      if (
        !Array.isArray(page.objects) ||
        typeof page.nextCursor !== 'string' ||
        (page.nextCursor && page.nextCursor <= cursor)
      ) {
        throw new StorageError('Invalid Store listing');
      }
      for (const item of page.objects) {
        if (typeof item?.key !== 'string' || !item.key.startsWith(prefix))
          throw new StorageError('Invalid Store listing key');
        keys.push(item.key);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return keys;
  }
  // A missing object has a typed not_found response only in a registered,
  // reachable namespace. This exercises bearer auth without listing the tree.
  const checkNamespace = async () => {
    await read('_mica_health_probe');
  };
  return { read, write, remove, list, checkNamespace };
}

export type StoreClient = ReturnType<typeof createStoreClient>;
