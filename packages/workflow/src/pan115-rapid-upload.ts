/**
 * 115 cloud rapid upload by hash (cookie login).
 *
 * This is a TypeScript port of the small part of SheltonZhu/115driver used by
 * OpenList's 115 driver:
 *   - POST https://uplb.115.com/4.0/initupload.php with an ECDH-encrypted form
 *   - ECDH P-224 shared secret → AES-128 key/IV
 *   - 115 may answer status 7 + sign_check (a byte range); hash that range and
 *     retry the init
 *   - status 2 = rapid hit, status 1 = miss (caller can fall back to upload)
 *
 * No file bytes are uploaded here. The caller only supplies a RangeReader for
 * the first 128KB (preid) and the small sign_check range.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";

// Current 115 web/upload cipher (p115cipher 0.0.6): static AES key/IV and
// static 30-byte upload token public key. 115driver's old ephemeral P-224
// ECDH path is rejected by initupload with statuscode 402.
const UPLOAD_AES_KEY = Buffer.from("fb1a19d652f5aaf7bc651d0f69bf422f", "hex");
const UPLOAD_AES_IV = Buffer.from("69bf422f49960550a0ad44ec3446cb4c", "hex");
const UPLOAD_PUBLIC_KEY = Buffer.from("1d030e80a178dceececda377de128d8ed9ddcf55ae61ed46ea121a1cfc81", "hex");
const CRC_SALT = Buffer.from("^j>WD3Kr?J2gLFjD4W2y@", "utf8");
const MD5_SALT = "Qclm8MGWUv59TnrR0XPg";
// Keep in sync with OpenList's current 115 appVer. Older 27.x app versions can
// be rejected by initupload with "userid/filesize/target/pickcode invalid".
const APP_VER = "36.0.1";
const UPLOAD_UA = `Mozilla/5.0 115disk/${APP_VER} 115Browser/${APP_VER} 115wangpan_android/${APP_VER}`;
const UPLOAD_INIT_URL = "https://uplb.115.com/4.0/initupload.php";
const UPLOAD_INFO_URL = "https://proapi.115.com/app/uploadinfo";
const PREID_SIZE = 128 * 1024;

export type Pan115Fetch = typeof fetch;

export interface Pan115UploadInfo {
  userId: string;
  userkey: string;
}

export interface Pan115RapidUploadInput {
  cookie: string;
  dirId: string;
  fileName: string;
  fileSize: number;
  /** Full-file SHA1 (case-insensitive). */
  sha1: string;
  /** SHA1 of the first 128KB. */
  preid: string;
  /** Reads [start, start+length) from the source file (only small ranges). */
  rangeReader: (start: number, length: number) => Promise<Uint8Array>;
  fetchImpl?: Pan115Fetch;
  userAgent?: string;
}

