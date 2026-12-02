"""统一日志：节点与前端面板写同一个文件，靠行内 `source` 区分来源。

- 位置：`<user>/default/ps-comfy-tiheaven-v2/logs/PSCT.log`
  （不要放 input/ — 那个目录每次启动会被清空；也不要放 custom_nodes/ — 那是 git 仓库）
- 格式：每行一个 JSON 对象，便于 grep / 程序解析
- 体积：单文件超过 8MB 时滚动成 `.1`，只保留一份历史
- 安全：单条消息截断 2KB；debug 默认不落盘，可用 PSCT_DEBUG_LOG=1 开启
"""

import json
import os
import time

import psct_v2_paths

DIR_NAME = "ps-comfy-tiheaven-v2"
FILE_PREFIX = "PSCT"
KEEP_DAYS = 14
import re
_NAME_RE = re.compile(r"^(?:PSCT|psct)-(\d{8})\.log(?:\.(\d+))?$")
MAX_BYTES = 8 * 1024 * 1024
MAX_MESSAGE = 2000
LEVELS = ("debug", "info", "warn", "error")
DEBUG_LOG = os.environ.get("PSCT_DEBUG_LOG", "").strip().lower() in ("1", "true", "yes")


def log_directory(create=True):
    root = os.path.join(psct_v2_paths.user_directory(), "default", DIR_NAME, "logs")
    if create:
        os.makedirs(root, exist_ok=True)
    return root


def log_path(day_stamp=None):
    """当天日志文件：PSCT-YYYYMMDD.log"""
    stamp = day_stamp or time.strftime("%Y%m%d")
    return os.path.join(log_directory(), f"{FILE_PREFIX}-{stamp}.log")


def _cleanup_old(days=KEEP_DAYS):
    """只删自己的 PSCT-YYYYMMDD.log*，保留最近 N 天。"""
    try:
        cutoff = time.time() - max(1, int(days)) * 86400
        for entry in os.scandir(log_directory(create=False)):
            match = _NAME_RE.match(entry.name)
            if not match or not entry.is_file():
                continue
            try:
                file_time = time.mktime(time.strptime(match.group(1), "%Y%m%d"))
            except ValueError:
                continue
            if file_time < cutoff:
                os.remove(entry.path)
    except Exception:
        pass


def _rotate_if_needed(path):
    try:
        if os.path.getsize(path) <= MAX_BYTES:
            return
    except OSError:
        return
    try:
        os.replace(path, path + ".1")
    except OSError:
        pass


def write(source, level, message, data=None):
    """追加一条日志；任何异常都吞掉，日志不能影响主流程。"""
    try:
        level = level if level in LEVELS else "info"
        if level == "debug" and not DEBUG_LOG:
            return
        line = {
            "t": time.strftime("%Y-%m-%dT%H:%M:%S") + time.strftime("%z"),
            "source": source if source in ("panel", "ps") else "node",
            "level": level,
            "msg": str(message)[:MAX_MESSAGE].replace("\r", " ").replace("\n", " "),
        }
        if isinstance(data, dict) and data:
            line["data"] = data
        path = log_path()
        _rotate_if_needed(path)
        _cleanup_old()
        with open(path, "a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(line, ensure_ascii=False) + "\n")
    except Exception:
        pass


def tail(limit=200):
    """返回最后 N 行（跨天文件按日期从新到旧累计）。"""
    limit = max(1, min(2000, int(limit or 200)))
    try:
        directory = log_directory(create=False)
        files = [
            entry.path
            for entry in os.scandir(directory)
            if entry.is_file() and _NAME_RE.match(entry.name)
        ]
        files.sort(reverse=True)  # 文件名含日期，倒序即最新在前
        collected = []
        for path in files:
            with open(path, "r", encoding="utf-8", errors="replace") as handle:
                lines = handle.readlines()
            collected = lines[-limit:] + collected
            if len(collected) >= limit:
                break
        return "".join(collected[-limit:])
    except Exception:
        return ""

def list_files():
    """返回日志目录下的文件列表与总占用。"""
    files = []
    total = 0
    try:
        for entry in os.scandir(log_directory(create=False)):
            if not entry.is_file() or not _NAME_RE.match(entry.name):
                continue
            try:
                stat = entry.stat()
            except OSError:
                continue
            total += stat.st_size
            files.append(
                {
                    "name": entry.name,
                    "size": stat.st_size,
                    "mtime": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(stat.st_mtime)),
                }
            )
    except OSError:
        pass
    files.sort(key=lambda item: item["name"], reverse=True)
    return {"files": files, "totalSize": total, "path": log_directory()}


def read_file(name, limit=3000):
    """读取单个日志并解析成 JSON 记录；无法解析的行作为 raw 返回。"""
    safe = str(name or "")
    if not _NAME_RE.match(safe):
        return None
    path = os.path.join(log_directory(create=False), safe)
    if not os.path.isfile(path):
        return None
    limit = max(1, min(10000, int(limit or 3000)))
    entries = []
    truncated = False
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            lines = handle.readlines()
        if len(lines) > limit:
            lines = lines[-limit:]
            truncated = True
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except Exception:
                entries.append({"raw": line[:MAX_MESSAGE]})
                continue
            if not isinstance(item, dict):
                entries.append({"raw": line[:MAX_MESSAGE]})
                continue
            entries.append(
                {
                    "t": item.get("t") or "",
                    "source": item.get("source") or "",
                    "level": item.get("level") or "info",
                    "msg": item.get("msg") or "",
                    "data": item.get("data") if isinstance(item.get("data"), dict) else None,
                }
            )
    except OSError:
        return None
    return {
        "name": safe,
        "size": os.path.getsize(path),
        "entries": entries,
        "truncated": truncated,
    }


def delete_file(name):
    safe = str(name or "")
    if not _NAME_RE.match(safe):
        return False
    path = os.path.join(log_directory(create=False), safe)
    try:
        if os.path.isfile(path):
            os.remove(path)
            return True
    except OSError:
        pass
    return False


def clear_all():
    removed = 0
    try:
        for entry in os.scandir(log_directory(create=False)):
            if entry.is_file() and _NAME_RE.match(entry.name):
                try:
                    os.remove(entry.path)
                    removed += 1
                except OSError:
                    pass
    except OSError:
        pass
    return removed

