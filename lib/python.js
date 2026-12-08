import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ClipError } from './errors.js';
import { runProcess } from './runner.js';
import { defaultDataDir } from './config.js';

const PROBE_TIMEOUT_MS = 25000;
const PROBE_CODE = 'import json, sqlite3, sys\ntry:\n    import zstandard\n    ok = True\nexcept Exception:\n    ok = False\nprint(json.dumps({"python": sys.version.split()[0], "zstandard": ok}))';

function existingFile(candidate) {
  try {
    return Boolean(candidate) && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function dshRuntimePythons() {
  const root = path.join(dshHome(), 'dsh-runtimes');
  const results = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const base = path.join(root, entry.name, 'dependencies', 'python');
    for (const rel of ['python.exe', 'python3.exe', 'python', path.join('bin', 'python3'), path.join('bin', 'python')]) {
      const candidate = path.join(base, rel);
      if (existingFile(candidate)) results.push(candidate);
    }
  }
  return results;
}

/**
 * Python 解释器发现：config.pythonPath 优先；否则依次探测
 * 数据目录内 venv、PATH（python/python3/py -3）、DSH 运行时自带的 Python。
 * 只有能 import zstandard 的解释器才被采用，否则返回可操作的 PYTHON_NO_ZSTD。
 */
export function createPythonResolver({ config, dataDir }) {
  let cached = null;
  const probes = new Map();

  function candidates() {
    const list = [];
    const push = (command, args = [], source = '') => {
      if (!command) return;
      list.push({ command, args, source, label: [command, ...args].join(' ') });
    };
    if (config.pythonPath) push(config.pythonPath, [], 'config.pythonPath');
    const venvRoot = path.join(dataDir, 'venv');
    push(path.join(venvRoot, 'Scripts', 'python.exe'), [], 'dataDir/venv');
    push(path.join(venvRoot, 'bin', 'python3'), [], 'dataDir/venv');
    const defaultVenvRoot = path.join(defaultDataDir(), 'venv');
    push(path.join(defaultVenvRoot, 'Scripts', 'python.exe'), [], '默认 venv');
    push(path.join(defaultVenvRoot, 'bin', 'python3'), [], '默认 venv');
    for (const envName of ['WECHAT_PYTHON', 'DSH_PYTHON']) {
      if (process.env[envName]) push(process.env[envName], [], `env.${envName}`);
    }
    push('python', [], 'PATH');
    push('python3', [], 'PATH');
    push('py', ['-3'], 'PATH');
    for (const candidate of dshRuntimePythons()) push(candidate, [], 'DSH runtime');
    const dedupe = new Set();
    return list.filter((item) => {
      const key = `${item.command}|${item.args.join(' ')}`;
      if (dedupe.has(key)) return false;
      dedupe.add(key);
      return true;
    });
  }

  async function probe(candidate) {
    const key = `${candidate.command}|${candidate.args.join(' ')}`;
    if (probes.has(key)) return probes.get(key);
    const result = await runProcess({
      command: candidate.command,
      args: [...candidate.args, '-c', PROBE_CODE],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    let info = { ok: false, python: null, zstandard: false, reason: '' };
    if (result.spawnError) {
      info.reason = result.spawnError.message;
    } else if (result.timedOut) {
      info.reason = '探测超时';
    } else {
      try {
        const parsed = JSON.parse(String(result.stdout || '').trim().split(/\r?\n/).pop());
        info = { ok: true, python: parsed.python, zstandard: Boolean(parsed.zstandard), reason: '' };
      } catch {
        info.reason = String(result.stderr || '').trim().slice(0, 300) || `退出码 ${result.code}`;
      }
    }
    probes.set(key, info);
    return info;
  }

  async function resolve() {
    if (cached) return cached;
    const list = candidates();
    const explicitCandidate = list.find((item) => item.source === 'config.pythonPath');
    if (explicitCandidate) {
      // 显式 pythonPath 是用户的强制选择：不可用或缺少 zstandard 时直接报错，绝不悄悄换解释器。
      const info = await probe(explicitCandidate);
      if (info.ok && info.zstandard) {
        cached = { path: explicitCandidate.command, args: explicitCandidate.args, version: info.python, source: explicitCandidate.source };
        return cached;
      }
      const reason = info.ok ? '无法 import zstandard' : info.reason;
      throw new ClipError(
        'PYTHON_NO_ZSTD',
        `config.pythonPath 指向的 Python（${explicitCandidate.label}）${info.ok ? '缺少 zstandard' : '不可用'}：${reason}。`
          + '显式 pythonPath 不会自动回退到其他解释器；请修正该路径，或删除 pythonPath 改用自动发现。'
          + '安装 zstandard：<该解释器> -m pip install zstandard',
        { details: { tried: [{ candidate: explicitCandidate.label, reason }], explicit: true } },
      );
    }
    const errors = [];
    for (const candidate of list) {
      const info = await probe(candidate);
      if (info.ok && info.zstandard) {
        cached = { path: candidate.command, args: candidate.args, version: info.python, source: candidate.source };
        return cached;
      }
      if (!info.ok) errors.push({ candidate: candidate.label, reason: info.reason });
      else errors.push({ candidate: candidate.label, reason: '无法 import zstandard' });
    }
    const tried = errors.map((item) => `${item.candidate}（${item.reason}）`);
    throw new ClipError(
      'PYTHON_NO_ZSTD',
      '未找到装有 zstandard 的 Python 解释器，微信 4.x 压缩消息无法读取。请配置 config.pythonPath 指向装有 zstandard 的解释器'
        + '（例如：python -m venv <dataDir>/venv 且 <dataDir>/venv/Scripts/pip install zstandard），或把该解释器加入 PATH。'
        + '已尝试：' + (tried.length ? tried.join('；') : '无候选解释器'),
      { details: { tried: errors } },
    );
  }

  function reset() {
    cached = null;
  }

  return { resolve, candidates, probe, reset, PROBE_CODE };
}