export interface Pan115RapidUploadResult {
  hit: boolean;
  status: number;
  pickcode: string | null;
  signChecks: number;
  message: string;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Decompress one raw LZ4 block. 115 wraps the JSON in a tiny LZ4 block. */
export function decompressLz4Block(src: Uint8Array, maxOutput = 1024 * 1024): Buffer {
  const output = Buffer.alloc(maxOutput);
  let ip = 0;
  let op = 0;
  while (ip < src.length) {
    const token = src[ip++]!;
    let literalLength = token >>> 4;
    if (literalLength === 15) {
      let extra = 0;
      do {
        extra = src[ip++]!;
        literalLength += extra;
      } while (extra === 255);
    }
    if (ip + literalLength > src.length || op + literalLength > output.length) {
      throw new Error("LZ4 block invalid literal length");
    }
    for (let i = 0; i < literalLength; i += 1) output[op++] = src[ip++]!;
    if (ip >= src.length) break;
    if (ip + 2 > src.length) throw new Error("LZ4 block truncated match offset");
    const offset = src[ip]! | (src[ip + 1]! << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new Error("LZ4 block invalid match offset");
    let matchLength = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let extra = 0;
      do {
        extra = src[ip++]!;
        matchLength += extra;
      } while (extra === 255);
    }
    if (op + matchLength > output.length) throw new Error("LZ4 block output overflow");
    for (let i = 0; i < matchLength; i += 1) {
      output[op] = output[op - offset]!;
      op += 1;
    }
  }
  return output.subarray(0, op);
}

export interface Pan115EcdhCipher {
  publicKey: Buffer;
  encrypt(plain: Uint8Array): Buffer;
  decrypt(cipherText: Uint8Array): Buffer;
  encodeToken(timestampSeconds: number): string;
}

/** Create the current 115 upload cipher (static AES key/IV + upload token). */
export function createPan115EcdhCipher(): Pan115EcdhCipher {
  const publicKey = Buffer.from(UPLOAD_PUBLIC_KEY);

  return {
    publicKey,
    encrypt(plain: Uint8Array): Buffer {
      const data = Buffer.from(plain);
      const pad = -data.length & 15;
      const padded = pad ? Buffer.concat([data, Buffer.alloc(pad, pad)]) : data;
      const cipher = createCipheriv("aes-128-cbc", UPLOAD_AES_KEY, UPLOAD_AES_IV);
      cipher.setAutoPadding(false);
      return Buffer.concat([cipher.update(padded), cipher.final()]);
    },
    decrypt(cipherText: Uint8Array): Buffer {
      const raw = Buffer.from(cipherText);
      // 115 responses may carry trailing non-block bytes (observed 220 bytes);
      // p115cipher decrypts only the 16-byte-aligned prefix.
      const aligned = raw.subarray(0, raw.length - (raw.length % 16));
      if (aligned.length < 16) throw new Error("115 upload: response too short");
      const decipher = createDecipheriv("aes-128-cbc", UPLOAD_AES_KEY, UPLOAD_AES_IV);
      decipher.setAutoPadding(false);
      let decrypted = Buffer.concat([decipher.update(aligned), decipher.final()]);
      // p115cipher's unpad is lenient: strip only a valid PKCS7 tail.
      const pad = decrypted[decrypted.length - 1]!;
      if (pad > 0 && pad < 16 && decrypted.subarray(decrypted.length - pad).every((byte) => byte === pad)) {
        decrypted = decrypted.subarray(0, decrypted.length - pad);
      }
      let cursor = decrypted;
      const chunks: Buffer[] = [];
      while (cursor.length > 2) {
        const length = cursor[0]! | (cursor[1]! << 8);
        if (length === 0) break;
        if (2 + length > cursor.length) throw new Error("115 upload: invalid LZ4 frame length");
        chunks.push(decompressLz4Block(cursor.subarray(2, 2 + length)));
        cursor = cursor.subarray(2 + length);
      }
      if (chunks.length === 0) throw new Error("115 upload: response is not a valid encrypted payload");
      return Buffer.concat(chunks);
    },
    encodeToken(timestampSeconds: number): string {
      const time = Buffer.alloc(4);
      time.writeUInt32LE(timestampSeconds >>> 0, 0);
      const tmp: number[] = [
        ...publicKey.subarray(0, 15),
        0x00, 0x73, 0x00, 0x00, 0x00,
        ...time,
        ...publicKey.subarray(15),
        0x00, 0x01, 0x00, 0x00, 0x00,
      ];
      const crc = crc32(Buffer.concat([CRC_SALT, Buffer.from(tmp)]));
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32LE(crc, 0);
      tmp.push(...crcBuf);
      return Buffer.from(tmp).toString("base64");
    },
  };
}

/** Generate the 115 `sig` form field. */
export function generatePan115Signature(userId: string, userkey: string, fileId: string, target: string): string {
  const sh1 = createHash("sha1").update(`${userId}${fileId}${target}0`).digest("hex");
  const sigStr = `${userkey}${sh1}000000`;
  return createHash("sha1").update(sigStr).digest("hex").toUpperCase();
}

/** Generate the 115 `token` form field. */
export function generatePan115Token(input: {
  userId: string;
  fileId: string;
  preid: string;
  timestamp: string;
  fileSize: string;
  signKey: string;
  signVal: string;
}): string {
  const userMd5 = createHash("md5").update(input.userId).digest("hex");
  const raw =
    MD5_SALT +
    input.fileId +
    input.fileSize +
    input.signKey +
    input.signVal +
    input.userId +
    input.timestamp +
    userMd5 +
    APP_VER;
  return createHash("md5").update(raw).digest("hex");
}

function sha1Hex(data: Uint8Array): string {
  return createHash("sha1").update(data).digest("hex").toUpperCase();
}

function responseError(json: unknown): string {
  if (json && typeof json === "object") {
    const r = json as Record<string, unknown>;
    const msg = r["error"] ?? r["message"] ?? r["msg"] ?? r["statusmsg"];
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return "";
}

/** Fetch the upload `userkey` + `user_id` from 115. */
export async function getPan115UploadInfo(
  cookie: string,
  fetchImpl: Pan115Fetch = fetch,
  userAgent = UPLOAD_UA,
): Promise<Pan115UploadInfo> {
  const res = await fetchImpl(UPLOAD_INFO_URL, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: {
      Cookie: cookie,
      "User-Agent": userAgent,
      Accept: "application/json, text/plain, */*",
      Referer: "https://115.com/",
    },
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`115 uploadinfo: invalid JSON (HTTP ${res.status})`);
  }
  const r = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (!res.ok || r["state"] === false) {
    throw new Error(`115 uploadinfo failed: ${responseError(json) || `HTTP ${res.status}`}`);
  }
  const userId = String(r["user_id"] ?? (r["data"] as Record<string, unknown> | undefined)?.["user_id"] ?? "").trim();
  const userkey = String(r["userkey"] ?? (r["data"] as Record<string, unknown> | undefined)?.["userkey"] ?? "").trim();
  if (!userId || !userkey) throw new Error("115 uploadinfo missing user_id/userkey");
  return { userId, userkey };
}

function normalizeSha1(value: string, label: string): string {
  const sha1 = value.trim().toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(sha1)) throw new Error(`invalid 115 ${label} SHA1`);
  return sha1;
}

