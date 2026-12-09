# 微信解析 — 插件详情

## 概述

「微信解析」为 DeepSeek Harness 提供一组只读工具，用于在本机解析微信 4.x 的本地数据库：先通过 `wcdb_key_tool_windows.py` 从运行中的微信进程提取数据库密钥并解密快照，再基于解密后的 SQLite 快照提供会话列表、消息读取与关键词搜索能力。

插件本身是薄适配层：业务解析全部由打包的 Python 脚本完成（`assets/scripts/`），Node 侧只负责参数校验、进程管理、超时与错误归一化。插件不修改包目录，不在运行时写插件目录，所有密钥/快照/导出产物都落在可配置的 `dataDir`。

## 工具

### `wechat_snapshot_refresh`

提取密钥并解密微信数据库。

- 参数：`force`（布尔，默认 false）。
- 已存在 `keysFile` 且 `<decryptedDir>/session/session.db` 存在时，`force=false` 直接复用并返回 `reused=true`。
- 返回：`db_dir`、`db_source`（`config.wechatDbDir`、`env.WECHAT_DB_DIR`、`wechat-config`、`drive-scan`、`default`；复用时为 `reuse`）、`keys_file`、`decrypted_dir`、`decrypted_dbs`、`db_count`、`failures`（无密钥而跳过的库）、`warnings`、`elapsed_ms`。
- 失败码：`WECHAT_DB_NOT_FOUND`、`KEYS_MISSING`、`KEY_TOOL_*`、`TIMEOUT` 等，均附带可操作提示。

### `wechat_list_sessions`

列出最近会话，按最后消息时间倒序。

- 参数：`limit`（1..5000）、`keyword`（对会话名、username、摘要做不区分大小写的包含匹配）。
- 返回：`total` 与 `sessions[]`（`name` 备注优先、`username`、`kind` 群聊/私聊/公众号/系统/其他、`unread`、`summary`、`last_time`）。

### `wechat_read_messages`

按会话读取消息。

- 参数：`chat`（username 精确，或昵称/备注片段模糊匹配；多候选返回 `CHAT_AMBIGUOUS` 与候选列表）、`limit`（1..1000）、`offset`、`since`/`until`（ISO 本地时间或 epoch 秒，日期含当天 23:59:59）、`order`（asc/desc）。
- 返回：`chat`、`messages[]`（`local_id`、`sender_username`、`sender_display_name`、`time`、`time_epoch`、`type`、`content`）、`count`、`has_more`、`warnings`。
- 群消息会剥离 `wxid_xxx:\n` 发送者前缀；发送者显示名优先取联系人备注/昵称。
- `type=system` 的系统消息本身没有发送者，其 `sender_display_name` 为「未知」；其余消息通常为备注/昵称，个别缺失时同样回退「未知」。
- 消息正文为 zstd 压缩时自动解压；缺少 zstandard 时返回占位符并在 `warnings` 提示。

### `wechat_search_messages`

跨 `message/*.db` 的 `Msg_*` 表做关键词搜索。

- 参数：`keyword`（必填）、`chat`（限定会话，username 或名称模糊）、`since`/`until`、`sender`（username 或昵称片段）、`limit`（1..5000）、`maxScan`（每个消息表最多扫描的最近行数，1..2000000，默认 200000）、`outPath`、`format`（json/csv，缺省按扩展名）、`overwrite`。
- 返回：`total`、`matches[]`（含 `chat_username`、`chat_name`、`chat_kind`、`local_id`、`sender_username`、`sender_display_name`、`time`、`time_epoch`、`type`、`content`）、`scanned_dbs`、`warnings`；导出时额外返回 `path`、`format`、`bytes`、`count`。
- `maxScan` 在 JSON Schema 与 Python 两侧都限制在 1..2000000：缺省为 200000，显式 0/负数/超上限会被 Python 确定性钳制（0/负数→1，超上限→2000000），避免无界 `fetchall`。
- `outPath` 不允许位于解密快照目录内；已存在文件默认报 `EXPORT_EXISTS`，可传 `overwrite=true`。

`keyword`、`chat`、`sender` 对已解压正文做包含匹配（不区分大小写）。

## 消息类型映射

实现规则（`assets/scripts/wechat_read.py` 的 `classify()`）：先看正文 XML 根标签/标记——

1. 含 `revokemsg` → `revoke`；
2. 根标签为 `sysmsg`（或含 `<sysmsg`）→ `system`；
3. 根标签为 `msg` 或 `appmsg` → `app`（链接卡片、小程序、引用回复等 XML 消息）。

否则按 `local_type` 映射：

| local_type | type |
| --- | --- |
| 1 | text |
| 3 | image |
| 34 | voice |
| 42 | card |
| 43 | video |
| 47 | sticker |
| 48 | location |
| 49 | app |
| 50 | voip |
| 10000 | system |
| 10002 | revoke |
| 其他 | other |

zstd 压缩正文在分类前解压（若可用），因此压缩文本/XML 也能正确归类。

## 配置项

见 `config/config.example.json`：`pythonPath`、`wechatDbDir`、`dataDir`、`decryptedDir`、`keysFile`、`keyToolPath`、`defaultLimit`、`snapshotTimeoutMs`。

