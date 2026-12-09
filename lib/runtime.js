import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ClipError } from './errors.js';

export function walkFiles(root, predicate = () => true) {
  const results = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && predicate(full)) results.push(full);
    }
  }
  return results;
}

const DATA_PARENT_NAMES = ['xwechat_files', 'WeChat Files'];
const DOCUMENT_NAMES = ['Documents', '文档'];
const SKIP_SCAN_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  'recovery',
  'perflogs',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'node_modules',
  '.git',
  'appdata',
  'temp',
  'tmp',
]);

/** 盘符扫描的默认边界：避免启动时长时间遍历磁盘。 */
export const SCAN_DEFAULTS = { maxDepth: 3, maxDirs: 800, budgetMs: 2000 };

function isDir(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function readDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** 微信 4.x 的 db_storage 下固定有 session/message/contact 子目录。 */
function looksLikeDbStorage(dir) {
  if (!isDir(dir)) return false;
  return ['session', 'message', 'contact'].some((child) => isDir(path.join(dir, child)));
}

/** 兼容显式配置：允许指向任何包含 .db 文件的目录（历史配置可能不是 db_storage）。 */
function isWechatDbDir(candidate) {
  if (!candidate || !fs.existsSync(candidate)) return false;
  if (looksLikeDbStorage(candidate)) return true;
  return walkFiles(candidate, (file) => file.toLowerCase().endsWith('.db')).length > 0;
}

/**
 * 把一个候选根目录归一成真正的 db_storage 目录。接受：
 * db_storage 本身、<wxid>/db_storage、xwechat_files 根、或其父目录（微信设置里选的“文件保存位置”）。
 * 同一根下存在多个账号目录时，取 db_storage 修改时间最新的一个。
 */
export function resolveDataRoot(candidate) {
  if (typeof candidate !== 'string') return null;
  const text = candidate.trim().replace(/^"(.*)"$/, '$1');
  if (!text) return null;
  const start = path.normalize(text);
  if (looksLikeDbStorage(start)) return { dir: path.resolve(start), accounts: 1 };

  const bases = [start];
  for (const name of DATA_PARENT_NAMES) bases.push(path.join(start, name));
  for (const base of bases) {
    if (looksLikeDbStorage(base)) return { dir: path.resolve(base), accounts: 1 };
    if (!isDir(base)) continue;
    const accounts = [];
    for (const entry of readDirSafe(base)) {
      if (!entry.isDirectory()) continue;
      const direct = path.join(base, entry.name);
      const dbDir = looksLikeDbStorage(direct) ? direct : path.join(direct, 'db_storage');
      if (!looksLikeDbStorage(dbDir)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(dbDir).mtimeMs;
      } catch {
        mtime = 0;
      }
      accounts.push({ dir: dbDir, mtime });
    }
    if (!accounts.length) continue;
    accounts.sort((left, right) => right.mtime - left.mtime);
    return { dir: path.resolve(accounts[0].dir), accounts: accounts.length };
  }
  return null;
}

/** 微信 4.x 客户端把“文件保存位置”记录在 %APPDATA%/Tencent/xwechat/config 下的小 ini 里。 */
export function wechatConfigDirs() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return [path.join(appData, 'Tencent', 'xwechat', 'config')];
}

/** 读取微信自身配置中记录的数据根目录（UTF-8 文本，单行绝对路径）。 */
export function wechatConfigRoots({ configDirs } = {}) {
  const roots = [];
  for (const dir of configDirs || wechatConfigDirs()) {
    if (!isDir(dir)) continue;
    for (const entry of readDirSafe(dir)) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > 4096) continue;
      let text = '';
      try {
        text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
      } catch {
        continue;
      }
      if (!/^[A-Za-z]:[\\/]/.test(text) || text.length > 1024) continue;
      roots.push({ root: text, from: file });
    }
  }
  return roots;
}

