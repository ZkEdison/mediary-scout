#!/usr/bin/env node
/**
 * Build the unsigned fnOS ARM development-test package for mediary-scout.
 *
 *   node scripts/build-fnos-fpk.mjs
 *   node scripts/build-fnos-fpk.mjs --fnpack /path/to/fnpack --out-dir dist
 *
 * What it does:
 *   1. reads appname / version / platform from deploy/fnos/manifest;
 *   2. downloads the official fnpack 1.3.4 for this build host (unless a local
 *      binary is supplied via --fnpack / FNPACK_BIN) into a user cache;
 *   3. stages only the FPK payload (manifest, app/, cmd/, config/, wizard/,
 *      icons) with LF text and executable cmd scripts;
 *   4. runs `fnpack build --nosign` and checks that a non-empty .fpk was
 *      actually produced (the Windows fnpack has had false-success bugs);
 *   5. normalises tar modes (fnpack's Windows build writes 0666 for every
 *      file, which would drop the +x bit on cmd/*), then verifies the package
 *      structure, icons, JSON configs, compose payload and executable bits;
 *   6. writes dist/mediary-scout-test-<version>-<platform>.fpk and prints
 *      its size + sha256.
 *
 * This script is intentionally dependency-free (Node built-ins only). It is
 * for the unsigned local-development package only; signing is not handled.
 *
 * Environment:
 *   FNPACK_BIN            use this fnpack executable instead of downloading
 *   FNPACK_CACHE_DIR      cache directory for the downloaded fnpack binary
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const APP_DIR = path.join(REPO_ROOT, 'deploy', 'fnos');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist');
const FNPACK_VERSION = '1.3.4';
const FNPACK_BASE_URL = 'https://static2.fnnas.com/fnpack';
const PACK_ENTRIES = ['manifest', 'ICON.PNG', 'ICON_256.PNG', 'app', 'cmd', 'config', 'wizard', 'LICENSE'];
const REQUIRED_LIFECYCLE_SCRIPTS = [
  'main',
  'install_init',
  'install_callback',
  'upgrade_init',
  'upgrade_callback',
  'uninstall_init',
  'uninstall_callback',
  'config_init',
  'config_callback',
];
const TEXT_FILE_RE = /^(manifest|cmd\/[^/]+|config\/[^/]+|wizard\/[^/]+|app\/docker\/[^/]+\.(?:yaml|yml|env)|app\/ui\/config)$/;
const JUNK_FILE_RE = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
const EXPECTED_CONTAINERS = [
  'mediary-scout-test-web',
  'mediary-scout-test-postgres',
  'mediary-scout-test-pansou',
];

class BuildError extends Error {}

function log(msg = '') {
  process.stdout.write(`${msg}\n`);
}

function parseArgs(argv) {
  const options = {
    fnpack: process.env.FNPACK_BIN || process.env.FNPACK_PATH || '',
    outDir: DEFAULT_OUT_DIR,
    keepStaging: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--fnpack') {
      const value = argv[++i];
      if (!value) throw new BuildError('--fnpack 需要一个可执行文件路径');
      options.fnpack = value;
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new BuildError('--out-dir 需要一个目录路径');
      options.outDir = path.resolve(process.cwd(), value);
    } else if (arg === '--keep-staging') {
      options.keepStaging = true;
    } else if (arg === '--version') {
      log(`build-fnos-fpk.mjs (fnpack ${FNPACK_VERSION})`);
      process.exit(0);
    } else {
      throw new BuildError(`未知参数：${arg}（使用 --help 查看用法）`);
    }
  }
  return options;
}

function printHelp() {
  log('构建巡影（测试）飞牛 fnOS ARM 开发测试包（未签名）');
  log('');
  log('用法：');
  log('  node scripts/build-fnos-fpk.mjs [选项]');
  log('');
  log('选项：');
  log('  --fnpack <path>     使用本地 fnpack 可执行文件（等价于 FNPACK_BIN 环境变量）');
  log('  --out-dir <dir>     输出目录，默认仓库根目录下的 dist/');
  log('  --keep-staging      保留临时 staging 目录，便于排查（默认结束后删除）');
  log('  -h, --help          显示本帮助');
  log('');
  log('环境变量：');
  log('  FNPACK_BIN          fnpack 可执行文件路径（优先于自动下载）');
  log('  FNPACK_CACHE_DIR    下载的 fnpack 缓存目录');
  log('');
  log('说明：');
  log(`  - 版本来自 deploy/fnos/manifest（当前 1.0.0），产物为 dist/<appname>-<version>-<platform>.fpk；`);
  log('  - 构建主机可为 Windows x64 / Linux x64 / Linux ARM64 / macOS；目标包固定为 manifest 的 platform；');
  log('  - 使用 --nosign 生成未签名包，仅供本机自用测试，不能上架或公开分发；');
  log('  - Windows 版 fnpack 会丢失文件权限位，脚本会在打包后把 cmd/* 的 tar mode 修正为 0755；');
  log('  - 本包不包含 Docker 镜像；请先在飞牛上准备 mediary-scout-fnos-web:latest。');
}

function readManifest(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const values = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    values.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  for (const key of ['appname', 'version', 'platform', 'display_name', 'service_port']) {
    if (!values.get(key)) throw new BuildError(`deploy/fnos/manifest 缺少字段 ${key}`);
  }
  const appname = values.get('appname');
  const version = values.get('version');
  const platform = values.get('platform');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(appname)) {
    throw new BuildError(`manifest.appname 不合法：${appname}`);
  }
  // fnpack 1.3.4 requires x.y.z or x.y.z-r with integer components.
  if (!/^\d+\.\d+\.\d+(?:-\d+)?$/.test(version)) {
    throw new BuildError(`manifest.version 不符合 fnpack 要求（x.y.z[-r]）：${version}`);
  }
  if (!['x86', 'arm', 'all'].includes(platform)) {
    throw new BuildError(`manifest.platform 不合法：${platform}`);
  }
  if (values.get('source') !== 'thirdparty') {
    throw new BuildError('manifest.source 应为 thirdparty');
  }
  return { appname, version, platform, servicePort: values.get('service_port'), values };
}

function fnpackTarget() {
  const { platform, arch } = process;
  if (platform === 'win32') {
    if (arch !== 'x64') throw new BuildError(`Windows 版 fnpack 仅提供 amd64，当前 Node 架构是 ${arch}`);
    return { key: 'windows-amd64', download: `fnpack-${FNPACK_VERSION}-windows-amd64`, fileName: `fnpack-${FNPACK_VERSION}-windows-amd64.exe` };
  }
  if (platform === 'linux') {
    if (arch === 'x64') return { key: 'linux-amd64', download: `fnpack-${FNPACK_VERSION}-linux-amd64`, fileName: `fnpack-${FNPACK_VERSION}-linux-amd64` };
    if (arch === 'arm64' || arch === 'arm') return { key: 'linux-arm', download: `fnpack-${FNPACK_VERSION}-linux-arm`, fileName: `fnpack-${FNPACK_VERSION}-linux-arm` };
    throw new BuildError(`暂无适配当前 Linux 架构（${arch}）的 fnpack 下载项；可用 --fnpack 手动指定`);
  }
  if (platform === 'darwin') {
    if (arch === 'x64') return { key: 'darwin-amd64', download: `fnpack-${FNPACK_VERSION}-darwin-amd64`, fileName: `fnpack-${FNPACK_VERSION}-darwin-amd64` };
    if (arch === 'arm64') return { key: 'darwin-arm64', download: `fnpack-${FNPACK_VERSION}-darwin-arm64`, fileName: `fnpack-${FNPACK_VERSION}-darwin-arm64` };
  }
  throw new BuildError(`暂不支持当前构建主机 ${platform}/${arch}；可用 --fnpack 手动指定可执行文件`);
}

function cacheDir() {
  if (process.env.FNPACK_CACHE_DIR) return path.resolve(process.env.FNPACK_CACHE_DIR);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'fnos-fpk', 'cache');
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'fnos-fpk');
}

function download(url, destination, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new BuildError(`fnpack 下载地址无效：${url}`));
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      url,
      {
        headers: {
          'User-Agent': 'mediary-scout-fnos-fpk-builder',
          Accept: 'application/octet-stream,*/*',
        },
        timeout: 120000,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new BuildError('fnpack 下载重定向次数过多'));
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          download(next, destination, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new BuildError(`下载 fnpack 失败：HTTP ${status}（${url}）`));
          return;
        }
        const part = `${destination}.part`;
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const out = fs.createWriteStream(part);
        let received = 0;
        res.on('data', (chunk) => {
          received += chunk.length;
        });
        res.on('error', reject);
        out.on('error', reject);
        out.on('finish', () => {
          out.close(() => {
            try {
              const expected = Number(res.headers['content-length'] || 0);
              if (expected && received !== expected) {
                fs.rmSync(part, { force: true });
                reject(new BuildError(`fnpack 下载不完整：收到 ${received}/${expected} 字节`));
                return;
              }
              fs.renameSync(part, destination);
              resolve({ bytes: received, url });
            } catch (error) {
              reject(error);
            }
          });
        });
        res.pipe(out);
      },
    );
    req.on('timeout', () => {
      req.destroy(new BuildError('下载 fnpack 超时（120s）'));
    });
    req.on('error', (error) => {
      reject(error instanceof BuildError ? error : new BuildError(`下载 fnpack 失败：${error.message}`));
    });
  });
}

