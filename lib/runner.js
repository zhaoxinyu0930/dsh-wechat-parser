import { spawn } from 'node:child_process';

const MAX_STDOUT = 32 * 1024 * 1024;
const MAX_STDERR = 4 * 1024 * 1024;

/**
 * 运行子进程（数组传参、shell=false），支持 stdin 输入与超时。
 * 返回 { code, signal, stdout, stderr, timedOut, spawnError }，永不抛错。
 */
export function runProcess({ command, args = [], cwd, env, input, timeoutMs = 0 }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, shell: false });
    } catch (error) {
      resolve({ code: -1, signal: null, stdout: '', stderr: '', timedOut: false, spawnError: error });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {
            /* 进程可能已退出 */
          }
        }, timeoutMs)
      : null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_STDOUT) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR) stderr += chunk;
    });
    child.on('error', (error) => {
      finish({ code: -1, signal: null, stdout, stderr, timedOut, spawnError: error });
    });
    child.on('close', (code, signal) => {
      finish({ code: code === null ? -1 : code, signal, stdout, stderr, timedOut });
    });
    child.stdin.on('error', () => {
      /* 子进程可能未读取 stdin 即退出 */
    });
    if (typeof input === 'string') child.stdin.end(input, 'utf8');
    else child.stdin.end();
  });
}

function tail(text, limit = 800) {
  const value = String(text || '').trim();
  return value.length <= limit ? value : value.slice(value.length - limit);
}

function parseJsonFrom(text) {
  const value = String(text || '').trim();
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    /* 尝试从最后一行开始找 JSON */
  }
  const lines = value.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      return JSON.parse(line);
    } catch {
      /* 继续向上找 */
    }
  }
  return undefined;
}

/**
 * 解析 Python 脚本的 JSON 输出。脚本已把错误规整为 {"ok":false,"error":{...}}，
 * 这里只负责超时/崩溃等进程层错误；业务错误原样返回。
 */
export function parseScriptResult(result, { label, timeoutHint } = {}) {
  if (result.spawnError) {
    return {
      ok: false,
      error: {
        code: 'PYTHON_NOT_FOUND',
        message: `无法启动 Python 进程（${label || 'script'}）：${result.spawnError.message}。请检查 config.pythonPath，或安装 Python 并加入 PATH。`,
      },
    };
  }
  if (result.timedOut) {
    return {
      ok: false,
      error: {
        code: 'TIMEOUT',
        message: `${label || 'Python 脚本'}执行超时${timeoutHint ? `（${timeoutHint}）` : ''}。${tail(result.stderr) ? ` stderr: ${tail(result.stderr)}` : ''}`,
      },
    };
  }
  const parsed = parseJsonFrom(result.stdout);
  if (parsed && typeof parsed === 'object') return parsed;
  return {
    ok: false,
    error: {
      code: 'PYTHON_OUTPUT_INVALID',
      message: `${label || 'Python 脚本'}退出码 ${result.code}，且 stdout 不是合法 JSON。${tail(result.stderr) ? ` stderr: ${tail(result.stderr)}` : ''}${tail(result.stdout) ? ` stdout: ${tail(result.stdout)}` : ''}`,
    },
  };
}

/** 解析 wcdb_key_tool 的文本输出摘要（该脚本不输出 JSON）。 */
export function parseKeyToolSummary(stdout) {
  const summary = { success: null, failed: null, total: null };
  const line = String(stdout || '').match(/结果:\s*(\d+)\s*成功,\s*(\d+)\s*失败,\s*共\s*(\d+)\s*个/);
  if (line) {
    summary.success = Number(line[1]);
    summary.failed = Number(line[2]);
    summary.total = Number(line[3]);
  }
  return summary;
}

export { tail };
