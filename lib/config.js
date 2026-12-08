import os from 'node:os';
import path from 'node:path';

/** 默认数据目录：Windows 用 %LOCALAPPDATA%\\dsh-wechat-parser，其他平台用 ~/.dsh-wechat-parser。 */
export function defaultDataDir() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'dsh-wechat-parser');
  }
  return path.join(os.homedir(), '.dsh-wechat-parser');
}

function resolveUserPath(value, base) {
  if (typeof value !== 'string') return '';
  const text = value.trim().replace(/^"(.*)"$/, '$1');
  if (!text) return '';
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    return path.join(os.homedir(), text.slice(2));
  }
  return path.isAbsolute(text) ? path.normalize(text) : path.resolve(base || process.cwd(), text);
}

function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(number, max));
}

/**
 * 把插件配置规范化为绝对路径。全部字段可省略：
 * dataDir 缺省为 defaultDataDir()，keysFile / decryptedDir 缺省落在 dataDir 内。
 */
export function resolveConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const dataDir = resolveUserPath(source.dataDir, process.cwd()) || defaultDataDir();
  const decryptedDir = resolveUserPath(source.decryptedDir, dataDir) || path.join(dataDir, 'decrypted', 'wechat');
  const keysFile = resolveUserPath(source.keysFile, dataDir) || path.join(dataDir, 'keys', 'all_keys.json');
  const keyToolPath = resolveUserPath(source.keyToolPath, process.cwd());
  const config = {
    pythonPath: typeof source.pythonPath === 'string' ? source.pythonPath.trim() : '',
    wechatDbDir: resolveUserPath(source.wechatDbDir, process.cwd()),
    dataDir,
    decryptedDir,
    keysFile,
    keyToolPath,
    defaultLimit: clampInt(source.defaultLimit, 50, 1, 1000),
    snapshotTimeoutMs: clampInt(source.snapshotTimeoutMs, 900000, 60000, 3600000),
  };
  return { config, warnings: [] };
}