function checkBinary(label, bin) {
  if (!fs.existsSync(bin)) throw new BuildError(`${label} 不存在：${bin}`);
  const stat = fs.statSync(bin);
  if (!stat.isFile() || stat.size < 1_000_000) {
    throw new BuildError(`${label} 看起来不是有效的 fnpack 二进制（${stat.size} 字节）：${bin}`);
  }
  const probe = spawnSync(bin, ['--help'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (probe.error) throw new BuildError(`无法执行 ${label}（${bin}）：${probe.error.message}`);
  if (probe.status !== 0 || !/fnpack/i.test(`${probe.stdout || ''}${probe.stderr || ''}`)) {
    throw new BuildError(`${label} 校验失败（exit ${probe.status}）：${bin}`);
  }
}

async function resolveFnpack(options) {
  if (options.fnpack) {
    const bin = path.resolve(process.cwd(), options.fnpack);
    checkBinary('指定的 fnpack', bin);
    return { bin, source: 'local', target: fnpackTarget() };
  }
  const target = fnpackTarget();
  const cache = cacheDir();
  const binaryPath = path.join(cache, target.fileName);
  if (fs.existsSync(binaryPath) && fs.statSync(binaryPath).size >= 1_000_000) {
    checkBinary('缓存的 fnpack', binaryPath);
    return { bin: binaryPath, source: 'cache', target, cache };
  }
  fs.rmSync(binaryPath, { force: true });
  const url = `${FNPACK_BASE_URL}/${target.download}`;
  log(`下载官方 fnpack ${FNPACK_VERSION}（${target.key}）：${url}`);
  try {
    const result = await download(url, binaryPath);
    if (process.platform !== 'win32') fs.chmodSync(binaryPath, 0o755);
    checkBinary('下载的 fnpack', binaryPath);
    log(`fnpack 已缓存：${binaryPath}（${result.bytes} 字节）`);
    return { bin: binaryPath, source: 'download', target, cache };
  } catch (error) {
    fs.rmSync(binaryPath, { force: true });
    throw error instanceof BuildError
      ? error
      : new BuildError(`下载 fnpack 失败：${error.message || error}`);
  }
}

function copyEntry(source, destination) {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    throw new BuildError(`打包目录中不允许符号链接：${source}`);
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      if (JUNK_FILE_RE.test(name)) continue;
      copyEntry(path.join(source, name), path.join(destination, name));
    }
    return;
  }
  if (stat.isFile()) {
    fs.copyFileSync(source, destination);
    return;
  }
  throw new BuildError(`不支持的打包条目类型：${source}`);
}

