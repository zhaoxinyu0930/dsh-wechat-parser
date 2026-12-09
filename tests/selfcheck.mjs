#!/usr/bin/env node
/**
 * 插件自检：静态契约 + 合成快照端到端。
 * - 不依赖 zstandard 存在：若解释器没有 zstandard，zstd 断言降级为「未解压占位 + warning」；
 * - 不写插件包目录：所有临时数据在 os.tmpdir() 下。
 * 用法：node tests/selfcheck.mjs
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAssets } from '../lib/assets.js';
import { resolveConfig } from '../lib/config.js';
import { createOps } from '../lib/ops.js';
import { createPythonResolver } from '../lib/python.js';
import { createRuntime, resolveDataRoot, scanForDataDirs, wechatConfigRoots } from '../lib/runtime.js';
import { createTools } from '../lib/tools.js';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testsDir, '..');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function check(name, fn) {
  try {
    const detail = fn();
    record(name, true, detail);
    return true;
  } catch (error) {
    record(name, false, error.message);
    return false;
  }
}

async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail);
    return true;
  } catch (error) {
    record(name, false, error.message);
    return false;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listJson(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => path.join(dir, name));
}

// ---------------------------------------------------------------- 静态契约

check('package.json：type=module、version 为合法 semver、无 dependencies、exports/dsh.bundle.patch 正确', () => {
  const pkg = readJson(path.join(root, 'package.json'));
  assert(pkg.type === 'module', 'type 必须是 module');
  assert(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version), `version 必须是合法 semver，实际 ${pkg.version}`);
  assert(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, '不应有 dependencies');
  assert(pkg.exports && pkg.exports['./locale/*.json'], 'exports 缺少 ./locale/*.json');
  assert(pkg.exports['./icon'] === './icon.svg', 'exports 缺少 ./icon');
  assert(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml', 'dsh.bundle.patch 必须指向 ./cordis.patch.yml');
  return `name=${pkg.name}`;
});

check('plugin.json：版本与 package.json 一致、入口/清单存在', () => {
  const pkg = readJson(path.join(root, 'package.json'));
  const plugin = readJson(path.join(root, 'plugin.json'));
  assert(plugin.version === pkg.version, `plugin.json version=${plugin.version} 与 package.json ${pkg.version} 不一致`);
  assert(plugin.id === pkg.name, 'plugin.json id 必须等于包名');
  assert(fs.existsSync(path.join(root, plugin.entry)), 'plugin.json entry 不存在');
  assert(plugin.bundle.patch === './cordis.patch.yml', 'plugin.json bundle.patch 错误');
  return `id=${plugin.id}`;
});

check('cordis.patch.yml：唯一 insert 插件行，id/name 与包一致', () => {
  const text = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
  assert(/^\s*-\s*insert:/m.test(text), '应以 insert 形式注册');
  assert(/^\s*-\s*id:\s*wechat-parser\s*$/m.test(text), '缺少 id: wechat-parser');
  assert(/^\s+name:\s*dsh-wechat-parser\s*$/m.test(text), '缺少 name: dsh-wechat-parser');
  assert(/config:\s*\{\s*\}/.test(text), 'config 应为空对象');
  return 'insert=1';
});

check('locale：zh/en 均含 meta.title/description/detail，zh 标题为「微信解析」，detail 文件存在', () => {
  const zh = readJson(path.join(root, 'locale', 'zh.json'));
  const en = readJson(path.join(root, 'locale', 'en.json'));
  for (const [label, data] of [['zh', zh], ['en', en]]) {
    assert(data.meta && data.meta.title && data.meta.description && data.meta.detail, `${label} 缺少 meta 字段`);
    assert(fs.existsSync(path.join(root, data.meta.detail)), `${label} meta.detail 指向的文件不存在：${data.meta.detail}`);
  }
  assert(zh.meta.title === '微信解析', `zh 标题应为「微信解析」，实际 ${zh.meta.title}`);
  return `zh=${zh.meta.title}`;
});

check('icon.svg：合法 SVG 且 < 256 KiB', () => {
  const file = path.join(root, 'icon.svg');
  const text = fs.readFileSync(file, 'utf8');
  const size = fs.statSync(file).size;
  assert(text.trimStart().startsWith('<svg'), '不是以 <svg 开头');
  assert(text.includes('</svg>'), '缺少 </svg>');
  assert(size < 256 * 1024, `icon 过大：${size} 字节`);
  return `${size} 字节`;
});

check('assets：只保留 2 个通用解析脚本，无邮件模板', () => {
  const scripts = path.join(root, 'assets', 'scripts');
  const names = fs.readdirSync(scripts).filter((name) => name.endsWith('.py')).sort();
  assert(
    names.length === 2 && names[0] === 'wcdb_key_tool_windows.py' && names[1] === 'wechat_read.py',
    `scripts 应为 wcdb_key_tool_windows.py 与 wechat_read.py，实际 ${names.join(',')}`,
  );
  assert(!fs.existsSync(path.join(root, 'assets', 'templates')), 'assets/templates 应已删除');
  return 'scripts=2';
});

check('README/docs/SECURITY：示例只含 C:\\path\\to\\ 中性占位路径', () => {
  const files = ['README.md', 'SECURITY.md', path.join('docs', 'DETAIL.md')].map((name) => path.join(root, name));
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const matches = text.match(/(?<![A-Za-z0-9_])[A-Za-z]:\\\\?[^\s`'"）)]*/g) || [];
    for (const match of matches) {
      const normalized = match.replace(/\\\\/g, '\\');
      assert(normalized.startsWith('C:\\path\\to\\'), `${path.basename(file)} 含非占位绝对路径：${match}`);
    }
  }
  return '仅 C:\\path\\to\\ 占位';
});

