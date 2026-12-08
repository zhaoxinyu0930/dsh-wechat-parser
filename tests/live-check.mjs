#!/usr/bin/env node
/**
 * 真实快照只读冒烟（显式 opt-in）。
 *
 * 隐私边界：真实聊天标识、搜索词只来自环境变量；完全 opt-in —— 未显式设置
 * WECHAT_LIVE_SNAPSHOT、WECHAT_LIVE_CHATS、WECHAT_LIVE_KEYWORD 中任一项时整体 SKIP，
 * 不解析配置、不访问真实快照。启用后任何情况下都不打印消息正文、昵称、群名或会话标识，
 * 只输出计数/布尔值。
 * 只读边界：本脚本不会调用 force 刷新，不提取密钥、不解密数据库。
 *
 * 环境变量：
 *   WECHAT_LIVE_SNAPSHOT  解密快照目录（不设置则用插件默认发现逻辑；设置任一项即 opt-in）
 *   WECHAT_LIVE_PYTHON    Python 解释器路径（缺省自动发现）
 *   WECHAT_LIVE_CHATS     逗号分隔的会话 username，如 example@chatroom,wxid_example
 *   WECHAT_LIVE_KEYWORD   搜索关键词
 *   WECHAT_LIVE_LIMIT     每个会话读取条数（默认 20）
 *   WECHAT_LIVE_MAX_SCAN  搜索每库扫描行数（默认 200000，范围 1..2000000）
 *
 * 退出码：0 = 全部 SKIP 或全部通过；1 = 有断言失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAssets } from '../lib/assets.js';
import { resolveConfig } from '../lib/config.js';
import { createOps } from '../lib/ops.js';
import { createPythonResolver } from '../lib/python.js';
import { createRuntime } from '../lib/runtime.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];

function record(name, status, detail) {
  results.push({ name, status, detail });
  console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function clampInt(raw, fallback, min, max) {
  const value = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

async function main() {
  const optedIn = ['WECHAT_LIVE_SNAPSHOT', 'WECHAT_LIVE_CHATS', 'WECHAT_LIVE_KEYWORD']
    .some((name) => (process.env[name] || '').trim() !== '');
  if (!optedIn) {
    record(
      '真实快照冒烟',
      'SKIP',
      '未设置 WECHAT_LIVE_SNAPSHOT/WECHAT_LIVE_CHATS/WECHAT_LIVE_KEYWORD（完全 opt-in，不访问任何快照）',
    );
    return finish();
  }
  const snapshotOverride = (process.env.WECHAT_LIVE_SNAPSHOT || '').trim();
  const configOverride = { pythonPath: (process.env.WECHAT_LIVE_PYTHON || '').trim() };
  if (snapshotOverride) configOverride.decryptedDir = path.resolve(snapshotOverride);
  const { config } = resolveConfig(configOverride);
  const runtime = createRuntime({ config });
  const snapshotDir = runtime.decryptedDirForRead();
  const sessionDb = path.join(snapshotDir, 'session', 'session.db');

  if (!fs.existsSync(sessionDb)) {
    record('快照发现', 'SKIP', '未找到解密快照；先运行 wechat_snapshot_refresh 或设置 WECHAT_LIVE_SNAPSHOT');
    return finish();
  }
  record('快照发现', 'OK', 'session.db 存在（只读，不执行解密）');
  record('快照复用', 'OK', `keys=${fs.existsSync(runtime.paths.keysFile) ? 'present' : 'absent'}`);

  const python = createPythonResolver({ config, dataDir: config.dataDir });
  const ops = createOps({ config, runtime, assets: createAssets(root), python });

  const sessions = await ops.listSessions({ limit: 1 });
  if (!sessions.ok) {
    record('list_sessions', 'FAIL', `error.code=${sessions.error?.code || 'UNKNOWN'}`);
    return finish();
  }
  record('list_sessions', 'OK', `total=${sessions.total} ok=${sessions.ok === true}`);

  const chats = (process.env.WECHAT_LIVE_CHATS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (chats.length === 0) {
    record('read_messages', 'SKIP', 'WECHAT_LIVE_CHATS 未设置（不读取任何真实聊天）');
  } else {
    const limit = clampInt(process.env.WECHAT_LIVE_LIMIT, 20, 1, 200);
    for (let index = 0; index < chats.length; index += 1) {
      const result = await ops.readMessages({ chat: chats[index], limit });
      if (!result.ok) {
        record(`read_messages#${index + 1}`, 'FAIL', `error.code=${result.error?.code || 'UNKNOWN'}`);
      } else {
        record(
          `read_messages#${index + 1}`,
          'OK',
          `count=${result.count} has_more=${result.has_more === true} warnings=${result.warnings.length}`,
        );
      }
    }
  }

  const keyword = (process.env.WECHAT_LIVE_KEYWORD || '').trim();
  if (!keyword) {
    record('search_messages', 'SKIP', 'WECHAT_LIVE_KEYWORD 未设置（不搜索真实内容）');
  } else {
    const maxScan = clampInt(process.env.WECHAT_LIVE_MAX_SCAN, 200000, 1, 2000000);
    const result = await ops.searchMessages({ keyword, maxScan });
    if (!result.ok) {
      record('search_messages', 'FAIL', `error.code=${result.error?.code || 'UNKNOWN'}`);
    } else {
      record('search_messages', 'OK', `total=${result.total} dbs=${result.scanned_dbs.length} maxScan=${maxScan}`);
    }
  }
  return finish();
}

function finish() {
  const failed = results.filter((item) => item.status === 'FAIL');
  const skipped = results.filter((item) => item.status === 'SKIP');
  console.log(`\nlive-check: ${results.length - failed.length}/${results.length} 非失败，SKIP=${skipped.length}`);
  if (failed.length) {
    process.exitCode = 1;
    return;
  }
  console.log('live-check OK（只读，未输出任何消息内容）');
}

main().catch((error) => {
  record('live-check', 'FAIL', String(error.message || error));
  finish();
});