function walkFiles(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) walkFiles(full, base, out);
    else if (stat.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function stagePayload(stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true });
  for (const entry of PACK_ENTRIES) {
    const src = path.join(APP_DIR, entry);
    if (!fs.existsSync(src)) {
      if (entry === 'LICENSE') continue;
      throw new BuildError(`deploy/fnos 缺少必需条目：${entry}`);
    }
    copyEntry(src, path.join(stagingDir, entry));
  }

  // Normalise text files to LF and make sure there is no UTF-8 BOM (fnpack and
  // the INI manifest parser are happier without one). Committed files are
  // already LF; this protects Windows checkouts with autocrlf enabled.
  for (const rel of walkFiles(stagingDir)) {
    if (!TEXT_FILE_RE.test(rel)) continue;
    const full = path.join(stagingDir, ...rel.split('/'));
    const original = fs.readFileSync(full, 'utf8');
    const normalized = original.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (normalized !== original) fs.writeFileSync(full, normalized, 'utf8');
  }

  // Linux/macOS: set POSIX modes in staging so fnpack records them directly.
  // Windows cannot represent +x in the filesystem; the tar rewrite after the
  // build is what preserves cmd/* = 0755 there.
  if (process.platform !== 'win32') {
    const walk = (dir) => {
      fs.chmodSync(dir, 0o755);
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const rel = path.relative(stagingDir, full).split(path.sep).join('/');
        if (fs.statSync(full).isDirectory()) walk(full);
        else fs.chmodSync(full, rel.startsWith('cmd/') ? 0o755 : 0o644);
      }
    };
    walk(stagingDir);
  }
}

