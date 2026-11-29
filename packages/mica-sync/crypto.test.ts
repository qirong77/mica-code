import { describe, expect, it } from 'vitest';
import { accountIdFromToken, deriveSpaceKeys, openDocument, sealDocument, sha256Hex } from './crypto.js';

describe('同步口令派生', () => {
  it('同一口令 + 同一空间名在两台机器上得到同一把密钥', () => {
    const a = deriveSpaceKeys('correct horse battery', 'home');
    const b = deriveSpaceKeys('correct horse battery', 'home');
    expect(a.encryptionKey.equals(b.encryptionKey)).toBe(true);
    expect(a.token).toBe(b.token);
    expect(a.accountId).toBe(b.accountId);
  });

  it('口令或空间名任一不同就得到不同的账号与密钥', () => {
    const base = deriveSpaceKeys('correct horse battery', 'home');
    expect(deriveSpaceKeys('correct horse batterz', 'home').accountId).not.toBe(base.accountId);
    // 空间名是盐：它让同一口令的人可以共用一台服务器而不互相看见。
    expect(deriveSpaceKeys('correct horse battery', 'office').accountId).not.toBe(base.accountId);
  });

  it('拒绝过短的口令', () => {
    expect(() => deriveSpaceKeys('short', 'home')).toThrow(/至少 8 位/);
  });

  it('服务端能只凭令牌算出账号，不需要注册表', () => {
    const keys = deriveSpaceKeys('correct horse battery', 'home');
    expect(accountIdFromToken(keys.token)).toBe(keys.accountId);
  });
});

describe('文档加密', () => {
  const keys = deriveSpaceKeys('correct horse battery', 'home');
  const plaintext = Buffer.from(JSON.stringify({ title: '会话', messages: [{ role: 'user' }] }), 'utf8');

  it('往返一致，且密文与明文不同', () => {
    const sealed = sealDocument(plaintext, keys.encryptionKey, 'sessions/a.json');
    expect(sealed.ciphertext).not.toContain('会话');
    const opened = openDocument(sealed, keys.encryptionKey, 'sessions/a.json');
    expect(opened.equals(plaintext)).toBe(true);
  });

  it('每次加密的 iv 都不同（同样内容不会得到同样密文）', () => {
    const first = sealDocument(plaintext, keys.encryptionKey, 'sessions/a.json');
    const second = sealDocument(plaintext, keys.encryptionKey, 'sessions/a.json');
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it('换一个路径就解不开：密文不能被搬到别的 key 下面', () => {
    const sealed = sealDocument(plaintext, keys.encryptionKey, 'sessions/a.json');
    expect(() => openDocument(sealed, keys.encryptionKey, 'sessions/b.json')).toThrow();
  });

  it('换一把密钥解不开', () => {
    const sealed = sealDocument(plaintext, keys.encryptionKey, 'sessions/a.json');
    const other = deriveSpaceKeys('another passphrase', 'home');
    expect(() => openDocument(sealed, other.encryptionKey, 'sessions/a.json')).toThrow();
  });

  it('被篡改的密文解不开', () => {
    const sealed = sealDocument(plaintext, keys.encryptionKey, 'sessions/a.json');
    const bytes = Buffer.from(sealed.ciphertext, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    expect(() =>
      openDocument({ ...sealed, ciphertext: bytes.toString('base64') }, keys.encryptionKey, 'sessions/a.json'),
    ).toThrow();
  });

  it('sha256 与内容一一对应', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
