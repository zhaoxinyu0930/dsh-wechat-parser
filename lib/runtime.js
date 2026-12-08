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

function isWechatDbDir(candidate) {
  if (!candidate || !fs.existsSync(candidate)) return false;
  for (const child of ['session', 'message', 'contact']) {
    if (fs.existsSync(path.join(candidate, child)) && fs.statSync(path.join(candidate, child)).isDirectory()) return true;
  }
  return walkFiles(candidate, (file) => file.toLowerCase().endsWith('.db')).length > 0;
}

function wechatDbCandidates() {
  const candidates = [];
  const documents = [path.join(os.homedir(), 'Documents'), path.join(os.homedir(), '文档')];
  for (const doc of documents) {
    for (const parentName of ['xwechat_files', 'WeChat Files']) {
      const parent = path.join(doc, parentName);
      if (!fs.existsSync(parent)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(parent, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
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

  function locateWechatDb() {
    const tried = [];
    const explicit = config.wechatDbDir || process.env.WECHAT_DB_DIR || '';
    if (explicit) {
      if (isWechatDbDir(explicit)) return { dir: path.resolve(explicit), source: 'config.wechatDbDir' };
      throw new ClipError('WECHAT_DB_NOT_FOUND', `config.wechatDbDir 指向的目录不是微信数据库目录：${explicit}。请指向微信 4.x 的 db_storage 目录。`);
    }
    for (const candidates of wechatDbCandidates()) {
      tried.push(candidates);
      if (isWechatDbDir(candidates)) return { dir: path.resolve(candidates), source: 'auto' };
    }
    throw new ClipError(
      'WECHAT_DB_NOT_FOUND',
      '未找到微信 4.x 数据库目录。请确认微信 PC 已登录并运行，或在插件配置中设置 wechatDbDir（通常是 文档/xwechat_files/<wxid>/db_storage）。',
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