/**
 * Try a hash-only rapid upload. No file bytes are sent; only the 128KB preid
 * and any sign_check range are read through `rangeReader`.
 */
export async function rapidUploadPan115ByHash(
  input: Pan115RapidUploadInput,
): Promise<Pan115RapidUploadResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const userAgent = input.userAgent ?? UPLOAD_UA;
  const sha1 = normalizeSha1(input.sha1, "file");
  const preid = normalizeSha1(input.preid, "preid");
  const uploadInfo = await getPan115UploadInfo(input.cookie, fetchImpl, userAgent);
  const target = `U_1_${input.dirId}`;
  const fileSizeStr = String(Math.trunc(input.fileSize));
  const baseFields: Record<string, string> = {
    appversion: APP_VER,
    userid: uploadInfo.userId,
    userkey: uploadInfo.userkey,
    filename: input.fileName,
    filesize: fileSizeStr,
    fileid: sha1,
    target,
    sig: generatePan115Signature(uploadInfo.userId, uploadInfo.userkey, sha1, target),
    topload: "true",
  };
  let signKey = "";
  let signVal = "";
  let signChecks = 0;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const cipher = createPan115EcdhCipher();
    // Current p115cipher uses seconds (not milliseconds).
    const timestamp = Math.floor(Date.now() / 1000);
    const fields: Record<string, string> = {
      ...baseFields,
      t: String(timestamp),
      token: generatePan115Token({
      userId: uploadInfo.userId,
      fileId: sha1,
      preid,
      timestamp: String(timestamp),
      fileSize: fileSizeStr,
      signKey,
      signVal,
      }),
    };
    if (signKey && signVal) {
      fields.sign_key = signKey;
      fields.sign_val = signVal;
    }
    // p115cipher urlencode(sorted(fields)) and skips empty values.
    const formBody = Object.keys(fields)
      .filter((key) => Boolean(fields[key]))
      .sort()
      .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(fields[key]!).replace(/%20/g, "+")}`)
      .join("&");
    const encrypted = cipher.encrypt(Buffer.from(formBody, "utf8"));
    const response = await fetchImpl(`${UPLOAD_INIT_URL}?k_ec=${encodeURIComponent(cipher.encodeToken(timestamp))}`, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
      headers: {
        Cookie: input.cookie,
        "User-Agent": userAgent,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "*/*",
        Referer: "https://115.com/",
      },
      body: new Uint8Array(encrypted),
    });
    const raw = Buffer.from(await response.arrayBuffer());
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(cipher.decrypt(raw).toString("utf8")) as Record<string, unknown>;
    } catch (error) {
      const prefix = raw
        .subarray(0, 160)
        .toString("utf8")
        .replace(/[^\x20-\x7e]/g, ".");
      throw new Error(
        `115 initupload: cannot decrypt response (HTTP ${response.status}, len=${raw.length}): ` +
          `${error instanceof Error ? error.message : String(error)}; prefix=${prefix}`,
      );
    }
    const statusCode = Number(json["statuscode"] ?? 0);
    if (statusCode && statusCode !== 701) {
      throw new Error(`115 initupload failed: ${String(json["statusmsg"] ?? json["error"] ?? responseError(json) ?? statusCode)}`);
    }
    const status = Number(json["status"] ?? 0);
    if (status === 2) {
      return {
        hit: true,
        status,
        pickcode: typeof json["pickcode"] === "string" ? json["pickcode"] : null,
        signChecks,
        message: "115 秒传命中",
      };
    }
    if (status === 1) {
      return { hit: false, status, pickcode: null, signChecks, message: "115 未命中秒传" };
    }
    const nextSignKey = typeof json["sign_key"] === "string" ? json["sign_key"] : "";
    const signCheck = typeof json["sign_check"] === "string" ? json["sign_check"] : "";
    if ((status === 6 || status === 7 || status === 8) && nextSignKey && signCheck) {
      const match = /^(\d+)-(\d+)$/.exec(signCheck.trim());
      if (!match) throw new Error(`115 initupload: invalid sign_check ${signCheck}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
        throw new Error(`115 initupload: invalid sign_check ${signCheck}`);
      }
      const range = await input.rangeReader(start, end - start + 1);
      signKey = nextSignKey;
      signVal = sha1Hex(range);
      signChecks += 1;
      continue;
    }
    return {
      hit: false,
      status,
      pickcode: typeof json["pickcode"] === "string" ? json["pickcode"] : null,
      signChecks,
      message: `115 秒传返回未知状态 ${status}`,
    };
  }
  throw new Error("115 initupload: sign_check retry limit exceeded");
}

export { PREID_SIZE };
