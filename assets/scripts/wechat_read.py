#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
微信 4.x 本地数据库只读解析脚本。

子命令：
  sessions  列出会话（session/session.db + contact/contact.db）
  read      按会话读取消息（支持 username 精确匹配或昵称/备注模糊匹配）
  search    关键词搜索（跨 message/*.db 的所有 Msg_* 表）
  export    search 的落盘版本（JSON 或 CSV）

设计约束：
  - 只读：所有数据库以 SQLite URI mode=ro 打开，绝不写微信数据；
  - 输出：结果 JSON 打到 stdout；错误 {"ok": false, "error": {...}} 且退出码 2；
  - 表名只来自 sqlite_master 中形如 Msg_<32 位小写十六进制> 的白名单，值全部走参数绑定；
  - 压缩正文：WCDB_CT_message_content=4 或魔数 28 b5 2f fd 时用 zstandard 解压；
  - 群消息正文剥离 "wxid_xxx:\\n" / "任意用户名:\\n" 前缀。
"""

from __future__ import annotations

import argparse
import csv
import datetime
import hashlib
import json
import os
import re
import sqlite3
import sys

# 插件以子进程方式调用本脚本；禁止在插件包目录生成 __pycache__。
if os.environ.get("PYTHONDONTWRITEBYTECODE") is None:
    sys.dont_write_bytecode = True

TZ = datetime.timezone(datetime.timedelta(hours=8))
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
MAX_SCAN = 2_000_000  # 每个 Msg_* 表最多扫描的最近行数上限（与插件 JSON Schema 的 maximum 一致）
MSG_TABLE_RE = re.compile(r"^Msg_[0-9a-f]{32}$")
PREFIX_RE = re.compile(r"^[A-Za-z0-9_@.\-]{2,80}:\r?\n")
XML_TAG_RE = re.compile(r"<([A-Za-z0-9_]+)[\s>/]")

# 微信 4.x local_type → 语义分类（未知值回落 other）
LOCAL_TYPES = {
    1: "text",
    3: "image",
    34: "voice",
    42: "card",
    43: "video",
    47: "sticker",
    48: "location",
    49: "app",
    50: "voip",
    10000: "system",
    10002: "revoke",
}

# 会话 username 归类（微信的 username 形态是稳定的）
SYSTEM_USERS = {
    "filehelper",
    "weixin",
    "fmessage",
    "medianote",
    "floatbottle",
    "newsapp",
    "notifymessage",
    "qqmail",
    "tmessage",
    "qmessage",
}


class ClipError(Exception):
    """脚本级错误：带稳定错误码，main() 统一输出 JSON。"""

    def __init__(self, code: str, message: str, candidates=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.candidates = candidates


def out_json(value) -> None:
    sys.stdout.write(json.dumps(value, ensure_ascii=False, indent=None))
    sys.stdout.write("\n")
    sys.stdout.flush()


def fail(error: ClipError) -> int:
    body = {"ok": False, "error": {"code": error.code, "message": error.message}}
    if error.candidates is not None:
        body["error"]["candidates"] = error.candidates
    out_json(body)
    return 2


def text_of(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value)


def iso_time(ts) -> str | None:
    if ts in (None, ""):
        return None
    try:
        return datetime.datetime.fromtimestamp(int(ts), TZ).isoformat(timespec="seconds")
    except (TypeError, ValueError, OSError):
        return None


def parse_time(value, *, end_of_day=False):
    """接受 epoch 秒（数字/数字串）或 YYYY-MM-DD[THH:MM[:SS]]；返回 epoch 秒。"""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip()
    if re.fullmatch(r"\d{9,12}", text):
        return int(text)
    for fmt, suffix in (
        ("%Y-%m-%dT%H:%M:%S", 0),
        ("%Y-%m-%d %H:%M:%S", 0),
        ("%Y-%m-%dT%H:%M", 0),
        ("%Y-%m-%d %H:%M", 0),
        ("%Y-%m-%d", 86399 if end_of_day else 0),
    ):
        try:
            dt = datetime.datetime.strptime(text, fmt).replace(tzinfo=TZ)
        except ValueError:
            continue
        return int(dt.timestamp()) + (suffix if fmt == "%Y-%m-%d" else 0)
    raise ClipError("INVALID_ARGS", f"无法解析时间参数：{value!r}（支持 epoch 秒或 YYYY-MM-DD[THH:MM[:SS]]）")


def require_decrypted(path_arg):
    decrypted = os.path.abspath(path_arg)
    if not os.path.isdir(decrypted):
        raise ClipError("SNAPSHOT_MISSING", f"解密快照目录不存在：{decrypted}。请先运行 wechat_snapshot_refresh 刷新快照。")
    session_db = os.path.join(decrypted, "session", "session.db")
    if not os.path.isfile(session_db):
        raise ClipError("SNAPSHOT_MISSING", f"快照缺少 session/session.db：{decrypted}。快照可能不完整，请重新刷新。")
    return decrypted


def open_ro(path: str) -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def table_columns(con: sqlite3.Connection, table: str) -> set:
    return {row[1] for row in con.execute(f'PRAGMA table_info("{table}")')}


def load_contacts(decrypted: str) -> dict:
    """username → {display, nick_name, remark, alias}；缺失 contact.db 时返回空表。"""
    path = os.path.join(decrypted, "contact", "contact.db")
    if not os.path.isfile(path):
        return {}
    try:
        con = open_ro(path)
    except sqlite3.Error:
        return {}
    try:
        cols = table_columns(con, "contact")
        if "username" not in cols:
            return {}
        wanted = ["username", "nick_name", "remark", "alias"]
        selected = [name for name in wanted if name in cols]
        sql = "SELECT " + ", ".join(f'"{name}"' for name in selected) + " FROM contact"
        contacts = {}
        for row in con.execute(sql):
            username = text_of(row["username"]).strip()
            if not username:
                continue
            nick = text_of(row["nick_name"]).strip() if "nick_name" in selected else ""
            remark = text_of(row["remark"]).strip() if "remark" in selected else ""
            alias = text_of(row["alias"]).strip() if "alias" in selected else ""
            display = remark or nick or alias or username
            contacts[username] = {"display": display, "nick_name": nick, "remark": remark, "alias": alias}
        return contacts
    finally:
        con.close()


def load_session_usernames(decrypted: str) -> list:
    path = os.path.join(decrypted, "session", "session.db")
    if not os.path.isfile(path):
        return []
    try:
        con = open_ro(path)
    except sqlite3.Error:
        return []
    try:
        cols = table_columns(con, "SessionTable")
        if "username" not in cols:
            return []
        return [text_of(row[0]).strip() for row in con.execute('SELECT username FROM SessionTable') if row[0]]
    except sqlite3.Error:
        return []
    finally:
        con.close()


def chat_kind(username: str) -> str:
    if username.endswith("@chatroom"):
        return "群聊"
    if username in SYSTEM_USERS:
        return "系统"
    if username.startswith("gh_"):
        return "公众号"
    if username.startswith("wxid_") or username.endswith("@openim") or ("@" not in username):
        return "私聊"
    return "其他"


def display_name(username: str, contacts: dict) -> str:
    entry = contacts.get(username)
    return entry["display"] if entry else username


def load_sessions(decrypted: str, contacts: dict) -> list:
    path = os.path.join(decrypted, "session", "session.db")
    if not os.path.isfile(path):
        raise ClipError("SNAPSHOT_MISSING", f"快照缺少 session/session.db：{decrypted}")
    con = open_ro(path)
    try:
        cols = table_columns(con, "SessionTable")
        if "username" not in cols:
            raise ClipError("DB_SCHEMA", "SessionTable 缺少 username 列，快照可能不是微信 4.x 结构。")
        wanted = [
            "username",
            "type",
            "unread_count",
            "summary",
            "last_timestamp",
            "sort_timestamp",
            "last_msg_sender",
            "last_sender_display_name",
        ]
        selected = [name for name in wanted if name in cols]
        order_col = "sort_timestamp" if "sort_timestamp" in selected else ("last_timestamp" if "last_timestamp" in selected else "username")
        sql = f'SELECT {", ".join(chr(34) + name + chr(34) for name in selected)} FROM SessionTable ORDER BY "{order_col}" DESC'
        sessions = []
        for row in con.execute(sql):
            username = text_of(row["username"]).strip()
            if not username:
                continue
            entry = contacts.get(username) or {}
            sessions.append(
                {
                    "username": username,
                    "name": entry.get("display") or text_of(row["last_sender_display_name"]).strip() or display_name(username, contacts),
                    "kind": chat_kind(username),
                    "unread": int(row["unread_count"] or 0) if "unread_count" in selected else 0,
                    "summary": text_of(row["summary"]) if "summary" in selected else "",
                    "last_time": iso_time(row["last_timestamp"]) if "last_timestamp" in selected else None,
                    "last_time_epoch": int(row["last_timestamp"] or 0) if "last_timestamp" in selected else 0,
                    "last_sender": text_of(row["last_msg_sender"]) if "last_msg_sender" in selected else "",
                }
            )
        return sessions
    finally:
        con.close()


def cmd_sessions(args) -> int:
    decrypted = require_decrypted(args.decrypted_dir)
    contacts = load_contacts(decrypted)
    sessions = load_sessions(decrypted, contacts)
    keyword = (args.keyword or "").strip().casefold()
    if keyword:
        sessions = [
            item
            for item in sessions
            if keyword in item["name"].casefold()
            or keyword in item["username"].casefold()
            or keyword in item["summary"].casefold()
        ]
    total = len(sessions)
    limit = max(1, min(args.limit or 50, 5000))
    out_json({"ok": True, "total": total, "count": min(total, limit), "sessions": sessions[:limit], "truncated": total > limit})
    return 0


def normalize_chat_candidates(usernames, contacts, query):
    q = query.strip().casefold()
    if not q:
        raise ClipError("INVALID_ARGS", "chat 不能为空。")
    if q in {u.casefold() for u in usernames}:
        exact_username = next(u for u in usernames if u.casefold() == q)
        return exact_username
    exact = []
    fuzzy = []
    for username in usernames:
        entry = contacts.get(username) or {}
        display = entry.get("display") or username
        alias = entry.get("alias") or ""
        if display.casefold() == q:
            exact.append(username)
        elif q in display.casefold() or (alias and q in alias.casefold()) or q in username.casefold():
            fuzzy.append(username)
    candidates = exact if exact else fuzzy
    if len(candidates) == 1:
        return candidates[0]
    payload = [
        {"username": username, "name": display_name(username, contacts), "kind": chat_kind(username)}
        for username in candidates[:20]
    ]
    if not candidates:
        raise ClipError(
            "CHAT_NOT_FOUND",
            f"未找到会话：{query!r}。可先用 wechat_list_sessions 查看可用会话名或 username。",
            candidates=[],
        )
    raise ClipError(
        "CHAT_AMBIGUOUS",
        f"会话名 {query!r} 匹配到 {len(candidates)} 个候选，请改用更精确的名称或直接传 username。",
        candidates=payload,
    )


def resolve_chat(decrypted: str, query: str, contacts: dict):
    usernames = list(contacts.keys())
    for username in load_session_usernames(decrypted):
        if username not in contacts:
            usernames.append(username)
    username = normalize_chat_candidates(usernames, contacts, query)
    return username, display_name(username, contacts)


def message_db_files(decrypted: str) -> list:
    directory = os.path.join(decrypted, "message")
    if not os.path.isdir(directory):
        return []
    return sorted(
        os.path.join(directory, name)
        for name in os.listdir(directory)
        if name.lower().endswith(".db") and os.path.isfile(os.path.join(directory, name))
    )


def find_message_table(decrypted: str, table: str):
    """返回 (db_path, con)；找不到返回 (None, None)。"""
    for path in message_db_files(decrypted):
        try:
            con = open_ro(path)
        except sqlite3.Error:
            continue
        try:
            hit = con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
        except sqlite3.Error:
            hit = None
        if hit:
            return path, con
        con.close()
    return None, None


def load_name_map(con: sqlite3.Connection) -> dict:
    try:
        rows = con.execute("SELECT rowid, user_name FROM Name2Id").fetchall()
    except sqlite3.Error:
        return {}
    return {int(row[0]): text_of(row[1]).strip() for row in rows if row[1]}


def zstd_available() -> bool:
    try:
        import zstandard  # noqa: F401

        return True
    except Exception:
        return False


def decode_content(raw, content_type) -> tuple:
    """返回 (文本, 是否解压失败)。"""
    if raw is None:
        return "", False
    if isinstance(raw, str):
        return raw, False
    data = bytes(raw)
    looks_zstd = data[:4] == ZSTD_MAGIC or int(content_type or 0) == 4
    if looks_zstd:
        try:
            import zstandard

            return zstandard.ZstdDecompressor().decompress(data, max_output_size=8 * 1024 * 1024).decode("utf-8", "replace"), False
        except ImportError:
            return "[压缩消息：当前 Python 缺少 zstandard 模块，未能解压]", True
        except Exception:
            # 不是合法的 zstd 帧时按原文处理，避免整条记录丢失
            return data.decode("utf-8", "replace"), False
    return data.decode("utf-8", "replace"), False


def strip_group_prefix(text: str, username: str) -> str:
    if username.endswith("@chatroom") and PREFIX_RE.match(text):
        return PREFIX_RE.sub("", text, count=1)
    return text


def classify(local_type, content: str) -> str:
    if content.startswith("<") and "sysmsg" in content[:400]:
        return "system"
    if "revokemsg" in content[:600]:
        return "revoke"
    if content.startswith("<"):
        name = XML_TAG_RE.search(content)
        if name and name.group(1) in {"msg", "appmsg", "sysmsg"}:
            return "app" if name.group(1) == "msg" else "system"
    return LOCAL_TYPES.get(int(local_type or 0), "other")


def normalize_limit(value, default=50, maximum=1000):
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(1, min(number, maximum))


def normalize_offset(value):
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def cmd_read(args) -> int:
    decrypted = require_decrypted(args.decrypted_dir)
    contacts = load_contacts(decrypted)
    username, name = resolve_chat(decrypted, args.chat, contacts)
    since = parse_time(args.since, end_of_day=False)
    until = parse_time(args.until, end_of_day=True)
    limit = normalize_limit(args.limit, default=50, maximum=1000)
    offset = normalize_offset(args.offset)
    order = "DESC" if (args.order or "asc").lower() == "desc" else "ASC"
    table = "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()
    if not MSG_TABLE_RE.match(table):
        raise ClipError("INTERNAL", "生成的消息表名不合法。")
    db_path, con = find_message_table(decrypted, table)
    if con is None:
        out_json(
            {
                "ok": True,
                "chat": {"username": username, "name": name, "kind": chat_kind(username)},
                "messages": [],
                "count": 0,
                "has_more": False,
                "next_offset": offset,
                "warnings": ["该会话在解密快照中没有消息表（可能从未产生消息或快照未包含）。"],
                "scanned_dbs": [],
            }
        )
        return 0

    name_map = load_name_map(con)
    where = []
    values = []
    if since is not None:
        where.append("create_time >= ?")
        values.append(since)
    if until is not None:
        where.append("create_time <= ?")
        values.append(until)
    cols = table_columns(con, table)
    content_type_col = "WCDB_CT_message_content" if "WCDB_CT_message_content" in cols else "NULL AS WCDB_CT_message_content"
    sql = (
        f'SELECT local_id, server_id, local_type, create_time, real_sender_id, message_content, {content_type_col} '
        f'FROM "{table}"'
    )
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += f' ORDER BY create_time {order}, local_id {order} LIMIT ? OFFSET ?'
    values.extend([limit + 1, offset])

    warnings = []
    messages = []
    zstd = zstd_available()
    try:
        rows = con.execute(sql, values).fetchall()
    except sqlite3.Error as exc:
        raise ClipError("DB_QUERY", f"读取消息表失败：{exc}")
    finally:
        con.close()

    has_more = len(rows) > limit
    for row in rows[:limit]:
        raw = row["message_content"]
        if raw is not None and not isinstance(raw, str) and not zstd:
            warnings.append("当前 Python 缺少 zstandard，压缩消息未能解压。请配置装有 zstandard 的 pythonPath。")
        content, failed = decode_content(raw, row["WCDB_CT_message_content"])
        content = strip_group_prefix(content, username)
        sender_username = name_map.get(int(row["real_sender_id"] or 0), "")
        messages.append(
            {
                "local_id": int(row["local_id"]),
                "server_id": int(row["server_id"] or 0),
                "time": iso_time(row["create_time"]),
                "time_epoch": int(row["create_time"] or 0),
                "type": classify(row["local_type"], content),
                "local_type": int(row["local_type"] or 0),
                "sender_username": sender_username,
                "sender_display_name": display_name(sender_username, contacts) if sender_username else "未知",
                "content": content,
            }
        )
    out_json(
        {
            "ok": True,
            "chat": {"username": username, "name": name, "kind": chat_kind(username)},
            "messages": messages,
            "count": len(messages),
            "has_more": has_more,
            "next_offset": offset + len(messages),
            "warnings": sorted(set(warnings)),
            "scanned_dbs": [db_path],
        }
    )
    return 0


def build_username_map(decrypted: str, contacts: dict, sessions: list) -> dict:
    mapping = {}
    for username in list(contacts.keys()) + [item["username"] for item in sessions]:
        mapping[hashlib.md5(username.encode("utf-8")).hexdigest()] = username
    return mapping


def collect_matches(args, decrypted, contacts, username_map, sessions):
    """扫描 message/*.db，返回 (matches, meta)。"""
    keyword = args.keyword.strip()
    since = parse_time(args.since, end_of_day=False)
    until = parse_time(args.until, end_of_day=True)
    limit = normalize_limit(args.limit, default=100, maximum=5000)
    chat_filter = None
    if args.chat:
        chat_filter, _ = resolve_chat(decrypted, args.chat, contacts)
    sender_query = (args.sender or "").strip()
    sender_query_fold = sender_query.casefold()
    matches = []
    scanned_dbs = []
    truncated = False
    warnings = set()
    max_scan_raw = args.max_scan
    if max_scan_raw is None:
        max_scan_raw = 200000
    max_scan = max(1, min(int(max_scan_raw), MAX_SCAN))
    zstd = zstd_available()

    for db_path in message_db_files(decrypted):
        try:
            con = open_ro(db_path)
        except sqlite3.Error:
            warnings.add(f"无法打开 {os.path.basename(db_path)}，已跳过。")
            continue
        scanned_dbs.append(db_path)
        try:
            tables = [
                row[0]
                for row in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")
                if MSG_TABLE_RE.match(row[0])
            ]
            name_map = load_name_map(con)
            for table in tables:
                digest = table[4:]
                username = username_map.get(digest, "")
                if chat_filter and username != chat_filter:
                    continue
                cols = table_columns(con, table)
                ct_col = "WCDB_CT_message_content" if "WCDB_CT_message_content" in cols else "NULL AS WCDB_CT_message_content"
                where = []
                values = []
                if since is not None:
                    where.append("create_time >= ?")
                    values.append(since)
                if until is not None:
                    where.append("create_time <= ?")
                    values.append(until)
                sql = (
                    f'SELECT local_id, local_type, create_time, real_sender_id, message_content, {ct_col} '
                    f'FROM "{table}"'
                )
                if where:
                    sql += " WHERE " + " AND ".join(where)
                sql += " ORDER BY create_time DESC LIMIT ?"
                values.append(max_scan + 1)
                try:
                    rows = con.execute(sql, values).fetchall()
                except sqlite3.Error:
                    warnings.add(f"读取 {table} 失败，已跳过。")
                    continue
                if len(rows) > max_scan:
                    truncated = True
                    rows = rows[:max_scan]
                for row in rows:
                    raw = row["message_content"]
                    if raw is not None and not isinstance(raw, str) and not zstd:
                        warnings.add("当前 Python 缺少 zstandard，部分压缩消息未参与搜索。")
                    content, _ = decode_content(raw, row["WCDB_CT_message_content"])
                    content = strip_group_prefix(content, username or "")
                    if keyword.casefold() not in content.casefold():
                        continue
                    sender_username = name_map.get(int(row["real_sender_id"] or 0), "")
                    sender_name = display_name(sender_username, contacts) if sender_username else "未知"
                    if sender_query and not (
                        sender_query_fold in sender_username.casefold() or sender_query_fold in sender_name.casefold()
                    ):
                        continue
                    if not username:
                        username = next((u for u in contacts if hashlib.md5(u.encode()).hexdigest() == digest), "")
                    chat_name = display_name(username, contacts) if username else f"未知会话({digest[:8]})"
                    snippet = re.sub(r"\s+", " ", content).strip()[:200]
                    matches.append(
                        {
                            "chat_username": username,
                            "chat_name": chat_name,
                            "chat_kind": chat_kind(username) if username else "未知",
                            "local_id": int(row["local_id"]),
                            "sender_username": sender_username,
                            "sender_display_name": sender_name,
                            "time": iso_time(row["create_time"]),
                            "time_epoch": int(row["create_time"] or 0),
                            "type": classify(row["local_type"], content),
                            "snippet": snippet,
                            "content": content[:4000],
                        }
                    )
        finally:
            con.close()

    matches.sort(key=lambda item: (item["time_epoch"], item["local_id"]), reverse=True)
    total = len(matches)
    if total > limit:
        truncated = True
    return matches[:limit], {
        "keyword": keyword,
        "total": total,
        "count": min(total, limit),
        "truncated": truncated,
        "scanned_dbs": scanned_dbs,
        "warnings": sorted(warnings),
    }


def cmd_search(args) -> int:
    decrypted = require_decrypted(args.decrypted_dir)
    contacts = load_contacts(decrypted)
    sessions = load_sessions(decrypted, contacts)
    username_map = build_username_map(decrypted, contacts, sessions)
    matches, meta = collect_matches(args, decrypted, contacts, username_map, sessions)
    out_json({"ok": True, **meta, "matches": matches})
    return 0


def resolve_out_path(decrypted: str, out_path: str) -> str:
    target = os.path.abspath(os.path.expanduser(out_path))
    dec_norm = os.path.normcase(decrypted)
    if os.path.normcase(target) == dec_norm or os.path.normcase(target).startswith(dec_norm + os.sep):
        raise ClipError("INVALID_ARGS", "导出路径不能位于解密快照目录内，请换一个位置。")
    if os.path.isdir(target):
        raise ClipError("INVALID_ARGS", f"导出路径是一个目录：{target}")
    return target


def cmd_export(args) -> int:
    decrypted = require_decrypted(args.decrypted_dir)
    contacts = load_contacts(decrypted)
    sessions = load_sessions(decrypted, contacts)
    username_map = build_username_map(decrypted, contacts, sessions)
    matches, meta = collect_matches(args, decrypted, contacts, username_map, sessions)
    target = resolve_out_path(decrypted, args.out)
    if os.path.exists(target) and not args.overwrite:
        raise ClipError("EXPORT_EXISTS", f"导出文件已存在：{target}。如需覆盖请传 overwrite=true。")
    fmt = (args.format or "").lower()
    if not fmt:
        fmt = "csv" if target.lower().endswith(".csv") else "json"
    if fmt not in {"json", "csv"}:
        raise ClipError("INVALID_ARGS", "format 只能是 json 或 csv。")
    parent = os.path.dirname(target)
    if parent:
        os.makedirs(parent, exist_ok=True)
    try:
        if fmt == "json":
            with open(target, "w", encoding="utf-8") as handle:
                json.dump(
                    {
                        "exported_at": datetime.datetime.now(tz=TZ).isoformat(timespec="seconds"),
                        "keyword": args.keyword,
                        **{key: value for key, value in meta.items() if key != "keyword"},
                        "matches": matches,
                    },
                    handle,
                    ensure_ascii=False,
                    indent=2,
                )
        else:
            with open(target, "w", encoding="utf-8-sig", newline="") as handle:
                writer = csv.writer(handle)
                writer.writerow(
                    ["chat_username", "chat_name", "chat_kind", "local_id", "sender_username", "sender_display_name", "time", "time_epoch", "type", "content"]
                )
                for item in matches:
                    writer.writerow(
                        [
                            item["chat_username"],
                            item["chat_name"],
                            item["chat_kind"],
                            item["local_id"],
                            item["sender_username"],
                            item["sender_display_name"],
                            item["time"],
                            item["time_epoch"],
                            item["type"],
                            item["content"],
                        ]
                    )
    except OSError as exc:
        raise ClipError("EXPORT_FAILED", f"写导出文件失败：{exc}")
    out_json(
        {
            "ok": True,
            "path": target,
            "format": fmt,
            "count": meta["count"],
            "total": meta["total"],
            "truncated": meta["truncated"],
            "bytes": os.path.getsize(target),
            "scanned_dbs": meta["scanned_dbs"],
            "warnings": meta["warnings"],
        }
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="微信 4.x 本地数据库只读解析（sessions/read/search/export）")
    sub = parser.add_subparsers(dest="command", required=True)

    sessions = sub.add_parser("sessions", help="列出会话")
    sessions.add_argument("--decrypted-dir", required=True)
    sessions.add_argument("--limit", type=int, default=50)
    sessions.add_argument("--keyword", default="")
    sessions.set_defaults(func=cmd_sessions)

    read = sub.add_parser("read", help="读取某会话的消息")
    read.add_argument("--decrypted-dir", required=True)
    read.add_argument("--chat", required=True)
    read.add_argument("--limit", type=int, default=50)
    read.add_argument("--offset", type=int, default=0)
    read.add_argument("--since", default="")
    read.add_argument("--until", default="")
    read.add_argument("--order", choices=["asc", "desc"], default="asc")
    read.set_defaults(func=cmd_read)

    for name, func in (("search", cmd_search), ("export", cmd_export)):
        cmd = sub.add_parser(name, help="关键词搜索" if name == "search" else "搜索并导出")
        cmd.add_argument("--decrypted-dir", required=True)
        cmd.add_argument("--keyword", required=True)
        cmd.add_argument("--chat", default="")
        cmd.add_argument("--since", default="")
        cmd.add_argument("--until", default="")
        cmd.add_argument("--sender", default="")
        cmd.add_argument("--limit", type=int, default=100)
        cmd.add_argument("--max-scan", type=int, default=None, help="每个消息表最多扫描的行数，缺省 200000，1..2000000 之外确定性钳制")
        if name == "export":
            cmd.add_argument("--out", required=True)
            cmd.add_argument("--format", choices=["json", "csv"], default="")
            cmd.add_argument("--overwrite", action="store_true")
        cmd.set_defaults(func=func)
    return parser


STDIN_DRIVER_FLAG = "--stdin-driver"


def _argv_from_stdin(payload: dict) -> list:
    command = payload.get("command")
    if command not in {"sessions", "read", "search", "export"}:
        raise ClipError("INVALID_ARGS", f"未知子命令：{command!r}")
    decrypted = payload.get("decrypted_dir") or os.path.join(
        os.environ.get("WECHAT_DATA_DIR", ""), "decrypted", "wechat"
    )
    argv = [command, "--decrypted-dir", str(decrypted)]
    for key, flag in (
        ("chat", "--chat"),
        ("keyword", "--keyword"),
        ("since", "--since"),
        ("until", "--until"),
        ("sender", "--sender"),
        ("order", "--order"),
        ("out", "--out"),
        ("format", "--format"),
    ):
        value = payload.get(key)
        if value is not None and str(value) != "":
            argv.extend([flag, str(value)])
    for key, flag in (("limit", "--limit"), ("offset", "--offset"), ("max_scan", "--max-scan")):
        value = payload.get(key)
        if value is not None:
            argv.extend([flag, str(int(value))])
    if payload.get("overwrite"):
        argv.append("--overwrite")
    return argv


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    if argv is None and STDIN_DRIVER_FLAG in sys.argv[1:]:
        try:
            payload = json.loads(sys.stdin.read() or "{}")
        except json.JSONDecodeError as exc:
            return fail(ClipError("INVALID_ARGS", f"stdin 参数不是合法 JSON：{exc}"))
        try:
            argv = _argv_from_stdin(payload)
        except ClipError as exc:
            return fail(exc)
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except ClipError as exc:
        return fail(exc)
    except BrokenPipeError:
        return 0
    except Exception as exc:  # noqa: BLE001 —— 兜底保证错误是结构化 JSON
        return fail(ClipError("INTERNAL", f"内部错误：{exc.__class__.__name__}: {exc}"))


if __name__ == "__main__":
    raise SystemExit(main())