/** 当前存在的盘符（A:\\ 至 Z:\\）。 */
export function fixedDrives() {
  const drives = [];
  for (let code = 65; code <= 90; code += 1) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (isDir(drive)) drives.push(drive);
  }
  return drives;
}

/**
 * 有界广度优先扫描：查找名为 xwechat_files / WeChat Files 的目录。
 * 默认最多 3 层、每个盘符 800 个目录、总耗时 2000ms，超限即截断返回。
 */
export function scanForDataDirs({ drives, maxDepth = SCAN_DEFAULTS.maxDepth, maxDirs = SCAN_DEFAULTS.maxDirs, budgetMs = SCAN_DEFAULTS.budgetMs } = {}) {
  const startedAt = Date.now();
  const hits = [];
  const visited = [];
  let truncated = false;
  const roots = drives || fixedDrives();
  for (const drive of roots) {
    const queue = [{ dir: drive, depth: 0 }];
    let count = 0;
    while (queue.length) {
      if (Date.now() - startedAt > budgetMs) {
        truncated = true;
        break;
      }
      const { dir, depth } = queue.shift();
      count += 1;
      if (count > maxDirs) {
        truncated = true;
        break;
      }
      visited.push(dir);
      const base = path.basename(dir).toLowerCase();
      if (DATA_PARENT_NAMES.some((name) => name.toLowerCase() === base)) {
        hits.push(dir);
        continue;
      }
      if (depth >= maxDepth) continue;
      for (const entry of readDirSafe(dir)) {
        if (!entry.isDirectory()) continue;
        if (SKIP_SCAN_NAMES.has(entry.name.toLowerCase())) continue;
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }
    if (truncated) break;
  }
  return { hits, visited, truncated };
}

/** 默认路径：用户文档下的 xwechat_files / WeChat Files（保留原有探测作为回退）。 */
function wechatDbCandidates() {
  const candidates = [];
  for (const docName of DOCUMENT_NAMES) {
    const doc = path.join(os.homedir(), docName);
    for (const parentName of DATA_PARENT_NAMES) {
      const parent = path.join(doc, parentName);
      if (!fs.existsSync(parent)) continue;
      for (const entry of readDirSafe(parent)) {
        if (!entry.isDirectory()) continue;
        candidates.push(path.join(parent, entry.name, 'db_storage'));
        candidates.push(path.join(parent, entry.name, 'Msg'));
      }
      candidates.push(parent);
    }
  }
  return candidates;
}

/**
 * 运行时路径与数据目录。所有产物（keys/decrypted/result 等）都落在 dataDir 内，
 * 绝不写入插件包目录。
 */
export function createRuntime({ config }) {
  const paths = {
    dataDir: config.dataDir,
    keysFile: config.keysFile,
    decryptedDir: config.decryptedDir,
    keyToolPath: config.keyToolPath,
  };

  function hasSnapshot(dir) {
    return fs.existsSync(path.join(dir, 'session', 'session.db'));
  }

  /**
   * 读取时实际使用的快照目录：默认布局 <dataDir>/decrypted/wechat 不存在、
   * 但旧版布局 <dataDir>/data/decrypted 存在时，自动回退到旧目录（无需 junction）。
   * 仅当 decryptedDir 仍是默认值时生效，显式配置的路径不会被覆盖。
   */
  function decryptedDirForRead() {
    if (hasSnapshot(paths.decryptedDir)) return paths.decryptedDir;
    const isDefault = path.normalize(paths.decryptedDir) === path.normalize(path.join(paths.dataDir, 'decrypted', 'wechat'));
    if (isDefault) {
      const legacy = path.join(paths.dataDir, 'data', 'decrypted');
      if (hasSnapshot(legacy)) return legacy;
    }
    return paths.decryptedDir;
  }

  function ensureDirs() {
    fs.mkdirSync(paths.dataDir, { recursive: true });
    fs.mkdirSync(path.dirname(paths.keysFile), { recursive: true });
    fs.mkdirSync(path.dirname(paths.decryptedDir), { recursive: true });
  }

  /**
   * 定位微信数据库目录，优先级：
   * 1. 显式配置 wechatDbDir / 环境变量 WECHAT_DB_DIR（最高优先级覆盖，不做自动发现）
   * 2. 微信客户端自身记录的数据根目录（%APPDATA%/Tencent/xwechat/config 下的小 ini）
   * 3. 常见盘符有界扫描（找 xwechat_files / WeChat Files，最多 3 层）
   * 4. 默认路径（用户文档下的 xwechat_files / WeChat Files）
   * 全部失败时抛 WECHAT_DB_NOT_FOUND，details.tried 列出尝试过的位置。
   */
  function locateWechatDb({ configDirs, drives } = {}) {
    const tried = [];
    const explicit = config.wechatDbDir || process.env.WECHAT_DB_DIR || '';
    if (explicit) {
      if (isWechatDbDir(explicit)) {
        return { dir: path.resolve(explicit), source: config.wechatDbDir ? 'config.wechatDbDir' : 'env.WECHAT_DB_DIR' };
      }
      throw new ClipError('WECHAT_DB_NOT_FOUND', `config.wechatDbDir 指向的目录不是微信数据库目录：${explicit}。请指向微信 4.x 的 db_storage 目录。`, {
        details: { tried: [`[显式配置] ${explicit}：不是微信数据库目录`] },
      });
    }

    const roots = wechatConfigRoots({ configDirs });
    for (const item of roots) {
      tried.push(`[微信配置] ${item.from} -> ${item.root}`);
      const found = resolveDataRoot(item.root);
      if (found) return { dir: found.dir, source: 'wechat-config' };
    }
    if (!roots.length) {
      const dirs = configDirs || wechatConfigDirs();
      tried.push(`[微信配置] ${dirs.join('、')}：未找到数据目录记录`);
    }

    const scanned = scanForDataDirs({ drives });
    for (const hit of scanned.hits.slice(0, 10)) {
      tried.push(`[盘符扫描] ${hit}`);
      const found = resolveDataRoot(hit);
      if (found) return { dir: found.dir, source: 'drive-scan' };
    }
    if (!scanned.hits.length) {
      const driveList = (drives || fixedDrives()).join('、');
      tried.push(`[盘符扫描] ${driveList}：未发现 xwechat_files / WeChat Files（已扫描 ${scanned.visited.length} 个目录${scanned.truncated ? '，超出边界提前截断' : ''}）`);
    }

    for (const candidate of wechatDbCandidates()) {
      tried.push(`[默认路径] ${candidate}`);
      if (isWechatDbDir(candidate)) return { dir: path.resolve(candidate), source: 'default' };
    }

    throw new ClipError(
      'WECHAT_DB_NOT_FOUND',
      '未找到微信 4.x 数据库目录（已依次尝试：显式配置 → 微信自身配置 → 常见盘符扫描 → 默认路径）。请确认微信 PC 已登录并运行，或在插件配置中设置 wechatDbDir（通常是 …/xwechat_files/<wxid>/db_storage）。',
      { details: { tried: tried.slice(0, 20) } },
    );
  }

  function baseEnv(wechatDbDir) {
    const env = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      WECHAT_DATA_DIR: paths.dataDir,
      KEYS_FILE: paths.keysFile,
      DECRYPTED_DIR: paths.decryptedDir,
      RESULT_FILE: path.join(paths.dataDir, 'result.json'),
      KEY_TOOL: config.keyToolPath || '',
    };
    if (wechatDbDir) env.WECHAT_DB_DIR = wechatDbDir;
    return env;
  }

  function decryptedDbs() {
    const root = decryptedDirForRead();
    return walkFiles(root, (file) => file.toLowerCase().endsWith('.db'))
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .sort();
  }

  return { paths, ensureDirs, locateWechatDb, baseEnv, decryptedDbs, decryptedDirForRead, walkFiles };
}