function runFnpack(fnpackBin, stagingDir, outputDir) {
  const args = ['build', '--nosign', '--directory', stagingDir];
  const result = spawnSync(fnpackBin, args, {
    cwd: outputDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180000,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw new BuildError(`执行 fnpack 失败：${result.error.message}`);
  if (result.status !== 0) {
    throw new BuildError(`fnpack build 失败（exit ${result.status}）；请查看上面的输出。`);
  }
  // The Windows 1.3.3 build had a false-success bug; never trust exit code 0
  // alone. The caller checks the output file as well.
  return result;
}

// ---------------------------------------------------------------------------
// Tiny USTAR tar reader/writer helpers. fnpack 1.3.4 writes plain USTAR (no PAX
// headers for our short paths), one gzip-compressed outer tar containing
// app.tgz + manifest + cmd/ + config/ + icons, and a gzipped tar for app.tgz.
// ---------------------------------------------------------------------------

function readCString(buffer, offset, length) {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buffer[end] !== 0) end += 1;
  return buffer.subarray(offset, end).toString('utf8');
}

function parseTar(buffer) {
  const entries = [];
  let offset = 0;
  let sawZero = false;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      sawZero = true;
      break;
    }
    let name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    if (prefix) name = `${prefix.replace(/\/+$/, '')}/${name}`;
    name = name.replace(/^\.\//, '');
    const modeText = readCString(header, 100, 8).trim();
    const sizeText = readCString(header, 124, 12).trim();
    const typeFlag = String.fromCharCode(header[156] || 48);
    const magic = readCString(header, 257, 6);
    if (!name) throw new BuildError(`tar 解析失败：偏移 ${offset} 处没有文件名`);
    if (!/^ustar/.test(magic) && magic !== '') {
      throw new BuildError(`tar 解析失败：不支持的 tar 格式（magic=${JSON.stringify(magic)}）`);
    }
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0) throw new BuildError(`tar 解析失败：${name} 的 size 非法`);
    const dataStart = offset + 512;
    if (dataStart + size > buffer.length) throw new BuildError(`tar 解析失败：${name} 数据越界`);
    entries.push({
      name: typeFlag === '5' ? name.replace(/\/+$/, '') : name,
      mode: modeText ? Number.parseInt(modeText, 8) : 0,
      size,
      typeFlag,
      magic,
      header: Buffer.from(header),
      headerOffset: offset,
      dataStart,
      data: buffer.subarray(dataStart, dataStart + size),
    });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (!sawZero) throw new BuildError('tar 解析失败：没有找到结尾的零块');
  return entries;
}

function writeOctalField(buffer, offset, length, value) {
  const text = `${value.toString(8).padStart(length - 1, '0')}\0`;
  if (text.length !== length) throw new BuildError('tar 字段写入长度错误');
  buffer.write(text, offset, length, 'ascii');
}

function makeHeader(originalHeader, mode, size) {
  const header = Buffer.from(originalHeader);
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 124, 12, size);
  // Checksum is computed with the checksum field itself treated as spaces.
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  const text = `${sum.toString(8).padStart(6, '0')}\0 `;
  header.write(text, 148, 8, 'ascii');
  return header;
}

// Rebuild a tar from parsed entries (original headers preserved; mode, size
// and checksum recomputed). Used only for the two small fnpack tarballs.
function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = entry.data;
    chunks.push(makeHeader(entry.header, entry.mode, data.length));
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function expectedMode(entry) {
  if (entry.typeFlag === '5') return 0o755;
  if (entry.name.startsWith('cmd/')) return 0o755;
  return 0o644;
}

function assertPlainTar(entries, label) {
  for (const entry of entries) {
    if (!['0', '\0', '5'].includes(entry.typeFlag)) {
      throw new BuildError(
        `${label} 中出现未预期的 tar 条目类型 ${JSON.stringify(entry.typeFlag)}（${entry.name}）；` +
          '无法安全修正权限位，请检查 fnpack 版本或输出。',
      );
    }
  }
}

