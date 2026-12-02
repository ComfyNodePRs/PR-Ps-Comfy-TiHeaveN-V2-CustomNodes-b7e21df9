"""V2 工作流目录与文件操作的基础工具：路径容纳、名称清洗、原子写、备份、非有限数清洗。"""

import json
import math
import os
import re
import shutil
import time

ROOT_NAME = "Ps-Comfy-TiHeaveN-V2"
DEFAULT_CATEGORY = "默认"
API_SUFFIX = ".psapi"
# .psapi 以点开头：ComfyUI 前端 /userdata 用 glob('**/*') 列目录，
# Python 的 glob 不匹配以 "." 开头的文件，所以前端工作流列表里看不到它。
API_PREFIX = "."
UI_SUFFIX = ".json"
MAX_NAME_LEN = 64

_ILLEGAL = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]')
_WIN_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


def user_directory():
    """ComfyUI 的 user 根目录（通常 <base>/user）。"""
    import folder_paths

    getter = getattr(folder_paths, "get_user_directory", None)
    if getter is not None:
        try:
            path = getter()
            if path:
                return path
        except Exception:
            pass
    return os.path.join(folder_paths.base_path, "user")


def workflow_root(create=True):
    root = os.path.join(user_directory(), "default", "workflows", ROOT_NAME)
    if create:
        os.makedirs(root, exist_ok=True)
    return root


def sanitize_name(name, fallback="未命名"):
    """清洗分类名/工作流名：去掉非法字符，限制长度，规避 Windows 保留名。"""
    text = name if isinstance(name, str) else ""
    text = _ILLEGAL.sub("", text)
    text = re.sub(r"\s+", " ", text).strip()
    text = text.strip(".")
    if len(text) > MAX_NAME_LEN:
        text = text[:MAX_NAME_LEN].strip()
    if not text:
        text = fallback
    if text.upper() in _WIN_RESERVED:
        text = "_" + text
    if text.startswith("."):
        text = "_" + text.lstrip(".")
        if not text.strip("_"):
            text = fallback
    return text


def sanitize_category(name):
    return sanitize_name(name, DEFAULT_CATEGORY)


def safe_path(*parts, must_exist=False):
    """把若干路径片段拼到工作流根目录下，并做容纳校验。"""
    root = workflow_root()
    path = os.path.abspath(os.path.join(root, *parts))
    if os.path.commonpath([root, path]) != root:
        raise ValueError("路径越界")
    if must_exist and not os.path.exists(path):
        raise FileNotFoundError(path)
    return path


def ensure_category(name):
    category = sanitize_category(name)
    os.makedirs(safe_path(category), exist_ok=True)
    return category


def list_categories():
    root = workflow_root()
    return sorted(
        (entry.name for entry in os.scandir(root) if entry.is_dir()),
        key=category_sort_key,
    )


def category_sort_key(name):
    match = re.match(r"^(\d+)", name)
    return (0, int(match.group(1)), name) if match else (1, 0, name)


def api_filename(name):
    """工作流名 → 磁盘上的 .psapi 文件名（带点前缀）"""
    return API_PREFIX + name + API_SUFFIX


def api_stem(filename):
    """磁盘文件名 → 工作流名（去掉点前缀与 .psapi 后缀）"""
    text = filename
    if text.endswith(API_SUFFIX):
        text = text[: -len(API_SUFFIX)]
    if text.startswith(API_PREFIX):
        text = text[len(API_PREFIX):]
    return text


def parse_workflow_name(filename):
    """工作流名称按文件原名处理，不再解析 `01` 前缀或 `[副标题]`。"""
    base = filename
    for suffix in (API_SUFFIX, UI_SUFFIX):
        if base.endswith(suffix):
            base = base[: -len(suffix)]
    if base.startswith(API_PREFIX):
        base = base[len(API_PREFIX):]
    return {"name": base, "order": 0, "displayName": base, "tip": ""}


def clean_nonfinite(value):
    """把 NaN / Infinity 递归替换成 None，保证能写出合法 JSON。"""
    if isinstance(value, float):
        return None if (math.isnan(value) or math.isinf(value)) else value
    if isinstance(value, dict):
        return {key: clean_nonfinite(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean_nonfinite(item) for item in value]
    return value


def backup_file(path):
    if not os.path.isfile(path):
        return None
    stamp = time.strftime("%Y%m%d-%H%M%S")
    # 备份用点前缀：ComfyUI 前端用 glob('*') 列 workflows，点文件不会被列出来
    directory, name = os.path.split(path)
    target = os.path.join(directory, f".{name}.bak-{stamp}")
    if os.path.exists(target):
        target = os.path.join(directory, f".{name}.bak-{stamp}-{int(time.time() * 1000) % 1000:03d}")
    shutil.copy2(path, target)
    return os.path.basename(target)


def atomic_write_json(path, payload, make_backup=True):
    """先写 .tmp 再 replace；返回备份文件名（没有则为 None）。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    text = json.dumps(clean_nonfinite(payload), ensure_ascii=False, allow_nan=False, indent=2)
    # 临时文件同样点前缀，避免保存瞬间被前端列成工作流
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    backup = backup_file(path) if make_backup else None
    os.replace(tmp, path)
    return backup


def read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def remove_file(path):
    if os.path.isfile(path):
        os.remove(path)
        return True
    return False


def timestamp_iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(epoch))
