# 安全与隐私说明

本插件处理的是**本机微信聊天数据库的明文快照**，属于高度敏感数据。使用与发布时请遵守以下约定。

## 数据如何流动

1. `wechat_snapshot_refresh` 从运行中的微信进程读取数据库密钥（只读内存/注册表），并把解密后的 SQLite 数据库写入配置的 `dataDir`（默认 `%LOCALAPPDATA%\dsh-wechat-parser`）。
2. 其余工具只读取 `dataDir` 下的快照，`wechat_search_messages` 的 `outPath` 导出也只写用户指定位置。
3. 插件不会上传数据、不发起网络请求、不修改微信原始数据库、不发送任何消息。

## 版本库中不应出现的内容

- 数据库密钥（`keys/`、`all_keys.json`、任何 token/密钥串）。
- 解密快照（`decrypted/`）与任何 `*.db`。
- 真实聊天导出（`exports/`、`*.csv`、`*.jsonl`）。
- 真实 wxid、群 ID、群名、昵称、聊天正文、本机绝对路径。
- 内部/公网 IP、真实邮箱、手机号。

`.gitignore` 已覆盖上述大部分路径，但它只是最后一道提示：提交前请用脱敏扫描（搜索 `wxid_`、`@chatroom`、含本机用户目录或盘符的绝对路径、邮箱/手机号正则等）人工复核 `git diff`。

## 测试数据

- `tests/selfcheck.mjs` 的夹具全部为合成数据（虚构 username/昵称/消息），可在离线环境运行。
- `tests/live-check.mjs` 完全 opt-in：未显式设置 `WECHAT_LIVE_SNAPSHOT`/`WECHAT_LIVE_CHATS`/`WECHAT_LIVE_KEYWORD` 中任一项时整体 SKIP，不解析配置、不访问真实快照，也不输出任何统计；启用后只输出计数/布尔结果，不打印正文。不要把它的输出粘贴进公开 issue/日志。

## 报告问题

公开仓库的 issue/PR 中不要附带真实数据库、密钥、聊天记录或含真实标识的截图；请先脱敏或使用最小复现的合成数据。
