import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAssets } from './lib/assets.js';
import { resolveConfig } from './lib/config.js';
import { createOps } from './lib/ops.js';
import { createPythonResolver } from './lib/python.js';
import { createRuntime } from './lib/runtime.js';
import { createTools } from './lib/tools.js';

export const name = 'wechat-parser';
export const inject = ['tools'];

let Schema = null;
for (const specifier of ['@deepseek-ai/schemastery', 'schemastery']) {
  try {
    ({ default: Schema } = await import(specifier));
    break;
  } catch {
    Schema = null;
  }
}

const schemaObject = Schema && typeof Schema.object === 'function' ? Schema.object.bind(Schema) : null;

function stringSchema(description, fallback = '') {
  const builder = Schema.string().description(description);
  return builder.default ? builder.default(fallback) : builder;
}

export const Config = schemaObject
  ? schemaObject({
      pythonPath: stringSchema('Python 解释器路径（zstandard 为可选依赖，缺失时自动降级）；留空则自动探测 PATH、dataDir/venv 与 DSH 运行时 Python'),
      wechatDbDir: stringSchema('微信 4.x 数据库目录（通常为 文档/xwechat_files/<wxid>/db_storage）；留空则自动探测'),
      dataDir: stringSchema('运行数据目录（快照/密钥/导出默认落在这里）；留空则为 %LOCALAPPDATA%/dsh-wechat-parser（Windows）或 ~/.dsh-wechat-parser'),
      decryptedDir: stringSchema('解密快照目录；留空则为 dataDir/decrypted/wechat'),
      keysFile: stringSchema('数据库密钥文件；留空则为 dataDir/keys/all_keys.json'),
      keyToolPath: stringSchema('自定义 wcdb_key_tool_windows.py 路径；留空使用插件内置脚本'),
      defaultLimit: Schema.natural().default(50).description('工具未显式传 limit 时的默认条数'),
      snapshotTimeoutMs: Schema.natural().default(900000).description('刷新快照（提取密钥+解密）的进程超时，默认 900000 毫秒'),
    })
  : undefined;

export function apply(ctx, rawConfig) {
  const packageDir = path.dirname(fileURLToPath(import.meta.url));
  const { config } = resolveConfig(rawConfig);
  const runtime = createRuntime({ config });
  const assets = createAssets(packageDir);
  const python = createPythonResolver({ config, dataDir: config.dataDir });
  const ops = createOps({ config, runtime, assets, python });
  const tools = createTools({ ops });
  for (const tool of tools) {
    ctx.tools.register(tool);
  }
  try {
    ctx.logger?.('debug', `[wechat-parser] 已注册 ${tools.length} 个工具，dataDir=${config.dataDir}`);
  } catch {
    /* logger 非必需 */
  }
}
