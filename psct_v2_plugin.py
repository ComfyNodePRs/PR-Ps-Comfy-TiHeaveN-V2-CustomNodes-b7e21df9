"""Photoshop 插件端状态上报（支持局域网多客户端）。

文件：`<user>/default/ps-comfy-tiheaven-v2/plugin-status.json`

```json
{
  "clients": {
    "psct-xxx": {
      "clientId": "psct-xxx",
      "hostname": "DESIGN-PC-01",
      "user": "Administrator",
      "version": "2.0.0",
      "lastRun": "2026-11-16T22:00:00Z",
      "lastSeen": "2026-11-16T22:05:00+08:00",
      "lastSeenTs": 1763301900,
      "firstSeen": "..."
    }
  }
}
```
"""

import json
import os
import time

import psct_v2_paths as paths

DIR_NAME = "ps-comfy-tiheaven-v2"
FILE_NAME = "plugin-status.json"
GITHUB_REPO_URL = "https://github.com/tiheaven/Ps-Comfy-TiHeaveN-V2-CustomNodes"
GITHUB_RELEASES_URL = f"{GITHUB_REPO_URL}/releases"
WEBSITE_URL = "https://psct.tiheaven.cn/"
WEBSITE_DOWNLOAD_URL = f"{WEBSITE_URL}#download"
DOWNLOAD_URL = GITHUB_RELEASES_URL

ONLINE_SECONDS = 45
CLIENT_TTL = 7 * 24 * 60 * 60
MAX_CLIENTS = 50


def _path():
    directory = os.path.join(paths.user_directory(), "default", DIR_NAME)
    os.makedirs(directory, exist_ok=True)
    return os.path.join(directory, FILE_NAME)


def load():
    try:
        with open(_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%S") + time.strftime("%z")


def _version_key(value):
    parts = []
    for piece in str(value or "").split("."):
        digits = "".join(ch for ch in piece if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts) or (0,)


def _clients(data):
    clients = data.get("clients")
    if isinstance(clients, dict):
        return {str(key): value for key, value in clients.items() if isinstance(value, dict)}
    return {}


def update(payload):
    data = load()
    clients = _clients(data)
    now = time.time()
    client_id = str(
        payload.get("clientId")
        or payload.get("client")
        or payload.get("hostname")
        or "unknown"
    ).strip()[:120]
    entry = clients.get(client_id) or {}
    if not entry.get("firstSeen"):
        entry["firstSeen"] = _now()
    entry["clientId"] = client_id
    for key, limit in (
        ("hostname", 80),
        ("user", 80),
        ("version", 40),
        ("lastRun", 40),
        ("ip", 60),
        ("hostName", 40),
        ("hostVersion", 40),
        ("platform", 40),
        ("osRelease", 60),
        ("arch", 30),
        ("userId", 80),
    ):
        value = str(payload.get(key) or "").strip()
        if value:
            entry[key] = value[:limit]
    entry["lastSeen"] = _now()
    entry["lastSeenTs"] = now
    clients[client_id] = entry

    # 清理过期客户端，并按最后上报时间限制总数
    for key in list(clients):
        try:
            seen = float(clients[key].get("lastSeenTs") or 0)
        except Exception:
            seen = 0
        if now - seen > CLIENT_TTL:
            clients.pop(key, None)
    if len(clients) > MAX_CLIENTS:
        ordered = sorted(
            clients.items(),
            key=lambda item: float(item[1].get("lastSeenTs") or 0),
            reverse=True,
        )
        clients = dict(ordered[:MAX_CLIENTS])

    data["clients"] = clients
    paths.atomic_write_json(_path(), data, make_backup=False)
    return data


def snapshot():
    data = load()
    now = time.time()
    clients = _clients(data)
    if not clients and (data.get("version") or data.get("lastRun")):
        # 兼容旧版单条状态文件
        clients["legacy"] = {
            "clientId": "legacy",
            "version": data.get("version") or "",
            "lastRun": data.get("lastRun") or "",
            "lastSeen": data.get("lastSeen") or "",
            "lastSeenTs": now - ONLINE_SECONDS - 1,
        }
    rows = []
    for client_id, entry in clients.items():
        try:
            seen = float(entry.get("lastSeenTs") or 0)
        except Exception:
            seen = 0
        rows.append(
            {
                "clientId": client_id,
                "hostname": entry.get("hostname") or "",
                "user": entry.get("user") or "",
                "ip": entry.get("ip") or "",
                "hostName": entry.get("hostName") or "",
                "hostVersion": entry.get("hostVersion") or "",
                "platform": entry.get("platform") or "",
                "osRelease": entry.get("osRelease") or "",
                "arch": entry.get("arch") or "",
                "userId": entry.get("userId") or "",
                "version": entry.get("version") or "",
                "lastRun": entry.get("lastRun") or "",
                "lastSeen": entry.get("lastSeen") or "",
                "online": now - seen <= ONLINE_SECONDS,
                "lastSeenTs": seen,
            }
        )
    rows.sort(key=lambda row: (row["online"], row["lastSeenTs"]), reverse=True)
    versions = {}
    for row in rows:
        version = row["version"] or "未知"
        versions[version] = versions.get(version, 0) + 1
    latest_version = ""
    if rows:
        latest_version = max(
            (row["version"] for row in rows if row["version"]),
            key=_version_key,
            default="",
        )
    return {
        "clients": rows,
        "onlineCount": sum(1 for row in rows if row["online"]),
        "totalCount": len(rows),
        "versions": versions,
        "latestVersion": latest_version,
        "version": rows[0]["version"] if rows else "",
        "lastRun": max((row["lastRun"] for row in rows if row["lastRun"]), default=""),
        "downloadUrl": DOWNLOAD_URL,
        "websiteUrl": WEBSITE_URL,
        "websiteDownloadUrl": WEBSITE_DOWNLOAD_URL,
        "githubUrl": GITHUB_REPO_URL,
    }
