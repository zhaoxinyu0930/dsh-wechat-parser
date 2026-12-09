# 微信解析（DSH 插件）

在 Windows 上以**只读**方式解析本地微信 4.x 数据库：从运行中的微信客户端提取数据库密钥、解密数据库快照，然后列出会话、按会话读取消息、跨库关键词搜索并导出 JSON/CSV。

- 不发送任何消息，也不包含任何业务自动化（仅提供解析数据）。
- 除显式导出的文件外，不写入用户数据目录之外的任何位置；插件不联网。
- 所有真实聊天数据只在本机处理，仓库内不含任何真实会话、群名、昵称、密钥或快照。

## 功能（4 个 DSH 工具）

| 工具 | 作用 |
| --- | --- |
| `wechat_snapshot_refresh` | 提取密钥并解密微信数据库到数据目录；已存在可用快照时默认复用 |
| `wechat_list_sessions` | 列出会话（备注优先），支持关键词过滤 |
| `wechat_read_messages` | 按会话读取消息（username 精确或昵称模糊），支持时间过滤与分页，群消息自动剥离发送者前缀 |
| `wechat_search_messages` | 跨所有消息数据库搜索关键词，可导出 JSON/CSV |

## 环境要求

- DeepSeek Harness `>=0.2.2`（`package.json` 的 `engines.dsh`；在 `0.2.2-rc.5` 上验证）。
- Windows 10/11（脚本依赖 Windows 进程/注册表读取微信密钥）。
- 微信 PC 版 4.x（数据库为 WCDB/SQLCipher 格式）。
- Python ≥ 3.10，64 位；推荐安装 zstandard：`pip install zstandard`。
  - 未安装 zstandard 时，zstd 压缩的消息无法解压，会在结果 `warnings` 中以占位文本形式提示，其余功能不受影响。
  - 显式配置的 `pythonPath` 若缺少 zstandard，会直接返回 `PYTHON_NO_ZSTD`（含安装提示），不会静默改用其他解释器。
- 首次解密需要微信处于登录并运行状态；已有解密快照时后续读取不需要微信在线。

## 安装

三种方式任选一种，装完在 DSH 的 **插件（Plugins）** 页确认 `dsh-wechat-parser` 已启用（`cordis.patch.yml` 以 `dsh-wechat-parser` 为 id 注册）。插件运行时不修改包目录，运行时数据统一写入配置项 `dataDir`（默认 `%LOCALAPPDATA%\dsh-wechat-parser`）。

**方式 A：让 DSH 直接安装（推荐，无需 clone）**

在任意会话里说一句，或在 **插件 → 添加插件** 里填入：

```text
帮我安装插件：github:zhaoxinyu0930/dsh-wechat-parser
```

对应工具调用为 `install_bundle`，`target` 可写 `github:zhaoxinyu0930/dsh-wechat-parser` 或 `https://github.com/zhaoxinyu0930/dsh-wechat-parser.git`。安装前 DSH 会先用 `git ls-remote` 预检仓库可达性（5 秒超时）。

> 想以后能用 `update_bundle` 一键升级，请把 `target` pin 到**完整 40 位 commit**（如 `...#ede0a87...`）；用分支或 tag 保存的 git 依赖不可 update，只能重装。

**方式 B：下载 ZIP** —— GitHub 页面 **Code → Download ZIP**，解压后在 **插件 → 添加插件** 中选择该目录。

**方式 C：git clone**

```powershell
git clone https://github.com/zhaoxinyu0930/dsh-wechat-parser.git
```

然后在 **插件 → 添加插件** 中选择克隆后的 `dsh-wechat-parser` 目录。

### 升级与卸载

- 升级：git pin 到 commit 安装的可用 `plugin_manager` 的 `update_bundle`；其他方式重新安装即可（覆盖同版本目录）。
- 卸载：**插件**页移除 `dsh-wechat-parser`；数据目录 `%LOCALAPPDATA%\dsh-wechat-parser` 与聊天快照不会被自动删除，可自行清理。

## 快速开始

```text
# 1. 首次：提取密钥并解密快照（微信需登录运行，可能数分钟，约 0.2GB）
wechat_snapshot_refresh

# 2. 列出会话
wechat_list_sessions

# 3. 读某个会话最近 50 条消息
wechat_read_messages { "chat": "会话名或 @chatroom" }

# 4. 跨库搜关键词
wechat_search_messages { "keyword": "关键词" }
```

## 配置

参考 [config/config.example.json](config/config.example.json)。所有项均可留空由默认值/自动发现补齐：

