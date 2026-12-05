"""工作流参数预设与 key 唯一性辅助。"""

import json
import os
import re
import secrets
import shutil
import threading
import time

import psct_v2_paths as paths

DIR_NAME = "ps-comfy-tiheaven-v2"
PRESET_DIR = "presets"
KEY_RE = re.compile(r"^[a-f0-9]{32}$")
MAX_PRESETS = 100
MAX_NAME = 32
RESERVED_NAMES = {"默认", "默认预设", "default", "default preset", "__default__"}


def preset_directory(create=True):
    root = os.path.join(paths.user_directory(), "default", DIR_NAME, PRESET_DIR)
    if create:
        os.makedirs(root, exist_ok=True)
    return root


def preset_path(key):
    if not KEY_RE.match(str(key or "")):
        raise ValueError("invalid key")
    return os.path.join(preset_directory(), key + ".json")


def valid_key(key):
    return bool(KEY_RE.match(str(key or "")))


def new_key():
    return secrets.token_hex(16)


def clean_name(name):
    text = str(name or "").strip()
    if not text or len(text) > MAX_NAME:
        return ""
    if text.lower() in {item.lower() for item in RESERVED_NAMES}:
        return ""
    if any(ord(char) < 32 for char in text):
        return ""
    return text


def _clean_values(values):
    if not isinstance(values, dict):
        return {}
    result = {}
    for node_id, items in list(values.items())[:500]:
        node_id = str(node_id)
        if not node_id or not isinstance(items, dict):
            continue
        target = {}
        for key, entry in list(items.items())[:100]:
            key = str(key)
            if not key:
                continue
            if isinstance(entry, dict):
                value = entry.get("value")
                mode = str(entry.get("seedMode") or "").strip().lower()
                if mode not in ("fixed", "randomize", "increment", "decrement"):
                    control = entry.get("controlAfterGenerate")
                    if control is True:
                        mode = "randomize"
                    elif control is False:
                        mode = "fixed"
                if mode in ("fixed", "randomize", "increment", "decrement"):
                    target[key] = {"value": value, "seedMode": mode}
                else:
                    target[key] = {"value": value}
            elif isinstance(entry, (str, int, float, bool)) or entry is None:
                target[key] = {"value": entry}
        result[node_id] = target
    return result


def _clean_references(references):
    if not isinstance(references, dict):
        return {}
    result = {}
    for node_id, value in list(references.items())[:500]:
        node_id = str(node_id).strip()
        value = str(value or "").strip()
        if node_id and value:
            result[node_id] = value[:500]
    return result


def _clean_visibility(visibility):
    if not isinstance(visibility, dict):
        return {}
    result = {}
    for node_id, visible in list(visibility.items())[:500]:
        node_id = str(node_id)
        if node_id:
            result[node_id] = bool(visible)
    return result