// fnpack's Windows build writes 0666 for every file in both tarballs and loses
// the +x bit on cmd/*. Linux builds record 0644/0755 from the source checkout.
// Rebuild both tarballs with Linux-equivalent modes (app files 0644, dirs
// 0755, cmd/* 0755), then update the manifest's MD5 of app.tgz, so the result
// is identical in shape to a Linux-built package and has no world-writable
// compose/config files in the installed target.
function normaliseBuiltFpk(builtBuffer) {
  const outerEntries = parseTar(zlib.gunzipSync(builtBuffer));
  assertPlainTar(outerEntries, '外层 FPK');
  const byName = new Map(outerEntries.map((entry) => [entry.name, entry]));
  const appEntry = byName.get('app.tgz');
  const manifestEntry = byName.get('manifest');
  if (!appEntry || !manifestEntry) throw new BuildError('fnpack 产物缺少 app.tgz 或 manifest');

  const appEntries = parseTar(zlib.gunzipSync(appEntry.data));
  assertPlainTar(appEntries, 'app.tgz');
  const normalisedAppEntries = appEntries.map((entry) => ({
    ...entry,
    mode: entry.typeFlag === '5' || (entry.mode & 0o111) ? 0o755 : 0o644,
  }));
  const newAppTgz = zlib.gzipSync(buildTar(normalisedAppEntries), { level: 9 });
  const newChecksum = createHash('md5').update(newAppTgz).digest('hex');

  let manifestText = manifestEntry.data.toString('utf8');
  const checksumRe = /^(\s*checksum\s*=\s*)[0-9a-fA-F]{32}([ \t]*\r?)$/m;
  if (!checksumRe.test(manifestText)) throw new BuildError('fnpack 生成的 manifest 中没有 checksum 字段，无法安全重打包 app.tgz');
  manifestText = manifestText.replace(checksumRe, (_match, prefix, suffix) => `${prefix}${newChecksum}${suffix}`);
  const newManifest = Buffer.from(manifestText, 'utf8');

  const rebuiltEntries = outerEntries.map((entry) => {
    if (entry.name === 'app.tgz') return { ...entry, mode: 0o644, data: newAppTgz };
    if (entry.name === 'manifest') return { ...entry, mode: 0o644, data: newManifest };
    return { ...entry, mode: expectedMode(entry) };
  });
  return zlib.gzipSync(buildTar(rebuiltEntries), { level: 9 });
}

// ---------------------------------------------------------------------------
// Verification of the final package (after mode normalisation).
// ---------------------------------------------------------------------------

function assert(condition, message) {
  if (!condition) throw new BuildError(`FPK 校验失败：${message}`);
}

function pngInfo(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert(buffer.length > 33 && buffer.subarray(0, 8).equals(signature), 'PNG 文件头无效');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), bytes: buffer.length };
}