| 键 | 说明 |
| --- | --- |
| `pythonPath` | Python 解释器；空则依次探测 `dataDir\venv`、默认数据目录 `venv`、`WECHAT_PYTHON`/`DSH_PYTHON`、`PATH` 中的 `python`/`python3`/`py -3`，以及 DSH 运行时自带 Python |
| `wechatDbDir` | 微信数据目录（含 `db_storage`）；留空则按「微信自身配置 → 常见盘符扫描 → 默认路径」自动发现，也可用环境变量 `WECHAT_DB_DIR` |
| `dataDir` | 运行时数据根目录（密钥、解密快照、导出默认目录） |
| `decryptedDir` | 解密快照目录；默认 `<dataDir>/decrypted/wechat`，兼容旧布局 `<dataDir>/data/decrypted` |
| `keysFile` | 密钥文件；默认 `<dataDir>/keys/all_keys.json` |
| `keyToolPath` | 提钥脚本路径；默认使用插件内置 `assets/scripts/wcdb_key_tool_windows.py` |
| `defaultLimit` | 默认返回条数（1..1000，默认 50） |
| `snapshotTimeoutMs` | 单次提钥/解密超时（默认 900000，即 15 分钟） |

### 数据目录自动发现

不填 `wechatDbDir` 时按下列优先级定位，命中即停：

1. 显式配置 `wechatDbDir` / 环境变量 `WECHAT_DB_DIR`：最高优先级覆盖，不再自动发现；
2. 微信客户端自身记录：`%APPDATA%\Tencent\xwechat\config\*.ini` 中保存的「文件保存位置」；
3. 常见盘符有界扫描：对存在的盘符最多下探 3 层、每盘最多 800 个目录、总计 2000ms，查找 `xwechat_files` / `WeChat Files`，跳过 `Windows`、`Program Files`、`ProgramData` 等系统目录；
4. 默认路径：`文档\xwechat_files` / `文档\WeChat Files`。

命中后 `db_source` 会标明来源（`wechat-config`、`drive-scan`、`default` 等）。第 2 步通常只有数毫秒；第 3 步仅在前两步失败时触发，最坏约 2 秒。全部失败时错误信息会逐条列出尝试过的位置与阶段。

## 使用示例

```text
wechat_snapshot_refresh                       # 首次：提钥 + 解密（可能数分钟）
wechat_snapshot_refresh { "force": true }     # 强制重新解密
wechat_list_sessions { "keyword": "example" }
wechat_read_messages { "chat": "example@chatroom", "limit": 50 }
wechat_read_messages { "chat": "wxid_example", "since": "2026-01-01" }
wechat_search_messages { "keyword": "关键词", "limit": 100 }
wechat_search_messages { "keyword": "关键词", "outPath": "C:\\path\\to\\hits.csv", "format": "csv" }
```

消息类型 `type`：`text`、`image`、`voice`、`video`、`sticker`、`location`、`card`、`voip`、`system`、`revoke`、`app`（XML 卡片/小程序）、`other`。`system` 消息没有发送者，其 `sender_display_name` 为「未知」。

## 测试

- 离线合成自检（不接触真实数据）：`node tests/selfcheck.mjs`（在仓库根目录或插件目录内执行均可）。
- 真实快照只读冒烟（显式 opt-in，只输出计数/布尔值，不打印正文）：

```powershell
$env:WECHAT_LIVE_CHATS = 'example@chatroom'
$env:WECHAT_LIVE_KEYWORD = '关键词'
node tests/live-check.mjs
```

未设置 `WECHAT_LIVE_SNAPSHOT`/`WECHAT_LIVE_CHATS`/`WECHAT_LIVE_KEYWORD` 中任一项时脚本整体 SKIP，不解析配置、不访问真实快照、不输出 total；启用后也只输出计数/布尔值。它不会执行强制提钥/解密。

## 隐私与数据边界

- 默认数据目录：`%LOCALAPPDATA%\dsh-wechat-parser`（`keys/`、`decrypted/`、导出文件等）。
- 仓库内 `.gitignore` 已排除密钥、`*.db`、`decrypted/`、`data/`、`exports/`、日志与备份；提交前请再次确认没有把真实快照或导出带入版本库。
- 插件不会上传任何数据；导出的文件由用户自行保管。

## 限制

- 仅支持 Windows + 微信 4.x；微信 3.x 或 macOS 不支持。
- 提钥依赖微信进程与版本，微信升级后工具可能需要更新。
- 消息正文解压依赖 zstandard；缺少时相关消息显示占位符。
- 不做任何主动发送/转发/自动化操作。

## 许可证

[MIT](LICENSE) © 2026 zhaoxinyu0930。
