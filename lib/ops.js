import fs from 'node:fs';
import path from 'node:path';

import { ClipError } from './errors.js';
import { parseKeyToolSummary, parseScriptResult, runProcess, tail } from './runner.js';

const READ_TIMEOUT_MS = 300000;

/**
 * 业务操作层：把 4 个工具语义映射到包内 Python 脚本（wechat_read.py 只读解析、
 * wcdb_key_tool_windows.py 提取密钥/解密），本身不实现任何解析逻辑。
 */
export function createOps({ config, runtime, assets, python, runner = runProcess }) {
  async function runPythonScript({ script, args = [], input, cwd, env, timeoutMs, label }) {
    const interpreter = await python.resolve();
    const result = await runner({
      command: interpreter.path,
      args: [...interpreter.args, script, ...args],
      input,
      cwd: cwd || runtime.paths.dataDir,
      env: env || runtime.baseEnv(),
      timeoutMs,
    });
    return { result, interpreter };
  }

  async function runRead(payload, timeoutMs = READ_TIMEOUT_MS) {
    const { result } = await runPythonScript({
      script: assets.scriptPath('wechat_read.py'),
      args: ['--stdin-driver'],
      input: JSON.stringify({ ...payload, decrypted_dir: runtime.decryptedDirForRead() }),
      timeoutMs,
      label: 'wechat_read.py',
    });
    const parsed = parseScriptResult(result, { label: `wechat_read.py ${payload.command}`, timeoutHint: `${timeoutMs}ms` });
    return parsed;
  }

  async function runKeyTool(args, { wechatDbDir, timeoutMs, label }) {
    const script = config.keyToolPath || assets.scriptPath('wcdb_key_tool_windows.py');
    return runPythonScript({
      script,
      args,
      cwd: runtime.paths.dataDir,
      env: runtime.baseEnv(wechatDbDir),
      timeoutMs,
      label,
    });
  }

  function keyToolFailure(result, { label, dbDir }) {
    const detail = tail(result.stderr, 600) || tail(result.stdout, 1000);
    return {
      ok: false,
      error: {
        code: 'SNAPSHOT_REFRESH_FAILED',
        message: `${label}失败（退出码 ${result.code}）。请确认微信 PC 已登录并保持运行、数据库目录正确（${dbDir}），且当前用户有读取权限。${detail ? ` 输出：${detail}` : ''}`,
      },
    };
  }

  /**
   * 刷新微信数据库快照：提取密钥 → 解密到 dataDir/decrypted/wechat。
   * force=false 且已有可用快照时直接复用，避免每次都花数分钟重新解密。
   */
  async function refreshSnapshot({ force = false, timeoutMs } = {}) {
    const startedAt = Date.now();
    runtime.ensureDirs();
    const snapshotDir = runtime.decryptedDirForRead();
    const sessionDb = path.join(snapshotDir, 'session', 'session.db');
    const reused = !force && fs.existsSync(runtime.paths.keysFile) && fs.existsSync(sessionDb);
    if (reused) {
      const dbs = runtime.decryptedDbs();
      return {
        ok: true,
        reused: true,
        db_dir: null,
        db_source: 'reuse',
        keys_file: runtime.paths.keysFile,
        decrypted_dir: snapshotDir,
        decrypted_dbs: dbs,
        db_count: dbs.length,
        failures: [],
        warnings: [],
        elapsed_ms: Date.now() - startedAt,
        message: '快照已存在且可用，直接复用；如需强制刷新请传 force=true。',
      };
    }
    const { dir: dbDir, source } = runtime.locateWechatDb();

    const budget = timeoutMs || config.snapshotTimeoutMs;
    const extract = await runKeyTool(
      ['extract', '--db-dir', dbDir, '--output', runtime.paths.keysFile],
      { wechatDbDir: dbDir, timeoutMs: budget, label: 'wcdb_key_tool_windows.py extract' },
    );
    if (extract.result.spawnError) return parseScriptResult(extract.result, { label: 'wcdb_key_tool_windows.py extract' });
    if (extract.result.timedOut) return keyToolFailure({ ...extract.result, code: 'timeout' }, { label: '提取密钥', dbDir });
    if (extract.result.code !== 0) return keyToolFailure(extract.result, { label: '提取密钥', dbDir });
    if (!fs.existsSync(runtime.paths.keysFile)) {
      return { ok: false, error: { code: 'KEYS_MISSING', message: `提取密钥后未找到密钥文件：${runtime.paths.keysFile}` } };
    }

    const decrypt = await runKeyTool(
      ['decrypt', '--db-dir', dbDir, '--keys', runtime.paths.keysFile, '--output', runtime.paths.decryptedDir],
      { wechatDbDir: dbDir, timeoutMs: budget, label: 'wcdb_key_tool_windows.py decrypt' },
    );
    if (decrypt.result.timedOut) return keyToolFailure({ ...decrypt.result, code: 'timeout' }, { label: '解密数据库', dbDir });
    if (decrypt.result.code !== 0) return keyToolFailure(decrypt.result, { label: '解密数据库', dbDir });

    const dbs = runtime.decryptedDbs();
    const summary = parseKeyToolSummary(decrypt.result.stdout);
    const failures = String(decrypt.result.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('SKIP:'))
      .map((line) => ({ db: line.slice(5).trim(), reason: '无密钥（可能未登录或数据库未产生）' }));
    const warnings = [];
    if (!dbs.some((item) => item === 'session/session.db')) {
      warnings.push('解密结果缺少 session/session.db，快照可能不完整；请确认微信已登录并保持运行后重试。');
    }
    return {
      ok: true,
      reused: false,
      db_dir: dbDir,
      db_source: source,
      keys_file: runtime.paths.keysFile,
      decrypted_dir: runtime.paths.decryptedDir,
      decrypted_dbs: dbs,
      db_count: dbs.length,
      summary,
      failures,
      warnings,
      elapsed_ms: Date.now() - startedAt,
    };
  }

  async function listSessions({ limit, keyword } = {}) {
    const payload = { command: 'sessions', limit: limit ?? config.defaultLimit, keyword: keyword || '' };
    return runRead(payload);
  }

  async function readMessages({ chat, limit, offset, since, until, order } = {}) {
    if (typeof chat !== 'string' || !chat.trim()) {
      throw new ClipError('INVALID_ARGS', 'chat 不能为空：请传会话 username（xxx@chatroom / wxid_…）或昵称/备注。');
    }
    const payload = {
      command: 'read',
      chat: chat.trim(),
      limit: limit ?? config.defaultLimit,
      offset: offset ?? 0,
      since: since || '',
      until: until || '',
      order: order || 'asc',
    };
    return runRead(payload);
  }

  async function searchMessages({ keyword, chat, since, until, sender, limit, maxScan, outPath, format, overwrite } = {}) {
    if (typeof keyword !== 'string' || !keyword.trim()) {
      throw new ClipError('INVALID_ARGS', 'keyword 不能为空。');
    }
    const base = {
      keyword: keyword.trim(),
      chat: chat || '',
      since: since || '',
      until: until || '',
      sender: sender || '',
      limit: limit ?? 100,
      max_scan: maxScan ?? 200000,
    };
    if (outPath) {
      return runRead({ ...base, command: 'export', out: outPath, format: format || '', overwrite: Boolean(overwrite) });
    }
    return runRead({ ...base, command: 'search' });
  }

  return { refreshSnapshot, listSessions, readMessages, searchMessages, runRead };
}