check('live-check：无 WECHAT_LIVE_* 时整体 SKIP，不访问快照、不输出 total', () => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('WECHAT_LIVE_')) delete env[name];
  }
  const result = spawnSync(process.execPath, [path.join(root, 'tests', 'live-check.mjs')], { env, encoding: 'utf8' });
  assert(result.status === 0, `exit=${result.status} ${result.stderr || ''}`);
  const stdout = String(result.stdout || '');
  assert(stdout.includes('[SKIP]'), '默认应输出 SKIP');
  assert(!stdout.includes('[OK] list_sessions'), '默认不得调用 list_sessions');
  assert(!/total=\d+/.test(stdout), '默认不得输出真实统计 total');
  return 'SKIP，未输出 total';
});

check('4 个工具定义：名称/中文描述/输入输出 schema 齐备', () => {
  const tools = createTools({ ops: {} });
  const names = tools.map((tool) => tool.name);
  const expected = ['wechat_snapshot_refresh', 'wechat_list_sessions', 'wechat_read_messages', 'wechat_search_messages'];
  assert(names.length === 4, `工具数应为 4，实际 ${names.length}`);
  for (const name of expected) assert(names.includes(name), `缺少工具 ${name}`);
  for (const tool of tools) {
    assert(typeof tool.description === 'string' && tool.description.length > 10, `${tool.name} 描述过短`);
    assert(tool.parameters && tool.parameters.type === 'object', `${tool.name} 缺少 parameters`);
    assert(tool.output && tool.output.schema, `${tool.name} 缺少 output.schema`);
    assert(typeof tool.execute === 'function', `${tool.name} 缺少 execute`);
  }
  const search = tools.find((tool) => tool.name === 'wechat_search_messages');
  assert(search.parameters.required.includes('keyword'), 'search 的 keyword 必须必填');
  const read = tools.find((tool) => tool.name === 'wechat_read_messages');
  assert(read.parameters.required.includes('chat'), 'read 的 chat 必须必填');
  return `tools=${names.join(',')}`;
});

