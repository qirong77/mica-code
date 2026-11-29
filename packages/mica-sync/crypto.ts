import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from 'node:crypto';

/**
 * 同步口令 → 密钥。
 *
 * 两台机器只要输入同一个口令和同一个空间名，就能得到同一把密钥——服务端从来
 * 不参与密钥协商，也就不可能替用户解密。scrypt 是唯一拖慢暴力破解的地方，所以
 * 参数按「一次几十毫秒」取，登录时多等一下、被拖库时多几十年。
 */
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const KEY_BYTES = 32;
const IV_BYTES = 12;

export type SyncSpaceKeys = {
  /** AES-256-GCM 的密钥，只在本机内存里。 */
  encryptionKey: Buffer;
  /** 请求鉴权令牌：服务端只需验证它，不需要能反推出密钥。 */
  token: string;
  /** 账号标识，服务端按它隔离数据；同一口令 + 空间名必然得到同一个值。 */
  accountId: string;
};

export function deriveSpaceKeys(passphrase: string, spaceId: string): SyncSpaceKeys {
  const secret = passphrase.trim();
  if (secret.length < 8) throw new Error('同步口令至少 8 位');
  const normalizedSpace = spaceId.trim() || 'default';
  // 盐必须只由「空间名」决定：加随机盐就要求每台机器交换盐，而交换盐本身
  // 又得先有一条可信通道。空间名不是秘密，把它当盐就没有这个鸡生蛋问题。
  const salt = `mica-sync-v1:${normalizedSpace}`;
  const material = scryptSync(secret, salt, KEY_BYTES, SCRYPT_OPTIONS);
  const token = createHmac('sha256', material).update('mica-sync-auth-v1').digest('hex');
  const accountId = accountIdFromToken(token);
  return { encryptionKey: material, token, accountId };
}

/**
 * 令牌 → 账号目录名。服务端也用它：这样它不必存任何「账号表」，收到请求就能
 * 算出该读写哪个目录，也就没有「注册账号」这一步可以出错。
 */
export function accountIdFromToken(token: string): string {
  return createHash('sha256').update(`mica-sync-account-v1:${token}`).digest('hex').slice(0, 32);
}

export type SealedDocument = {
  algorithm: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
};

/**
 * 加密一份文档。
 *
 * AAD 绑的是文档路径：密文被搬到别的 key 下面（服务端替换、重放旧版本）时解密
 * 会直接失败，而不是安静地把别的内容写进这个文件。
 */
export function sealDocument(plaintext: Buffer, key: Buffer, documentKey: string): SealedDocument {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(documentKey, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function openDocument(sealed: SealedDocument, key: Buffer, documentKey: string): Buffer {
  if (sealed.algorithm !== 'aes-256-gcm') throw new Error(`不支持的加密算法：${String(sealed.algorithm)}`);
  const iv = Buffer.from(sealed.iv, 'base64');
  if (iv.length !== IV_BYTES) throw new Error('密文的 iv 长度不对');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(documentKey, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]);
}

export function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}
