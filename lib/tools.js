import { ClipError, errorPayload } from './errors.js';

function jsonContent(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function schema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

function stringProp(description) {
  return { type: 'string', description };
}

function intProp(description, minimum, maximum) {
  const item = { type: 'integer', description };
  if (minimum !== undefined) item.minimum = minimum;
  if (maximum !== undefined) item.maximum = maximum;
  return item;
}

function guarded(handler) {
  return async (args) => {
    try {
      return await handler(args || {});
    } catch (error) {
      return errorPayload(error);
    }
  };
}

/**
 * 4 个通用微信解析工具定义。参数语义与包内 wechat_read.py / wcdb_key_tool_windows.py 一致，
 * 不含任何群名、发送者或业务过滤条件。
 */
export function createTools({ ops }) {
  return [
    {
      name: 'wechat_snapshot_refresh',
      description:
        '刷新微信 4.x 本地数据库快照：从运行中的微信 PC 客户端提取数据库密钥，并把数据库解密到插件数据目录（dataDir/decrypted/wechat）。首次约需数分钟（数据量数 GB），需要微信保持登录状态；force=false 且已有可用快照时直接复用。',
      parameters: schema(
        {
          force: { type: 'boolean', description: 'true 时忽略已有快照，强制重新提取密钥并解密（默认 false）' },
        },
        [],
      ),
      output: {
        schema: { type: 'object', description: '刷新结果：decrypted_dbs / db_count / keys_file / decrypted_dir / failures / warnings' },
        render: (args, value) => jsonContent(value),
      },
      execute: guarded(async ({ force }) => ops.refreshSnapshot({ force: Boolean(force) })),
    },
    {
      name: 'wechat_list_sessions',
      description:
        '列出微信 4.x 本地快照中的会话列表：会话名（备注优先）、username、类型（群聊/私聊/公众号/系统/其他）、未读数和会话摘要、最后消息时间。按最后活跃时间倒序，支持 limit 与 keyword（按会话名/username/摘要过滤）。',
      parameters: schema(
        {
          limit: intProp('最多返回多少条会话（默认取插件配置 defaultLimit，最大 5000）', 1, 5000),
          keyword: stringProp('可选关键词，对会话名、username、摘要做不区分大小写的包含匹配'),
        },
        [],
      ),
      output: {
        schema: { type: 'object', description: '会话列表：total / count / sessions[{username,name,kind,unread,summary,last_time,last_time_epoch,last_sender}]' },
        render: (args, value) => jsonContent(value),
      },
      execute: guarded(async ({ limit, keyword }) => ops.listSessions({ limit, keyword })),
    },
    {
      name: 'wechat_read_messages',
      description:
        '按会话读取微信 4.x 本地消息：chat 可以是 username（xxx@chatroom / wxid_…）或昵称/备注的模糊匹配（多个候选时返回候选列表）。返回发送者昵称、时间、类型与已解压正文（zstd 压缩自动解压，群消息会剥离 "wxid_xxx:\\n" 前缀）。支持 limit/offset/since/until/order 分页与时间过滤。',
      parameters: schema(
        {
          chat: stringProp('会话 username（精确）或昵称/备注片段（模糊）；必填'),
          limit: intProp('本次最多返回的消息条数（默认 50，最大 1000）', 1, 1000),
          offset: intProp('跳过多少条（默认 0）', 0),
          since: stringProp('起始时间：ISO 本地时间（2026-12-08 / 2026-12-08T08:00:00）或 epoch 秒'),
          until: stringProp('结束时间：格式同 since；仅日期时包含当天 23:59:59'),
          order: { type: 'string', enum: ['asc', 'desc'], description: '按时间升序 asc（默认）或降序 desc' },
        },
        ['chat'],
      ),
      output: {
        schema: { type: 'object', description: '消息列表：chat / messages[{local_id,time,type,sender_username,sender_display_name,content}] / has_more / next_offset / warnings' },
        render: (args, value) => jsonContent(value),
      },
      execute: guarded(async ({ chat, limit, offset, since, until, order }) => {
        if (!chat) throw new ClipError('INVALID_ARGS', 'chat 必填。');
        return ops.readMessages({ chat, limit, offset, since, until, order });
      }),
    },
    {
      name: 'wechat_search_messages',
      description:
        '在微信 4.x 本地快照中做关键词搜索：跨所有 message/*.db 的 Msg_* 表扫描，返回命中的会话名、发送者、时间、类型与上下文片段。keyword 必填；可选 chat/since/until/sender/limit 过滤。传 outPath 时把结果导出为 JSON 或 CSV 文件（默认按扩展名推断，.csv → CSV，否则 JSON）。',
      parameters: schema(
        {
          keyword: stringProp('必填关键词，不区分大小写；对已解压正文做包含匹配'),
          chat: stringProp('可选：限定会话（username 或名称模糊匹配）'),
          since: stringProp('可选：起始时间（ISO 本地时间或 epoch 秒）'),
          until: stringProp('可选：结束时间（格式同 since）'),
          sender: stringProp('可选：发送者过滤（username 或昵称片段）'),
          limit: intProp('最多返回多少条命中（默认 100，最大 5000）', 1, 5000),
          maxScan: intProp('每个消息表最多扫描最近多少条（默认 200000，范围 1..2000000）', 1, 2000000),
          outPath: stringProp('可选：导出文件路径（绝对或相对路径；不能位于快照目录内）'),
          format: { type: 'string', enum: ['json', 'csv'], description: '导出格式；缺省按 outPath 扩展名推断' },
          overwrite: { type: 'boolean', description: 'outPath 已存在时是否覆盖（默认 false，已存在会报 EXPORT_EXISTS）' },
        },
        ['keyword'],
      ),
      output: {
        schema: { type: 'object', description: '搜索结果：total / count / matches[...] / truncated / scanned_dbs；导出时为 path / format / count / bytes' },
        render: (args, value) => jsonContent(value),
      },
      execute: guarded(async ({ keyword, chat, since, until, sender, limit, maxScan, outPath, format, overwrite }) => {
        if (!keyword) throw new ClipError('INVALID_ARGS', 'keyword 必填。');
        return ops.searchMessages({ keyword, chat, since, until, sender, limit, maxScan, outPath, format, overwrite });
      }),
    },
  ];
}
