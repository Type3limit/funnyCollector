// 只读解析 Telegram Desktop 的本地数据目录（tdata），取出各账号主数据中心的 MTProto 授权密钥。
// 格式对照 tdesktop 源码：storage_file_utilities.cpp（ReadFile / DecryptLocal / CreateLocalKey）、
// storage_domain.cpp（key_datas）、main_account.cpp（setMtpAuthorization）。
// 拿到的密钥等同于账号登录态：只在内存里用，绝不打印或落盘。

import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 桌面端设置了本地密码时，空密码（或输错的密码）解不开 key_datas。 */
export class PasscodeRequiredError extends Error {
  /** @param {boolean} tried 是否已经试过用户给的密码 */
  constructor(tried) {
    super(tried ? 'Telegram Desktop 本地密码不对' : 'Telegram Desktop 设置了本地密码');
    this.name = 'PasscodeRequiredError';
  }
}

/** @param {string} alg @param {...Buffer} parts */
const digest = (alg, ...parts) => createHash(alg).update(Buffer.concat(parts)).digest();

/** QDataStream 读取器（大端）。 */
class QStream {
  /** @param {Buffer} buf @param {number} [pos] */
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
  }

  /** @param {number} n */
  take(n) {
    if (this.pos + n > this.buf.length) throw new Error('tdata 数据被截断');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  int32() {
    return this.take(4).readInt32BE(0);
  }

  uint64() {
    return this.take(8).readBigUInt64BE(0);
  }

  /** QByteArray：uint32 长度 + 字节，0xFFFFFFFF 表示 null。 */
  bytes() {
    const n = this.take(4).readUInt32BE(0);
    return n === 0xffffffff ? Buffer.alloc(0) : this.take(n);
  }
}

/**
 * tdesktop ReadFile：优先 `<name>s`，否则取 `<name>0` / `<name>1` 里较新的；校验 TDF$ 头与 MD5。
 * @param {string} dir @param {string} name
 */
