import { createFileTransport, type PushDocumentBody, type PushResult, type SyncClientOptions } from './client.js';
import { openDocument, sealDocument, sha256Hex } from './crypto.js';
import type { SyncChange, SyncDocumentRecord } from './types.js';

// Fixed AES-GCM envelope: 12-byte nonce, 16-byte authentication tag, then ciphertext.
const OVERHEAD = 28;
function pack(bytes: Buffer, key: Buffer, aad: string) {
  const sealed = sealDocument(bytes, key, aad);
  return Buffer.concat([sealed.iv, sealed.tag, sealed.ciphertext].map((s) => Buffer.from(s, 'base64')));
}
function unpack(bytes: Buffer, key: Buffer, aad: string) {
  if (bytes.length < OVERHEAD) throw new Error('加密文档封装过短');
  return openDocument({ algorithm: 'aes-256-gcm', iv: bytes.subarray(0, 12).toString('base64'),
    tag: bytes.subarray(12, OVERHEAD).toString('base64'), ciphertext: bytes.subarray(OVERHEAD).toString('base64') }, key, aad);
}

type Revision = Pick<SyncChange, 'key' | 'kind' | 'updatedAt' | 'machineId' | 'version'> & { deleted?: boolean };
const aad = (r: Revision) => JSON.stringify(['mica-file-v3', r.key, r.kind, r.version, r.machineId, r.updatedAt, !!r.deleted]);

/** The engine sees logical hashes/bytes. The store hashes, splits and confirms only transport bytes.
 * The feed proof encrypts the logical SHA-256 (32 zero bytes for a tombstone), authenticated to the
 * exact revision and transport hash. A forged feed entry must not acknowledge or delete a local file.
 */
export function createSealedSyncClient(options: SyncClientOptions & { encryptionKey: Buffer }) {
  const key = options.encryptionKey;
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('加密文件同步需要本机 AES-256 密钥');
  const wire = createFileTransport(options, 'v3');

  function header<T extends Revision & { hash: string; proof?: string }>(record: T) {
    const { proof, ...rest } = record;
    if (record.deleted) {
      const size = (record as T & { size?: number }).size;
      if (record.hash !== '' || (size !== undefined && size !== 0)) throw new Error('文档墓碑校验失败');
      return { ...rest, hash: '' };
    }
    if (typeof proof !== 'string' || !/^[A-Za-z0-9+/]{80}$/.test(proof)) throw new Error('缺少加密文件版本凭据');
    const digest = unpack(Buffer.from(proof, 'base64'), key, `${aad(record)}:digest:${record.hash}`);
    if (record.deleted && (record.hash !== '' || !digest.equals(Buffer.alloc(32)))) throw new Error('文档墓碑校验失败');
    return { ...rest, hash: record.deleted ? '' : digest.toString('hex') };
  }

  function logicalRecord(record: SyncDocumentRecord) {
    const meta = header(record);
    if (record.deleted) {
      if (record.size || record.content !== undefined) throw new Error('墓碑不能包含正文');
      return meta;
    }
    if (!Number.isSafeInteger(record.size) || record.size < OVERHEAD) throw new Error('加密文件大小无效');
    return { ...meta, size: record.size - OVERHEAD };
  }

  async function send(body: PushDocumentBody, deleted: boolean, partBytes?: number): Promise<PushResult> {
    // Allow-list metadata; even callers passing content to delete must never put it on the wire.
    const { key: documentKey, kind, updatedAt, machineId, baseVersion } = body;
    const common = { key: documentKey, kind, updatedAt, machineId, baseVersion };
    const context = aad({ ...common, version: baseVersion + 1, deleted });
    let transport: Buffer | undefined;
    if (deleted) {
      if (body.content !== undefined || body.size !== 0 || body.hash !== '') throw new Error('无效的删除请求');
    } else {
      if (typeof body.content !== 'string') throw new Error('缺少文档正文');
      const bytes = Buffer.from(body.content, 'base64');
      if (bytes.length !== body.size || sha256Hex(bytes) !== body.hash) throw new Error('文档逻辑校验失败');
      transport = pack(bytes, key, `${context}:body`);
    }
    const hash = transport ? sha256Hex(transport) : '';
    const proof = pack(deleted ? Buffer.alloc(32) : Buffer.from(body.hash, 'hex'), key, `${context}:digest:${hash}`).toString('base64');
    const input = { ...common, hash, size: transport?.length ?? 0,
      ...(transport ? { content: transport.toString('base64'), proof } : { deleted: true }) };
    const result = partBytes === undefined ? await wire.pushDocument(input) : await wire.pushDocumentChunked(input, partBytes);
    if (result.ok) {
      if (result.hash !== hash || result.version !== baseVersion + 1) throw new Error('加密文件写入回执无效');
      return { ...result, hash: body.hash };
    }
    if (result.conflict !== true || (result.current && result.current.key !== documentKey)) throw new Error('加密文件冲突回执无效');
    return { ...result, current: result.current && logicalRecord(result.current) };
  }

  return {
    handshake: wire.handshake,
    status: wire.status,
    verifyPassword: (service?: 'sync' | 'workspace' | 'combined') => wire.verifyPassword(service, true),
    pushDocument: (body: PushDocumentBody) => send(body, body.deleted === true),
    pushDocumentChunked: (body: PushDocumentBody, partBytes?: number) => send(body, body.deleted === true, partBytes),
    deleteDocument: (body: PushDocumentBody) => send(body, true),
    async listChanges(since: number, limit?: number) {
      const page = await wire.listChanges(since, limit);
      return { ...page, entries: page.entries.map((entry) => header(entry)) };
    },
    async getDocument(documentKey: string): Promise<SyncDocumentRecord | null> {
      const record = await wire.getDocument(documentKey);
      if (!record) return null;
      const meta = logicalRecord(record);
      if (record.deleted) return meta;
      if (typeof record.content !== 'string') throw new Error('缺少加密文件正文');
      const bytes = unpack(Buffer.from(record.content, 'base64'), key, `${aad(record)}:body`);
      if (bytes.length !== meta.size || sha256Hex(bytes) !== meta.hash) throw new Error('解密后的文档校验失败');
      return { ...meta, content: bytes.toString('base64') };
    },
  };
}