check('index.js：导出 apply(ctx, config) 与 inject=[tools]', () => {
  const text = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert(/export\s+function\s+apply\s*\(/.test(text), '缺少 apply 导出');
  assert(/inject\s*=\s*\[[^\]]*'tools'/.test(text), 'inject 必须包含 tools');
  assert(/export\s+const\s+Config\b/.test(text), '缺少 Config 导出');
  for (const name of ['wechat_snapshot_refresh', 'wechat_list_sessions', 'wechat_read_messages', 'wechat_search_messages']) {
    assert(text.includes(name) || fs.readFileSync(path.join(root, 'lib', 'tools.js'), 'utf8').includes(name), `缺少工具 ${name}`);
  }
  return 'apply/inject/Config 存在';
});

check('config.example.json 与 Config schema 字段一致', () => {
  const example = readJson(path.join(root, 'config', 'config.example.json'));
  const indexText = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  for (const key of Object.keys(example)) {
    assert(indexText.includes(key), `index.js Config 缺少配置项 ${key}`);
  }
  return Object.keys(example).join(',');
});

// ---------------------------------------------------------------- 端到端

async function pickFixturePython(resolver) {
  for (const candidate of resolver.candidates()) {
    const info = await resolver.probe(candidate);
    if (info.ok) return { ...candidate, zstandard: info.zstandard, version: info.python };
  }
  return null;
}

async function pickZstdPython(resolver) {
  for (const candidate of resolver.candidates()) {
    if (candidate.args.length) continue; // 只接受可直接作为 pythonPath 的可执行文件
    const info = await resolver.probe(candidate);
    if (info.ok && info.zstandard) return candidate;
  }
  return null;
}

const ZSTD_B64 =
  'KLUv/SAzmQEA56S65L6L6YCa55+l77ya5LuK5pel56S65L6L5a6J5o6S77yM5peg6ZyA5Zue5aSN44CC';

const FIXTURE_SCRIPT = `# -*- coding: utf-8 -*-
import base64, hashlib, os, sqlite3, struct, sys

root = sys.argv[1]
decrypted = os.path.join(root, 'decrypted', 'wechat')
os.makedirs(os.path.join(decrypted, 'session'), exist_ok=True)
os.makedirs(os.path.join(decrypted, 'contact'), exist_ok=True)
os.makedirs(os.path.join(decrypted, 'message'), exist_ok=True)
TZ8 = 8 * 3600
t0 = 1796716800 - TZ8  # 2026-12-08T08:00:00+08:00 in UTC epoch
def t(seconds):
    return t0 + seconds

sessions = [
    ('1111@chatroom', 2, 3, '早会材料已发群里', t(900), t(900), 'wxid_bbb', '小红'),
    ('2222@chatroom', 2, 0, '普通消息', t(120), t(120), 'wxid_aaa', '小明'),
    ('3333@chatroom', 2, 0, '另一个同名群', t(100), t(100), 'wxid_aaa', '小明'),
    ('wxid_aaa', 1, 0, '私聊消息', t(60), t(60), 'wxid_owner', '我'),
]
con = sqlite3.connect(os.path.join(decrypted, 'session', 'session.db'))
con.execute('CREATE TABLE SessionTable (username TEXT, type INTEGER, unread_count INTEGER, summary TEXT, last_timestamp INTEGER, sort_timestamp INTEGER, last_msg_sender TEXT, last_sender_display_name TEXT)')
con.executemany('INSERT INTO SessionTable VALUES (?,?,?,?,?,?,?,?)', sessions)
con.commit(); con.close()

contacts = [
    ('wxid_owner', '我', '', ''),
    ('wxid_aaa', '小明', '小明备注', 'ming'),
    ('wxid_bbb', '小红', '', ''),
    ('1111@chatroom', '测试群一', '', ''),
    ('2222@chatroom', '测试群二', '', ''),
    ('3333@chatroom', '测试群一', '', ''),
]
con = sqlite3.connect(os.path.join(decrypted, 'contact', 'contact.db'))
con.execute('CREATE TABLE contact (username TEXT, nick_name TEXT, remark TEXT, alias TEXT)')
con.executemany('INSERT INTO contact VALUES (?,?,?,?)', contacts)
con.commit(); con.close()

ZSTD = base64.b64decode('${ZSTD_B64}')

def make_msg_db(file, rows, name_rows):
    con = sqlite3.connect(file)
    con.execute('CREATE TABLE Name2Id (rowid INTEGER PRIMARY KEY, user_name TEXT)')
    con.executemany('INSERT INTO Name2Id (rowid, user_name) VALUES (?,?)', name_rows)
    return con

def create_msg_table(con, chat, rows):
    table = 'Msg_' + hashlib.md5(chat.encode('utf-8')).hexdigest()
    con.execute(f'CREATE TABLE "{table}" (local_id INTEGER PRIMARY KEY, server_id INTEGER, local_type INTEGER, create_time INTEGER, real_sender_id INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER)')
    con.executemany(f'INSERT INTO "{table}" VALUES (?,?,?,?,?,?,?)', rows)
    return table

con = make_msg_db(os.path.join(decrypted, 'message', 'message_0.db'), None, [(1, 'wxid_aaa'), (2, 'wxid_bbb')])
plain = 'wxid_aaa:\\n早会材料已发群里'.encode('utf-8')
app_xml = '<msg><appmsg><title>日报</title><des>今日完成</des></appmsg></msg>'.encode('utf-8')
plain_no_prefix = '没有前缀但正文'.encode('utf-8')
rows = [
    (1, 1001, 1, t(0), 1, plain, 0),
    (2, 1002, 1, t(300), 2, ZSTD, 4),
    (3, 1003, 49, t(600), 1, app_xml, 0),
    (4, 1004, 1, t(900), 2, plain_no_prefix, 0),
]
create_msg_table(con, '1111@chatroom', rows)
con.commit(); con.close()

con = make_msg_db(os.path.join(decrypted, 'message', 'message_1.db'), None, [(1, 'wxid_aaa')])
rows2 = [(1, 2001, 1, t(120), 1, '普通消息'.encode('utf-8'), 0)]
create_msg_table(con, '2222@chatroom', rows2)
con.commit(); con.close()

print('fixture-ok')
`;

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-selfcheck-'));
let hasZstd = false;

// ---------------------------------------------------------------- 数据目录自动发现（离线、有界）

const discoveryRoot = path.join(tempRoot, 'discovery');

function makeDbStorage(dbDir, kind = 'session') {
  fs.mkdirSync(path.join(dbDir, kind), { recursive: true });
  fs.writeFileSync(path.join(dbDir, kind, `${kind}.db`), '');
}

const discoveryParent = path.join(discoveryRoot, 'root-a');
const discoveryDrive = path.join(discoveryRoot, 'drive-x');
const discoveryDeep = path.join(discoveryDrive, 'Application缓存', 'Wechat', 'xwechat_files');
const discoveryCfgDir = path.join(discoveryRoot, 'appdata', 'Tencent', 'xwechat', 'config');

function prepareDiscoveryFixtures() {
  makeDbStorage(path.join(discoveryParent, 'xwechat_files', 'wxid_aaa_1', 'db_storage'));
  makeDbStorage(path.join(discoveryDeep, 'wxid_scan', 'db_storage'));
  makeDbStorage(path.join(discoveryDrive, 'Windows', 'xwechat_files', 'skipped', 'db_storage'));
  fs.mkdirSync(discoveryCfgDir, { recursive: true });
  fs.writeFileSync(path.join(discoveryCfgDir, 'aaaa.ini'), discoveryParent, 'utf8');
  fs.writeFileSync(path.join(discoveryCfgDir, 'empty.ini'), '', 'utf8');
}

prepareDiscoveryFixtures();

check('自动发现：resolveDataRoot 接受 db_storage / <wxid> / xwechat_files / 父目录 4 种形态', () => {
  const dbDir = path.join(discoveryParent, 'xwechat_files', 'wxid_aaa_1', 'db_storage');
  const forms = [
    dbDir,
    path.join(discoveryParent, 'xwechat_files', 'wxid_aaa_1'),
    path.join(discoveryParent, 'xwechat_files'),
    discoveryParent,
  ];
  for (const form of forms) {
    const found = resolveDataRoot(form);
    assert(found && path.normalize(found.dir) === path.normalize(dbDir), `形态未归一：${form} -> ${found && found.dir}`);
  }
  return '4 种形态 -> db_storage';
});

check('自动发现：同一根下多账号取 db_storage 最新修改的那个', () => {
  const multi = path.join(discoveryRoot, 'root-multi');
  const oldDb = path.join(multi, 'xwechat_files', 'wxid_old', 'db_storage');
  const newDb = path.join(multi, 'xwechat_files', 'wxid_new', 'db_storage');
  makeDbStorage(oldDb);
  makeDbStorage(newDb);
  const now = Date.now() / 1000;
  try {
    fs.utimesSync(oldDb, now - 7200, now - 7200);
    fs.utimesSync(newDb, now, now);
  } catch (error) {
    return `SKIP：无法设置目录时间（${error.message}）`;
  }
  const found = resolveDataRoot(multi);
  assert(found && path.normalize(found.dir) === path.normalize(newDb), `应选最新账号：${found && found.dir}`);
  return path.basename(path.dirname(found.dir));
});

check('自动发现：微信自身配置 ini（UTF-8 中文路径）可被读取', () => {
  const roots = wechatConfigRoots({ configDirs: [discoveryCfgDir] });
  assert(roots.length === 1, `应读到 1 条记录，实际 ${roots.length}`);
  assert(path.normalize(roots[0].root) === path.normalize(discoveryParent), `路径不对：${roots[0].root}`);
  return roots[0].from;
});

check('自动发现：有界扫描在 3 层内命中 xwechat_files，且跳过 Windows 目录', () => {
  const result = scanForDataDirs({ drives: [discoveryDrive], maxDepth: 3, maxDirs: 800, budgetMs: 2000 });
  assert(
    result.hits.some((hit) => path.normalize(hit) === path.normalize(discoveryDeep)),
    `应命中深层目录：${JSON.stringify(result.hits)}`,
  );
  assert(!result.hits.some((hit) => hit.toLowerCase().includes('windows')), '不应扫描 Windows 目录');
  return `hits=${result.hits.length}, visited=${result.visited.length}`;
});

check('自动发现：优先级 显式配置 > 微信配置 > 盘符扫描；全部失败时 tried 列出各阶段', () => {
  const { config } = resolveConfig({ dataDir: discoveryRoot });
  const runtime = createRuntime({ config });

  const viaConfig = runtime.locateWechatDb({ configDirs: [discoveryCfgDir], drives: [discoveryDrive] });
  assert(viaConfig.source === 'wechat-config', `微信配置应优先于扫描，实际 ${viaConfig.source}`);
  assert(path.basename(viaConfig.dir) === 'db_storage', `应定位到 db_storage：${viaConfig.dir}`);

  const viaScan = runtime.locateWechatDb({ configDirs: [path.join(discoveryRoot, 'no-config')], drives: [discoveryDrive] });
  assert(viaScan.source === 'drive-scan', `无配置记录时应回退到盘符扫描，实际 ${viaScan.source}`);

  const emptyCfg = path.join(discoveryRoot, 'appdata-empty');
  fs.mkdirSync(emptyCfg, { recursive: true });
  let error = null;
  try {
    runtime.locateWechatDb({ configDirs: [emptyCfg], drives: [path.join(discoveryRoot, 'no-drive')] });
  } catch (caught) {
    error = caught;
  }
  assert(error && error.code === 'WECHAT_DB_NOT_FOUND', `应抛 WECHAT_DB_NOT_FOUND，实际 ${error && error.code}`);
  const tried = (error.details && error.details.tried) || [];
  assert(tried.some((item) => item.includes('[微信配置]')), 'tried 应含微信配置阶段');
  assert(tried.some((item) => item.includes('[盘符扫描]')), 'tried 应含盘符扫描阶段');

  const { config: explicitConfig } = resolveConfig({ dataDir: discoveryRoot, wechatDbDir: viaConfig.dir });
  const explicitRuntime = createRuntime({ config: explicitConfig });
  const explicit = explicitRuntime.locateWechatDb({ configDirs: [emptyCfg], drives: [] });
  assert(explicit.source === 'config.wechatDbDir', `显式配置应优先，实际 ${explicit.source}`);
  assert(path.normalize(explicit.dir) === path.normalize(viaConfig.dir), '显式配置目录被改写');
  return `wechat-config -> drive-scan -> 失败(${tried.length} 条) -> config.wechatDbDir`;
});

check('自动发现（本机）：有微信配置记录且未显式配置时可定位到 db_storage', () => {
  if (process.env.WECHAT_DB_DIR) return 'SKIP：环境变量 WECHAT_DB_DIR 已显式指定';
  const roots = wechatConfigRoots();
  if (!roots.length) return 'SKIP：本机无微信配置记录';
  const { config } = resolveConfig({ dataDir: discoveryRoot });
  const runtime = createRuntime({ config });
  const found = runtime.locateWechatDb({ drives: [] });
  assert(found.source === 'wechat-config', `source 应为 wechat-config，实际 ${found.source}`);
  assert(fs.existsSync(found.dir), `目录不存在：${found.dir}`);
  return `${found.dir}（${found.source}）`;
});

async function prepareFixture() {
  const { config } = resolveConfig({ dataDir: tempRoot });
  const resolver = createPythonResolver({ config, dataDir: config.dataDir });
  const chosen = await pickFixturePython(resolver);
  if (!chosen) return { error: '未找到任何可用 Python（已尝试全部候选）' };
  const scriptFile = path.join(tempRoot, 'make_fixture.py');
  fs.writeFileSync(scriptFile, FIXTURE_SCRIPT, 'utf8');
  const result = spawnSync(chosen.command, [...chosen.args, scriptFile, tempRoot], { encoding: 'utf8' });
  if (result.status !== 0) return { error: `生成合成快照失败：exit=${result.status} ${result.stderr || ''}` };
  if (!String(result.stdout).includes('fixture-ok')) return { error: 'fixture 脚本未输出 fixture-ok' };
  const zstd = await pickZstdPython(resolver);
  return { chosen, zstd };
}

async function buildOps(pythonPath) {
  const { config } = resolveConfig({ dataDir: tempRoot, pythonPath });
  const runtime = createRuntime({ config });
  const assets = createAssets(root);
  const python = createPythonResolver({ config, dataDir: config.dataDir });
  const ops = createOps({ config, runtime, assets, python });
  return { ops, config };
}

async function main() {
  const prepared = await prepareFixture();
  if (prepared.error) {
    record('端到端：生成合成快照', false, prepared.error);
    finish();
    return;
  }
  record(
    '端到端：生成合成快照',
    true,
    `${prepared.chosen.command}${prepared.chosen.args.join(' ')}；含 zstandard 的解释器：${prepared.zstd ? prepared.zstd.command : '无'}`,
  );
  if (!prepared.zstd) {
    record('端到端：跳过（未找到含 zstandard 的解释器，仅做静态检查）', true, '不依赖 zstandard 存在');
    finish();
    return;
  }
  hasZstd = true;
  const { ops, config } = await buildOps(prepared.zstd.command);
  const decryptedDir = config.decryptedDir;

  await checkAsync('list_sessions：会话数与名称/类型/未读/摘要正确', async () => {
    const result = await ops.listSessions({ limit: 10 });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(result.total === 4, `total 应为 4，实际 ${result.total}`);
    const group = result.sessions.find((item) => item.username === '1111@chatroom');
    assert(group, '缺少 1111@chatroom');
    assert(group.name === '测试群一', `群名应为 测试群一，实际 ${group.name}`);
    assert(group.kind === '群聊', `kind 应为 群聊，实际 ${group.kind}`);
    assert(group.unread === 3, `unread 应为 3，实际 ${group.unread}`);
    assert(group.summary === '早会材料已发群里', '摘要不匹配');
    return `total=${result.total}`;
  });

  await checkAsync('list_sessions：keyword 过滤（名称/username/摘要）', async () => {
    const result = await ops.listSessions({ limit: 10, keyword: '测试群二' });
    assert(result.ok === true && result.total === 1, `应为 1 条，实际 ${result.total}`);
    assert(result.sessions[0].username === '2222@chatroom', '命中的会话不对');
    return 'keyword=测试群二 -> 1';
  });

  await checkAsync('read_messages：username 精确读取、群前缀剥离、发送者昵称、类型分类', async () => {
    const result = await ops.readMessages({ chat: '1111@chatroom', limit: 10 });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(result.chat.username === '1111@chatroom', 'chat.username 不对');
    assert(result.count === 4, `应有 4 条，实际 ${result.count}`);
    const [first, second, third, fourth] = result.messages;
    assert(first.content === '早会材料已发群里', `群前缀未剥离：${first.content}`);
    assert(first.sender_display_name === '小明备注', `发送者显示名应为备注，实际 ${first.sender_display_name}`);
    assert(third.type === 'app', `XML 卡片应归 app，实际 ${third.type}`);
    assert(fourth.content === '没有前缀但正文', '无前缀消息被误改');
    if (hasZstd) {
      assert(second.content.includes('示例通知'), `zstd 未解压：${second.content}`);
      assert(second.type === 'text', 'zstd 文本类型应为 text');
    } else {
      assert(second.content.includes('缺少 zstandard') || second.warnings.length > 0, '无 zstandard 时应给出占位与 warning');
    }
    return hasZstd ? 'zstd 解码正常' : 'zstd 降级占位正常';
  });

  await checkAsync('read_messages：昵称/备注模糊匹配到私聊', async () => {
    const result = await ops.readMessages({ chat: '小明', limit: 5 });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(result.chat.username === 'wxid_aaa', `应解析到 wxid_aaa，实际 ${result.chat.username}`);
    assert(result.count === 0 && result.warnings.length > 0, '无消息表时应返回空列表与 warning');
    return '模糊名 -> wxid_aaa';
  });

  await checkAsync('read_messages：同名模糊匹配返回 CHAT_AMBIGUOUS 候选列表', async () => {
    const result = await ops.readMessages({ chat: '测试群一', limit: 5 });
    assert(result.ok === false, '应返回错误');
    assert(result.error.code === 'CHAT_AMBIGUOUS', `错误码应为 CHAT_AMBIGUOUS，实际 ${result.error.code}`);
    assert(Array.isArray(result.error.candidates) && result.error.candidates.length >= 2, '应返回候选列表');
    return `candidates=${result.error.candidates.length}`;
  });

  await checkAsync('read_messages：不存在的 chat 返回 CHAT_NOT_FOUND', async () => {
    const result = await ops.readMessages({ chat: '不存在的群', limit: 5 });
    assert(result.ok === false && result.error.code === 'CHAT_NOT_FOUND', `实际 ${JSON.stringify(result)}`);
    return result.error.code;
  });

  await checkAsync('read_messages：since/until 时间过滤（含边界）', async () => {
    const result = await ops.readMessages({
      chat: '1111@chatroom',
      since: '2026-12-08T08:05:00',
      until: '2026-12-08T08:10:00',
      limit: 10,
    });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(result.count === 2, `应为 2 条，实际 ${result.count}`);
    assert(result.messages[0].local_id === 2 && result.messages[1].local_id === 3, '过滤结果不对');
    return 'since/until -> 2';
  });

  await checkAsync('read_messages：order=desc + limit/offset 分页', async () => {
    const result = await ops.readMessages({ chat: '1111@chatroom', order: 'desc', limit: 2, offset: 1 });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(result.count === 2 && result.has_more === true, `分页字段不对：count=${result.count} has_more=${result.has_more}`);
    assert(result.messages[0].local_id === 3 && result.messages[1].local_id === 2, '降序分页顺序不对');
    return 'desc(offset=1,limit=2) -> [3,2]';
  });

  await checkAsync('search_messages：跨 message/*.db 命中并给出会话名/发送者/片段', async () => {
    const result = await ops.searchMessages({ keyword: '早会' });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(result.total === 1, `应为 1 条命中，实际 ${result.total}`);
    const hit = result.matches[0];
    assert(hit.chat_username === '1111@chatroom' && hit.chat_name === '测试群一', '命中会话不对');
    assert(hit.sender_display_name === '小明备注', `发送者不对：${hit.sender_display_name}`);
    assert(hit.snippet.includes('早会材料已发群里'), 'snippet 不对');
    assert(result.scanned_dbs.length === 2, `应扫描 2 个 db，实际 ${result.scanned_dbs.length}`);
    return `total=${result.total}, dbs=${result.scanned_dbs.length}`;
  });

  await checkAsync('search_messages：跨库搜索第二个 message db', async () => {
    const result = await ops.searchMessages({ keyword: '普通消息', chat: '2222@chatroom' });
    assert(result.ok === true && result.total === 1, `应为 1 条，实际 ${JSON.stringify(result.error || result.total)}`);
    assert(result.matches[0].chat_username === '2222@chatroom', '命中会话不对');
    return 'message_1.db 命中';
  });

  await checkAsync('search_messages：sender 过滤', async () => {
    const hit = await ops.searchMessages({ keyword: '早会', sender: '小红' });
    assert(hit.ok === true && hit.total === 0, '小红未发送早会，应 0 条');
    const miss = await ops.searchMessages({ keyword: '早会', sender: '小明' });
    assert(miss.ok === true && miss.total === 1, '小明发送了早会，应 1 条');
    return 'sender=小红 -> 0, 小明 -> 1';
  });

  await checkAsync('search_messages：zstd 压缩消息可被搜索（无 zstandard 时降级）', async () => {
    const result = await ops.searchMessages({ keyword: '示例通知' });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    if (hasZstd) {
      assert(result.total >= 1, 'zstd 消息未被搜索命中');
      assert(result.matches.some((item) => item.time.startsWith('2026-12-08T08:05')), '命中时间不对');
    } else {
      assert(result.warnings.some((item) => item.includes('zstandard')), '无 zstandard 时应有 warning');
    }
    return hasZstd ? `命中 ${result.total} 条` : '降级 warning';
  });

  await checkAsync('export：outPath 导出合法 JSON 并返回路径/条数', async () => {
    const outPath = path.join(tempRoot, 'exports', 'hits.json');
    const result = await ops.searchMessages({ keyword: '早会', outPath });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    assert(fs.existsSync(outPath), '导出文件不存在');
    const data = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert(Array.isArray(data.matches) && data.matches.length === 1, '导出 JSON 内容不对');
    assert(result.path === outPath && result.format === 'json', '返回的 path/format 不对');
    return `count=${result.count}, bytes=${result.bytes}`;
  });

  await checkAsync('export：CSV 导出带表头', async () => {
    const outPath = path.join(tempRoot, 'exports', 'hits.csv');
    const result = await ops.searchMessages({ keyword: '早会', outPath, format: 'csv' });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    const text = fs.readFileSync(outPath, 'utf8');
    assert(text.includes('chat_username,chat_name'), 'CSV 缺少表头');
    assert(text.includes('1111@chatroom'), 'CSV 缺少数据行');
    return `bytes=${result.bytes}`;
  });

  await checkAsync('export：已存在未覆盖报 EXPORT_EXISTS，快照目录内报 INVALID_ARGS', async () => {
    const outPath = path.join(tempRoot, 'exports', 'hits.json');
    const exists = await ops.searchMessages({ keyword: '早会', outPath });
    assert(exists.ok === false && exists.error.code === 'EXPORT_EXISTS', `实际 ${JSON.stringify(exists)}`);
    const inside = path.join(decryptedDir, 'leak.json');
    const blocked = await ops.searchMessages({ keyword: '早会', outPath: inside });
    assert(blocked.ok === false && blocked.error.code === 'INVALID_ARGS', `实际 ${JSON.stringify(blocked)}`);
    return `${exists.error.code} / ${blocked.error.code}`;
  });

  await checkAsync('F1：maxScan Schema 限制 1..2000000，运行时 0/-5/超大值确定性 clamp', async () => {
    const tool = createTools({ ops }).find((item) => item.name === 'wechat_search_messages');
    assert(tool, '缺少 wechat_search_messages');
    const prop = tool.parameters.properties.maxScan;
    assert(prop && prop.minimum === 1 && prop.maximum === 2000000, `schema 边界应为 1..2000000，实际 ${JSON.stringify(prop)}`);
    for (const value of [0, -5, 99999999]) {
      const result = await ops.searchMessages({ keyword: '普通消息', maxScan: value });
      assert(result.ok === true, `maxScan=${value} 应被 clamp 后成功，实际 ${JSON.stringify(result.error || result)}`);
    }
    return 'schema=1..2000000；0/-5/99999999 均 clamp';
  });

  await checkAsync('F2：CLI --max-scan 0 确定性钳制为 1（不当作默认 200000）', async () => {
    const script = path.join(root, 'assets', 'scripts', 'wechat_read.py');
    const run = (extra) => {
      const result = spawnSync(
        prepared.chosen.command,
        [...prepared.chosen.args, script, 'search', '--decrypted-dir', decryptedDir, '--keyword', '早会', '--limit', '50', ...extra],
        { encoding: 'utf8' },
      );
      assert(result.status === 0, `CLI exit=${result.status} ${result.stderr || ''}`);
      return JSON.parse(String(result.stdout).trim().split(/\r?\n/).pop());
    };
    assert(run(['--max-scan', '0']).total === 0, '--max-scan 0 应钳制为 1（只扫最新 1 行），命中最旧的「早会」应为 0');
    assert(run(['--max-scan', '1']).total === 0, '--max-scan 1 应命中 0');
    assert(run([]).total === 1, '缺省 max-scan 应扫描全部消息并命中 1');
    return 'max-scan=0/1 -> 0；缺省 -> 1';
  });

  await checkAsync('F3：显式 pythonPath 缺 zstandard 直接 PYTHON_NO_ZSTD，不回退', async () => {
    const { config: probeConfig } = resolveConfig({ dataDir: tempRoot });
    const resolver = createPythonResolver({ config: probeConfig, dataDir: probeConfig.dataDir });
    let noZstd = null;
    for (const candidate of resolver.candidates()) {
      if (candidate.args.length) continue;
      const info = await resolver.probe(candidate);
      if (info.ok && !info.zstandard) {
        noZstd = { candidate, info };
        break;
      }
    }
    if (!noZstd) return '跳过：本机所有可用解释器都含 zstandard';
    const { ops: opsNoZstd } = await buildOps(noZstd.candidate.command);
    // ops 直接调用时抛 ClipError（经工具层才会转成 result.error），两种形态都接受。
    let result = null;
    try {
      result = await opsNoZstd.searchMessages({ keyword: '早会' });
    } catch (error) {
      result = { ok: false, error };
    }
    assert(result.ok === false, '显式无 zstandard 的解释器不应成功');
    assert(result.error.code === 'PYTHON_NO_ZSTD', `错误码应为 PYTHON_NO_ZSTD，实际 ${result.error.code}`);
    assert(String(result.error.message).includes('pythonPath'), '错误信息应点名 pythonPath');
    return `${noZstd.candidate.label}（zstandard=false）-> ${result.error.code}`;
  });

  await checkAsync('F3b：自动发现链在无显式 pythonPath 时按候选继续解析', async () => {
    const { config: autoConfig } = resolveConfig({ dataDir: tempRoot });
    const resolver = createPythonResolver({ config: autoConfig, dataDir: autoConfig.dataDir });
    let resolved = null;
    try {
      resolved = await resolver.resolve();
    } catch (error) {
      assert(error.code === 'PYTHON_NO_ZSTD', `自动发现失败应为 PYTHON_NO_ZSTD，实际 ${error.code}`);
      return '本机无含 zstandard 的候选（已覆盖降级路径）';
    }
    assert(resolved.source !== 'config.pythonPath', `自动发现不应使用显式配置，实际 ${resolved.source}`);
    const runtime = createRuntime({ config: autoConfig });
    const opsAuto = createOps({ config: autoConfig, runtime, assets: createAssets(root), python: resolver });
    const sessions = await opsAuto.listSessions({ limit: 1 });
    assert(sessions.ok === true, `自动发现链路读取失败：${JSON.stringify(sessions.error || sessions)}`);
    return `source=${resolved.source}`;
  });

  await checkAsync('F5：CSV 导出含 local_id 与 time_epoch（与 JSON 一致）', async () => {
    const outPath = path.join(tempRoot, 'exports', 'hits2.csv');
    const result = await ops.searchMessages({ keyword: '早会', outPath, format: 'csv' });
    assert(result.ok === true, `返回错误：${JSON.stringify(result.error || result)}`);
    const text = fs.readFileSync(outPath, 'utf8');
    const header = text.split(/\r?\n/)[0];
    assert(header.includes('local_id') && header.includes('time_epoch'), `CSV 表头缺少 local_id/time_epoch：${header}`);
    assert(text.includes('1111@chatroom,测试群一,群聊,1,'), 'CSV 数据行缺少 local_id');
    const headerCols = header.split(',');
    const localIdIndex = headerCols.indexOf('local_id');
    const epochIndex = headerCols.indexOf('time_epoch');
    const firstRow = text.split(/\r?\n/)[1].split(',');
    assert(firstRow[localIdIndex] === '1', `CSV local_id 值异常：${firstRow[localIdIndex]}`);
    assert(/^\d{10}$/.test(firstRow[epochIndex] || ''), `CSV time_epoch 值异常：${firstRow[epochIndex]}`);
    return header;
  });

  await checkAsync('快照目录兼容：默认目录缺失时回退 <dataDir>/data/decrypted（无需 junction）', async () => {
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-legacy-'));
    const legacyDir = path.join(legacyRoot, 'data', 'decrypted');
    fs.mkdirSync(path.dirname(legacyDir), { recursive: true });
    fs.cpSync(decryptedDir, legacyDir, { recursive: true });
    const { config: legacyConfig } = resolveConfig({ dataDir: legacyRoot, pythonPath: prepared.zstd.command });
    const legacyRuntime = createRuntime({ config: legacyConfig });
    assert(legacyRuntime.decryptedDirForRead() === legacyDir, `未回退到旧目录：${legacyRuntime.decryptedDirForRead()}`);
    const legacyAssets = createAssets(root);
    const legacyPython = createPythonResolver({ config: legacyConfig, dataDir: legacyConfig.dataDir });
    const legacyOps = createOps({ config: legacyConfig, runtime: legacyRuntime, assets: legacyAssets, python: legacyPython });
    const sessions = await legacyOps.listSessions({ limit: 1 });
    assert(sessions.ok === true && sessions.total === 4, `旧目录读取失败：${JSON.stringify(sessions.error || sessions.total)}`);
    fs.rmSync(legacyRoot, { recursive: true, force: true });
    return 'data/decrypted -> 4 会话';
  });

  await checkAsync('错误路径：快照目录不存在时返回 SNAPSHOT_MISSING', async () => {
    const { config: broken } = resolveConfig({ dataDir: tempRoot, decryptedDir: path.join(tempRoot, 'no-such-snapshot') });
    const runtime = createRuntime({ config: broken });
    const assets = createAssets(root);
    const python = createPythonResolver({ config: broken, dataDir: broken.dataDir });
    const ops = createOps({ config: broken, runtime, assets, python });
    const result = await ops.listSessions({ limit: 1 });
    assert(result.ok === false && result.error.code === 'SNAPSHOT_MISSING', `实际 ${JSON.stringify(result)}`);
    return result.error.code;
  });

  await checkAsync('解释器发现：候选顺序包含 dataDir/venv 与 py -3', async () => {
    const { config } = resolveConfig({ dataDir: tempRoot });
    const resolver = createPythonResolver({ config, dataDir: config.dataDir });
    const labels = resolver.candidates().map((item) => item.label);
    assert(labels.some((label) => label.includes('venv')), '候选应包含 dataDir/venv');
    assert(labels.some((label) => label.includes('py -3')), '候选应包含 py -3');
    return `candidates=${labels.length}`;
  });

  finish();
}

function finish() {
  const failed = results.filter((item) => !item.ok);
  console.log(`\nselfcheck: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    for (const item of failed) console.error(`  - ${item.name}: ${item.detail}`);
    process.exitCode = 1;
    return;
  }
  console.log('selfcheck OK');
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

main().catch((error) => {
  console.error('selfcheck 异常退出：', error);
  process.exitCode = 1;
});