function verifyFpk(fpkBuffer, manifestInfo) {
  const outerTar = zlib.gunzipSync(fpkBuffer);
  const entries = parseTar(outerTar);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const required = [
    'app.tgz',
    'manifest',
    'config/privilege',
    'config/resource',
    'ICON.PNG',
    'ICON_256.PNG',
    'wizard/install',
  ];
  for (const name of required) assert(byName.has(name), `缺少 ${name}`);
  for (const name of REQUIRED_LIFECYCLE_SCRIPTS) assert(byName.has(`cmd/${name}`), `缺少 cmd/${name}`);

  for (const entry of entries) {
    assert(entry.mode === expectedMode(entry), `${entry.name} 的权限为 ${entry.mode.toString(8)}，应为 ${expectedMode(entry).toString(8)}`);
  }

  // fnpack 1.3.4 re-emits the manifest with aligned `key = value` lines and
  // CRLF line endings (and appends its own `checksum` field), so parse it
  // rather than comparing literal bytes. Scripts/config/wizard below are
  // copied verbatim and still checked for LF.
  const manifestText = byName.get('manifest').data.toString('utf8').replace(/^\uFEFF/, '');
  const manifestFields = new Map();
  for (const line of manifestText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    manifestFields.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  assert(manifestFields.get('appname') === manifestInfo.appname, 'manifest.appname 与预期不一致');
  assert(manifestFields.get('version') === manifestInfo.version, 'manifest.version 与预期不一致');
  assert(manifestFields.get('platform') === manifestInfo.platform, 'manifest.platform 与预期不一致');
  assert(manifestFields.get('display_name') === '巡影（测试）', 'manifest.display_name 编码或内容不正确');
  assert(manifestFields.get('service_port') === '${wizard_port}', 'manifest.service_port 应使用 ${wizard_port}');
  assert(manifestFields.get('checkport') === 'true', 'manifest.checkport 应为 true');
  assert(manifestFields.get('source') === 'thirdparty', 'manifest.source 应为 thirdparty');
  const manifestChecksum = manifestFields.get('checksum') || '';
  assert(/^[0-9a-f]{32}$/.test(manifestChecksum), 'manifest.checksum 缺失或格式不正确');
  const actualAppChecksum = createHash('md5').update(byName.get('app.tgz').data).digest('hex');
  assert(manifestChecksum === actualAppChecksum, `manifest.checksum 与 app.tgz 的 MD5 不一致（${manifestChecksum} != ${actualAppChecksum}）`);

  for (const [name, dims] of [
    ['ICON.PNG', 64],
    ['ICON_256.PNG', 256],
  ]) {
    const info = pngInfo(byName.get(name).data);
    assert(info.width === dims && info.height === dims, `${name} 应为 ${dims}x${dims}，实际 ${info.width}x${info.height}`);
    assert(info.bytes <= 1024 * 1024, `${name} 超过 1024 KB`);
  }

  let privilege;
  let resource;
  try {
    privilege = JSON.parse(byName.get('config/privilege').data.toString('utf8'));
    resource = JSON.parse(byName.get('config/resource').data.toString('utf8'));
  } catch (error) {
    throw new BuildError(`FPK 校验失败：config/privilege 或 config/resource 不是合法 JSON（${error.message}）`);
  }
  assert(privilege?.defaults?.['run-as'] === 'package', 'config/privilege 应使用 package 运行身份');
  assert(
    resource?.['docker-project']?.projects?.[0]?.name === manifestInfo.appname &&
      resource?.['docker-project']?.projects?.[0]?.path === 'docker',
    'config/resource 的 docker-project 未指向独立的 mediary-scout-test 项目',
  );

  // Lifecycle scripts must be LF and executable. Also ensure the shared helper
  // is present and sourced by main.
  for (const name of REQUIRED_LIFECYCLE_SCRIPTS) {
    const entry = byName.get(`cmd/${name}`);
    assert(!entry.data.includes(0x0d), `cmd/${name} 含 CR（应为 LF）`);
    assert(entry.data.subarray(0, 2).toString('ascii') === '#!', `cmd/${name} 缺少 shebang`);
  }
  assert(byName.has('cmd/_common.sh'), '缺少 cmd/_common.sh');
  assert(byName.get('cmd/main').data.toString('utf8').includes('_common.sh'), 'cmd/main 未加载 _common.sh');
  assert(byName.has('LICENSE'), '缺少 LICENSE');

  // Wizard JSON is consumed by App Center, not by fnpack; parse it here so a
  // malformed form or a regex that rejects its own default can never ship.
  let installWizard;
  let uninstallWizard;
  try {
    installWizard = JSON.parse(byName.get('wizard/install').data.toString('utf8'));
    uninstallWizard = JSON.parse(byName.get('wizard/uninstall').data.toString('utf8'));
  } catch (error) {
    throw new BuildError(`FPK 校验失败：wizard 文件不是合法 JSON（${error.message}）`);
  }
  assert(Array.isArray(installWizard) && installWizard.length > 0, 'wizard/install 应为非空步骤数组');
  assert(Array.isArray(uninstallWizard), 'wizard/uninstall 应为步骤数组');
  const wizardFields = new Map();
  for (const step of installWizard) {
    assert(step && typeof step.stepTitle === 'string' && Array.isArray(step.items), 'wizard/install 步骤结构不合法');
    for (const item of step.items) {
      if (!item || typeof item !== 'object') throw new BuildError('FPK 校验失败：wizard/install 含非法表单项');
      if (item.type === 'tips') continue;
      assert(typeof item.field === 'string' && item.field.startsWith('wizard_'), `wizard/install 字段应使用 wizard_ 前缀：${item.field}`);
      const value = String(item.initValue ?? '');
      for (const rule of item.rules || []) {
        if (rule.required) assert(value.length > 0, `wizard/install 字段 ${item.field} 必填但默认值为空`);
        if (rule.pattern) {
          let regex;
          try {
            regex = new RegExp(rule.pattern);
          } catch (error) {
            throw new BuildError(`wizard/install 字段 ${item.field} 的正则无法编译：${error.message}`);
          }
          assert(regex.test(value), `wizard/install 字段 ${item.field} 的默认值 ${JSON.stringify(value)} 不满足校验规则`);
        }
      }
      wizardFields.set(item.field, item);
    }
  }
  for (const field of [
    'wizard_port',
    'wizard_public_base_url',
    'wizard_data_dir',
    'wizard_strm_dir',
    'wizard_web_image',
    'wizard_postgres_image',
    'wizard_pansou_image',
  ]) {
    assert(wizardFields.has(field), `wizard/install 缺少字段 ${field}`);
  }
  assert(wizardFields.get('wizard_port').initValue === '3010', 'wizard_port 默认值应为 3010');
  assert(wizardFields.get('wizard_web_image').initValue === 'mediary-scout-fnos-web:latest', 'wizard_web_image 默认值应为独立镜像');
  const installWizardText = byName.get('wizard/install').data.toString('utf8');
  assert(!installWizardText.includes('\r'), 'wizard/install 含 CR（应为 LF）');

  // Inspect the nested app.tgz: compose, channels env and UI entry must be
  // present; the compose must stay isolated from the existing deployment.
  let appEntries;
  try {
    appEntries = parseTar(zlib.gunzipSync(byName.get('app.tgz').data));
  } catch (error) {
    throw new BuildError(`FPK 校验失败：app.tgz 无法解压/解析（${error.message}）`);
  }
  const appByName = new Map(appEntries.map((entry) => [entry.name, entry]));
  for (const name of ['docker/docker-compose.yaml', 'docker/pansou.channels.env', 'ui/config', 'ui/images/icon_64.png', 'ui/images/icon_256.png']) {
    assert(appByName.has(name), `app.tgz 缺少 ${name}`);
  }
  for (const entry of appEntries) {
    assert(
      entry.mode === (entry.typeFlag === '5' ? 0o755 : 0o644),
      `app.tgz 中 ${entry.name} 的权限为 ${entry.mode.toString(8)}，应已规范为 0755(目录)/0644(文件)`,
    );
  }
  const composeText = appByName.get('docker/docker-compose.yaml').data.toString('utf8');
  assert(!composeText.includes('\r'), 'docker-compose.yaml 含 CR（应为 LF）');
  assert(composeText.includes('name: mediary-scout-test'), 'compose 项目名不是 mediary-scout-test');
  for (const container of EXPECTED_CONTAINERS) {
    assert(composeText.includes(`container_name: ${container}`), `compose 缺少 container_name: ${container}`);
  }
  assert(composeText.includes('${wizard_web_image:-mediary-scout-fnos-web:latest}'), 'compose 的 web 镜像不是独立镜像默认值');
  assert(!/image:\s*mediary-scout-web:latest/.test(composeText), 'compose 不得使用现有的 mediary-scout-web:latest');
  assert(composeText.includes('${wizard_port:-${TRIM_SERVICE_PORT:-3010}}:3000'), 'compose 端口默认值/变量不正确');
  assert(composeText.includes('${wizard_data_dir:-${TRIM_PKGVAR}/data}'), 'compose 数据目录默认值/变量不正确');
  assert(composeText.includes('${wizard_strm_dir:-${TRIM_PKGVAR}/strm}'), 'compose STRM 目录默认值/变量不正确');
  assert(composeText.includes('${wizard_public_base_url:-}'), 'compose 播放地址变量不正确');
  const composeServicesText = composeText
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert(!/\b(?:updater|cloudflared)\b/i.test(composeServicesText), 'compose 不应包含 updater / cloudflared 服务');

  let uiConfig;
  try {
    uiConfig = JSON.parse(appByName.get('ui/config').data.toString('utf8'));
  } catch (error) {
    throw new BuildError(`FPK 校验失败：app/ui/config 不是合法 JSON（${error.message}）`);
  }
  const entry = uiConfig?.['.url']?.['mediary-scout-test.main'];
  assert(entry && entry.port === '${wizard_port}' && entry.url === '/', 'app/ui/config 入口应使用 ${wizard_port} 并指向 /');
  assert(entry.type === 'url', 'app/ui/config 入口类型应为 url');
  for (const name of ['ui/images/icon_64.png', 'ui/images/icon_256.png']) {
    const png = pngInfo(appByName.get(name).data);
    const want = name.endsWith('64.png') ? 64 : 256;
    assert(png.width === want && png.height === want, `${name} 尺寸应为 ${want}px`);
  }
  assert(appByName.get('docker/pansou.channels.env').data.toString('utf8').includes('ENABLED_PLUGINS='), 'PanSou 频道配置为空');

  return { outerEntries: entries, appEntries };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 18) {
    throw new BuildError(`需要 Node.js 18 或更新版本（当前 ${process.version}）；本仓库要求 Node >= 22.13。`);
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  if (!fs.existsSync(path.join(APP_DIR, 'manifest'))) {
    throw new BuildError(`找不到 FPK 工程：${APP_DIR}`);
  }
  const manifest = readManifest(path.join(APP_DIR, 'manifest'));
  const fnpack = await resolveFnpack(options);
  log(`构建 ${manifest.appname} ${manifest.version}（目标 platform=${manifest.platform}，未签名开发测试包）`);

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mediary-fnos-fpk-'));
  const stagingDir = path.join(workRoot, 'stage');
  const fnpackOutDir = path.join(workRoot, 'fnpack-out');
  let success = false;
  try {
    fs.mkdirSync(fnpackOutDir, { recursive: true });
    stagePayload(stagingDir);
    log(`staging：${stagingDir}`);
    runFnpack(fnpack.bin, stagingDir, fnpackOutDir);

    const builtPath = path.join(fnpackOutDir, `${manifest.appname}.fpk`);
    if (!fs.existsSync(builtPath)) {
      throw new BuildError(
        'fnpack 返回成功但没有生成 .fpk（Windows 旧版 fnpack 存在退出码为 0 的假成功 bug）。' +
          '请检查上方输出、fnpack 版本（应为 1.3.4）以及杀毒软件/临时目录权限。',
      );
    }
    const built = fs.readFileSync(builtPath);
    if (built.length < 4096) throw new BuildError(`fnpack 生成的 .fpk 过小（${built.length} 字节）`);

    log('规范 tar 权限位（cmd/* = 0755，app 文件/配置 = 0644，目录 = 0755）并更新 app.tgz 校验和…');
    const finalBuffer = normaliseBuiltFpk(built);
    const verified = verifyFpk(finalBuffer, manifest);

    const outDir = options.outDir;
    fs.mkdirSync(outDir, { recursive: true });
    const finalName = `${manifest.appname}-${manifest.version}-${manifest.platform}.fpk`;
    const finalPath = path.join(outDir, finalName);
    const tmpFinal = `${finalPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFinal, finalBuffer);
    fs.rmSync(finalPath, { force: true });
    fs.renameSync(tmpFinal, finalPath);

    success = true;
    log('');
    log('构建成功（未签名，仅供本机自用测试）。');
    log(`  产物：${finalPath}`);
    log(`  大小：${formatBytes(finalBuffer.length)}（${finalBuffer.length} 字节）`);
    log(`  SHA-256：${sha256(finalBuffer)}`);
    log(`  校验：${verified.outerEntries.length} 个外层条目，${verified.appEntries.length} 个 app 条目；9 个生命周期脚本均为 0755 且 LF`);
    log(`  版本：${manifest.version}；目标平台：${manifest.platform}；默认端口：3010（wizard_port）；默认数据目录：\${TRIM_PKGVAR}/data；默认 STRM 目录：\${TRIM_PKGVAR}/strm`);
    log('');
    log('提醒：');
    log('  - 这是未签名的开发测试包，不要上架/公开分发；安装时系统会显示未经验证的安全提示。');
    log('  - 安装前请先在飞牛上准备独立镜像 mediary-scout-fnos-web:latest；compose 不会在 NAS 上构建镜像。');
    log('  - 安装/卸载说明与风险边界见 docs/fnos-fpk.md。');
    log('  - 本脚本不会连接或修改飞牛上的任何部署。');
  } finally {
    if (options.keepStaging) {
      log(`临时目录已保留：${workRoot}`);
    } else {
      try {
        fs.rmSync(workRoot, { recursive: true, force: true });
      } catch (cleanupError) {
        log(`警告：清理临时目录失败（不影响产物）：${cleanupError.message}`);
      }
    }
    if (!success) process.exitCode = 1;
  }
}

main().catch((error) => {
  const message = error instanceof BuildError ? error.message : error?.stack || String(error);
  process.stderr.write(`\n构建失败：${message}\n`);
  process.exitCode = 1;
});