运行时环境变量（相对配置优先，均需绝对路径）：`WECHAT_DB_DIR`、`WECHAT_DATA_DIR`、`KEYS_FILE`、`DECRYPTED_DIR`、`RESULT_FILE`、`KEY_TOOL`。插件每次调用都会向子进程注入这些变量，并设置 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`。

数据目录布局（默认 `%LOCALAPPDATA%\dsh-wechat-parser`）：

```
keys/all_keys.json
decrypted/wechat/{session,contact,message,...}/*.db
temp/result.json
```

旧版本可能把快照放在 `<dataDir>/data/decrypted`；读取路径会自动回退到该目录（默认 `decryptedDir` 不存在且旧目录存在时），无需 junction。

### 数据目录定位（自动发现）

`db_storage` 的定位顺序（命中即停，见 `lib/runtime.js` 的 `locateWechatDb()`）：

1. **显式覆盖**：`config.wechatDbDir` → 环境变量 `WECHAT_DB_DIR`。命中即用，不再自动发现；若指向的目录不含 `.db` 文件则直接报错，不静默回退。
2. **微信自身配置**：读取 `%APPDATA%\Tencent\xwechat\config\*.ini`（UTF-8 单行绝对路径，≤4KiB），把其中记录的「文件保存位置」归一成 `<root>\xwechat_files\<wxid>\db_storage`；同一根下有多个账号时取 `db_storage` 修改时间最新的一个。
3. **盘符扫描**：对所有存在的盘符做有界广度优先扫描，最多 3 层、每盘 800 个目录、总计 2000ms，命中名为 `xwechat_files` / `WeChat Files` 的目录；跳过 `Windows`、`Program Files`、`ProgramData`、`$Recycle.Bin`、`node_modules` 等目录，超限即截断。
4. **默认路径**：`文档\xwechat_files` / `文档\WeChat Files` 下的 `<wxid>/db_storage`、`<wxid>/Msg` 与根目录本身（保留原有探测作为回退）。

`db_source` 对应第 1~4 步分别为 `config.wechatDbDir`（或 `env.WECHAT_DB_DIR`）、`wechat-config`、`drive-scan`、`default`。全部失败时抛 `WECHAT_DB_NOT_FOUND`，`details.tried` 按阶段列出尝试过的位置（含盘符扫描覆盖的目录数）。第 2 步通常为毫秒级；第 3 步只在前面失败时触发，默认上限 2 秒。

## 环境依赖

- Windows 10/11；微信 PC 4.x 且解密时需登录运行。
- Python ≥ 3.10 64 位；脚本仅用标准库。`zstandard` 为可选依赖（处理压缩消息正文），缺失时功能降级并在 `warnings` 提示：`pip install zstandard`。
- Python 路径发现顺序：`config.pythonPath` → `dataDir/venv` → 默认数据目录 `venv` → 环境变量 `WECHAT_PYTHON`/`DSH_PYTHON` → `PATH` 中的 `python`/`python3`/`py -3` → DSH 运行时目录；全部失败时返回 `PYTHON_NO_ZSTD`（含安装提示）并给出尝试过的解释器列表，不会让插件激活失败。
- 显式 `config.pythonPath` 是强制选择：该解释器不可用或缺少 zstandard 时直接返回 `PYTHON_NO_ZSTD`，不会静默回退到其他解释器；只有自动发现链才继续尝试后续候选。

## 隐私与安全

- 只读：不发送消息、不修改微信数据库；解密产物与导出文件仅存本机。
- 插件不联网；`tests/live-check.mjs` 完全 opt-in：只有显式设置 `WECHAT_LIVE_SNAPSHOT`、`WECHAT_LIVE_CHATS`、`WECHAT_LIVE_KEYWORD` 中至少一项才运行，否则整体 SKIP、不解析配置也不访问真实快照；启用后也只输出计数/布尔值。
- 仓库与文档示例使用 `example@chatroom`、`wxid_example`、`C:\path\to\...` 等虚构占位；`.gitignore` 排除密钥、`*.db`、`decrypted/`、`data/`、`exports/`、日志与备份。
- 提交到公开仓库前请按 `SECURITY.md` 的清单人工复核，确认没有真实 wxid/群名/昵称/正文/本机路径。

## 限制

- 仅 Windows + 微信 4.x；微信 3.x、macOS/Linux 不支持。
- 提钥依赖微信进程与版本，微信升级后可能需要更新脚本。
- 部分消息类型（如文件、转账、通话记录细节）只归类不展开内容。
- 没有消息发送或其他工作流能力；插件只提供解析数据。
- 大规模快照首次解密耗时可达数分钟，受 `snapshotTimeoutMs` 限制。

## 测试

- `node tests/selfcheck.mjs`：静态契约 + 合成快照端到端（合成夹具为虚构数据），不依赖 zstandard；覆盖 maxScan schema 与 `--max-scan 0` 钳制、显式 pythonPath 无 zstandard、自动发现链、CSV 字段、旧目录回退等。
- `node tests/live-check.mjs`：真实快照只读冒烟，完全 opt-in，默认整体 SKIP 且不访问快照；示例见 README。