function readTdf(dir, name) {
  const base = join(dir, name);
  const files = existsSync(`${base}s`)
    ? [`${base}s`]
    : [`${base}0`, `${base}1`].filter((f) => existsSync(f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const file of files) {
    const buf = readFileSync(file);
    if (buf.length < 24 || buf.toString('latin1', 0, 4) !== 'TDF$') continue;
    const data = buf.subarray(8, buf.length - 16);
    const size = Buffer.alloc(4);
    size.writeInt32LE(data.length);
    const md5 = digest('md5', data, size, buf.subarray(4, 8), Buffer.from('TDF$'));
    if (md5.equals(buf.subarray(buf.length - 16))) return new QStream(data);
  }
  throw new Error(`tdata 里没有可读的 ${name}`);
}

/**
 * AES-256-IGE 解密（OpenSSL AES_ige_encrypt 约定：iv 前 16 字节是上一块密文，后 16 字节是上一块明文）。
 * @param {Buffer} data @param {Buffer} key @param {Buffer} iv
 */
function aesIgeDecrypt(data, key, iv) {
  const out = Buffer.alloc(data.length);
  let prevCipher = iv.subarray(0, 16);
  let prevPlain = iv.subarray(16, 32);
  for (let i = 0; i < data.length; i += 16) {
    const block = data.subarray(i, i + 16);
    const x = Buffer.alloc(16);
    for (let j = 0; j < 16; j++) x[j] = block[j] ^ prevPlain[j];
    const decipher = createDecipheriv('aes-256-ecb', key, null).setAutoPadding(false);
    const plain = Buffer.concat([decipher.update(x), decipher.final()]);
    for (let j = 0; j < 16; j++) out[i + j] = plain[j] ^ prevCipher[j];
    prevCipher = block;
    prevPlain = out.subarray(i, i + 16);
  }
  return out;
}

/**
 * 旧版 MTProto（v1）由 msgKey 派生 AES key / iv；本地文件解密方向 x = 8。
 * @param {Buffer} authKey @param {Buffer} msgKey
 */
function oldMtpKeyIv(authKey, msgKey) {
  const part = (from, len) => authKey.subarray(from + 8, from + 8 + len);
  const a = digest('sha1', msgKey, part(0, 32));
  const b = digest('sha1', part(32, 16), msgKey, part(48, 16));
  const c = digest('sha1', part(64, 32), msgKey);
  const d = digest('sha1', msgKey, part(96, 32));
  return {
    key: Buffer.concat([a.subarray(0, 8), b.subarray(8, 20), c.subarray(4, 16)]),
    iv: Buffer.concat([a.subarray(8, 20), b.subarray(0, 8), c.subarray(16, 20), d.subarray(0, 8)]),
  };
}

/**
 * tdesktop DecryptLocal：前 16 字节 msgKey = SHA1(明文) 前 16 字节；明文前 4 字节（小端）是有效长度。
 * @param {Buffer} encrypted @param {Buffer} localKey
 * @returns {QStream | null} 密钥不对时返回 null
 */
function decryptLocal(encrypted, localKey) {
  if (encrypted.length <= 16 || encrypted.length % 16) throw new Error('tdata 加密块长度不对');
  const msgKey = encrypted.subarray(0, 16);
  const { key, iv } = oldMtpKeyIv(localKey, msgKey);
  const plain = aesIgeDecrypt(encrypted.subarray(16), key, iv);
  if (!digest('sha1', plain).subarray(0, 16).equals(msgKey)) return null;
  const len = plain.readUInt32LE(0);
  if (len < 4 || len > plain.length || len <= plain.length - 16) throw new Error('tdata 解密后长度不对');
  return new QStream(plain.subarray(0, len), 4);
}

/**
 * 账号数据文件名：md5(dataName) 前 8 字节按小端 uint64，逐个半字节转大写十六进制（"data" → D877F783D5D3EF8C）。
 * @param {string} dataName
 */
export function dataNameKey(dataName) {
  let v = createHash('md5').update(dataName, 'utf8').digest().readBigUInt64LE(0);
  let out = '';
  for (let i = 0; i < 16; i++, v >>= 4n) out += Number(v & 0xfn).toString(16).toUpperCase();
  return out;
}

/**
 * 读出 tdata 里每个已登录账号的主数据中心授权密钥。
 * @param {string} tdataDir
 * @param {string} [passcode] 桌面端本地密码（没设就留空）
 * @returns {{index: number, userId: bigint, mainDcId: number, authKey: Buffer}[]}
 */
export function readTdataAccounts(tdataDir, passcode = '') {
  const keyFile = readTdf(tdataDir, 'key_data');
  const salt = keyFile.bytes();
  const keyEncrypted = keyFile.bytes();
  const infoEncrypted = keyFile.bytes();
  if (salt.length !== 32) throw new Error('key_datas 格式不对');
  const pass = Buffer.from(passcode, 'utf8');
  const passcodeKey = pbkdf2Sync(digest('sha512', salt, pass, salt), salt, pass.length ? 100_000 : 1, 256, 'sha512');
  const keyInner = decryptLocal(keyEncrypted, passcodeKey);
  if (!keyInner) throw new PasscodeRequiredError(pass.length > 0);
  const localKey = Buffer.from(keyInner.take(256));
  const info = decryptLocal(infoEncrypted, localKey);
  if (!info) throw new Error('tdata 账号列表解不开');

  const accounts = [];
  const count = info.int32();
  for (let i = 0; i < count; i++) {
    const index = info.int32();
    const file = readTdf(tdataDir, dataNameKey(index > 0 ? `data#${index + 1}` : 'data'));
    const mtp = decryptLocal(file.bytes(), localKey);
    if (!mtp) continue;
    mtp.int32(); // blockId = dbiMtpAuthorization
    const auth = new QStream(Buffer.from(mtp.bytes()));
    let userId = BigInt(auth.int32());
    let mainDcId = auth.int32();
    if (userId === -1n && mainDcId === -1) {
      // kWideIdsTag：64 位用户 ID 的新格式
      userId = auth.uint64();
      mainDcId = auth.int32();
    }
    const keyCount = auth.int32();
    for (let k = 0; k < keyCount; k++) {
      const dcId = auth.int32();
      const key = Buffer.from(auth.take(256));
      if (dcId === mainDcId) accounts.push({ index, userId, mainDcId, authKey: key });
    }
  }
  return accounts;
}