def load(key):
    try:
        with open(preset_path(key), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return {}
    presets = data.get("presets") if isinstance(data, dict) else None
    if not isinstance(presets, dict):
        return {}
    result = {}
    for name, payload in presets.items():
        name = clean_name(name)
        if not name or not isinstance(payload, dict):
            continue
        result[name] = {
            "updatedAt": str(payload.get("updatedAt") or ""),
            "values": _clean_values(payload.get("values")),
            "visibility": _clean_visibility(payload.get("visibility")),
            "references": _clean_references(payload.get("references")),
        }
    return result


def save(key, name, values, overwrite=True, visibility=None, references=None):
    name = clean_name(name)
    if not name:
        raise ValueError("invalid preset name")
    data = {}
    try:
        with open(preset_path(key), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    presets = data.get("presets")
    if not isinstance(presets, dict):
        presets = {}
    if name in presets and not overwrite:
        raise FileExistsError(name)
    presets[name] = {
        "updatedAt": paths.timestamp_iso(time.time()),
        "values": _clean_values(values),
        "visibility": _clean_visibility(visibility),
        "references": _clean_references(references),
    }
    data.update({"version": 1, "key": key, "presets": presets})
    paths.atomic_write_json(preset_path(key), data, make_backup=False)
    return name


def delete(key, name):
    name = clean_name(name)
    try:
        with open(preset_path(key), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return False
    presets = data.get("presets") if isinstance(data, dict) else None
    if not isinstance(presets, dict) or name not in presets:
        return False
    del presets[name]
    data["presets"] = presets
    paths.atomic_write_json(preset_path(key), data, make_backup=False)
    return True


def iter_psapi_files():
    root = paths.workflow_root()
    for category in paths.list_categories():
        directory = os.path.join(root, category)
        try:
            entries = os.scandir(directory)
        except OSError:
            continue
        for entry in entries:
            if entry.is_file() and entry.name.startswith(paths.API_PREFIX) and entry.name.endswith(paths.API_SUFFIX):
                yield entry.path


def key_in_use(key, exclude=None):
    key = str(key or "")
    exclude = os.path.abspath(exclude) if exclude else ""
    for path in iter_psapi_files():
        if exclude and os.path.abspath(path) == exclude:
            continue
        try:
            with open(path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            value = str((data.get("meta") or {}).get("key") or "")
        except Exception:
            continue
        if value and value == key:
            return True
    return False


def ensure_key(preferred="", exclude=None):
    key = str(preferred or "")
    if not valid_key(key) or key_in_use(key, exclude=exclude):
        key = new_key()
        while key_in_use(key, exclude=exclude):
            key = new_key()
    return key


def migrate(old_key, new_key):
    if not valid_key(old_key) or not valid_key(new_key) or old_key == new_key:
        return
    source = preset_path(old_key)
    target = preset_path(new_key)
    if os.path.isfile(source) and not os.path.exists(target):
        try:
            shutil.copy2(source, target)
        except OSError:
            pass


def _created_at(api_path):
    try:
        stem = paths.api_stem(os.path.basename(api_path))
        ui_path = os.path.join(os.path.dirname(api_path), stem + paths.UI_SUFFIX)
        if os.path.isfile(ui_path):
            return os.path.getctime(ui_path)
    except OSError:
        pass
    try:
        return os.path.getctime(api_path)
    except OSError:
        try:
            return os.path.getmtime(api_path)
        except OSError:
            return 0


_DEDUPE_LOCK = threading.Lock()


def dedupe_keys():
    """修复跨分组重复 key；保留创建最早的工作流，较新的重新生成。"""
    if not _DEDUPE_LOCK.acquire(blocking=False):
        return None
    try:
        return _dedupe_keys_unlocked()
    finally:
        _DEDUPE_LOCK.release()


def _dedupe_keys_unlocked():
    groups = {}
    for path in iter_psapi_files():
        try:
            with open(path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            key = str((data.get("meta") or {}).get("key") or "")
        except Exception:
            continue
        if not valid_key(key):
            continue
        groups.setdefault(key, []).append(path)

    repaired = []
    for key, paths in groups.items():
        if len(paths) < 2:
            continue
        paths.sort(key=lambda path: (_created_at(path), path))
        keep = paths[0]
        for path in paths[1:]:
            new_key = ensure_key("", exclude=path)
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    data = json.load(handle)
                data.setdefault("meta", {})["key"] = new_key
                paths.atomic_write_json(path, data, make_backup=False)
                migrate(key, new_key)
                repaired.append({
                    "path": path,
                    "oldKey": key,
                    "newKey": new_key,
                    "kept": keep,
                })
            except Exception:
                continue
    return repaired


def delete_key(key):
    if not valid_key(key):
        return False
    path = preset_path(key)
    try:
        if os.path.isfile(path):
            os.remove(path)
            return True
    except OSError:
        pass
    return False


def prune_orphans(days=7):
    """删除长期没有对应 .psapi 的孤立预设。"""
    cutoff = time.time() - max(1, int(days)) * 86400
    removed = []
    try:
        entries = os.scandir(preset_directory(create=False))
    except OSError:
        return removed
    for entry in entries:
        if not entry.is_file() or not entry.name.endswith(".json"):
            continue
        key = entry.name[:-5]
        if not valid_key(key):
            continue
        try:
            if entry.stat().st_mtime > cutoff:
                continue
        except OSError:
            continue
        if key_in_use(key):
            continue
        try:
            os.remove(entry.path)
            removed.append(key)
        except OSError:
            continue
    return removed
