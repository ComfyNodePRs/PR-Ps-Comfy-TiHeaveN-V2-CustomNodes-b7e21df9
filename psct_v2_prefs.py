"""分组 / 工作流的排序偏好。

文件：`<user>/default/ps-comfy-tiheaven-v2/prefs.json`

```json
{
  "categories": ["默认", "test测试分组1", "..."],
  "workflows": { "默认": ["工作流B", "工作流A"] }
}
```

- 未记录的条目按名称排序追加在后面；
- “默认”分组永远排在第一位，不参与排序。
"""

import json
import os

import psct_v2_paths as paths

DIR_NAME = "ps-comfy-tiheaven-v2"
FILE_NAME = "prefs.json"
DEFAULT_CATEGORY = "默认"


def _directory():
    directory = os.path.join(paths.user_directory(), "default", DIR_NAME)
    os.makedirs(directory, exist_ok=True)
    return directory


def prefs_path():
    return os.path.join(_directory(), FILE_NAME)


def load():
    try:
        with open(prefs_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return {"categories": [], "workflows": {}}
    categories = []
    for name in data.get("categories") or []:
        text = str(name).strip()
        if text and text not in categories:
            categories.append(text)
    workflows = {}
    raw = data.get("workflows")
    if isinstance(raw, dict):
        for key, value in raw.items():
            if not isinstance(value, list):
                continue
            key_text = str(key).strip()
            if not key_text:
                continue
            names = []
            for item in value:
                text = str(item).strip()
                if text and text not in names:
                    names.append(text)
            workflows[key_text] = names
    return {"categories": categories, "workflows": workflows}


def save(prefs):
    paths.atomic_write_json(prefs_path(), prefs, make_backup=False)


def _dedupe(names):
    result = []
    for name in names:
        text = str(name).strip()
        if text and text not in result:
            result.append(text)
    return result


def ordered_categories(names):
    names = _dedupe(names)
    prefs = load()
    known = [name for name in prefs["categories"] if name in names]
    rest = sorted(name for name in names if name not in known)
    ordered = known + rest
    if DEFAULT_CATEGORY in ordered:
        ordered.remove(DEFAULT_CATEGORY)
        ordered.insert(0, DEFAULT_CATEGORY)
    return ordered


def workflow_names(category):
    directory = paths.safe_path(category)
    names = []
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return names
    for entry in entries:
        if not entry.is_file():
            continue
        filename = entry.name
        # 只以 .json（UI 工作流）为准；孤立 .psapi 不再作为工作流显示
        if filename.endswith(paths.UI_SUFFIX):
            names.append(filename[: -len(paths.UI_SUFFIX)])
    return _dedupe(names)


def ordered_workflows(category, names):
    names = _dedupe(names)
    prefs = load()
    known = [name for name in prefs["workflows"].get(category, []) if name in names]
    rest = sorted(name for name in names if name not in known)
    return known + rest


def move_category(name, direction):
    if not name or name == DEFAULT_CATEGORY:
        return False
    categories = ordered_categories(paths.list_categories())
    if name not in categories:
        return False
    index = categories.index(name)
    target = index - 1 if direction == "up" else index + 1
    if target < 1 or target >= len(categories):
        return False
    categories[index], categories[target] = categories[target], categories[index]
    prefs = load()
    prefs["categories"] = categories
    save(prefs)
    return True


def move_workflow(category, name, direction):
    names = ordered_workflows(category, workflow_names(category))
    if name not in names:
        return False
    index = names.index(name)
    target = index - 1 if direction == "up" else index + 1
    if target < 0 or target >= len(names):
        return False
    names[index], names[target] = names[target], names[index]
    prefs = load()
    prefs["workflows"][category] = names
    save(prefs)
    return True

def append_category(name):
    """新建分组：追加到末尾（不改变已有顺序）。"""
    name = str(name).strip()
    if not name:
        return
    prefs = load()
    if name not in prefs["categories"]:
        prefs["categories"].append(name)
        save(prefs)


def append_workflow(category, name):
    """新建/导出工作流：追加到该分组末尾。"""
    category = str(category).strip()
    name = str(name).strip()
    if not category or not name:
        return
    prefs = load()
    names = prefs["workflows"].setdefault(category, [])
    if name not in names:
        names.append(name)
        save(prefs)


def remove_workflow(category, name):
    category = str(category).strip()
    name = str(name).strip()
    prefs = load()
    names = prefs["workflows"].get(category)
    if not names or name not in names:
        return
    names.remove(name)
    save(prefs)


def rename_category(old, new):
    old = str(old).strip()
    new = str(new).strip()
    if not old or not new or old == new:
        return
    prefs = load()
    prefs["categories"] = [new if item == old else item for item in prefs["categories"]]
    if new not in prefs["categories"]:
        prefs["categories"].append(new)
    if old in prefs["workflows"]:
        prefs["workflows"][new] = prefs["workflows"].pop(old)
    save(prefs)


def remove_category(name):
    name = str(name).strip()
    if not name or name == DEFAULT_CATEGORY:
        return
    prefs = load()
    prefs["categories"] = [item for item in prefs["categories"] if item != name]
    prefs["workflows"].pop(name, None)
    save(prefs)


def set_category_order(order):
    """一次性写入完整分组顺序；必须与磁盘分组一一对应。"""
    names = _dedupe(order or [])
    existing = set(paths.list_categories())
    if set(names) != existing:
        return False
    if DEFAULT_CATEGORY in names:
        names.remove(DEFAULT_CATEGORY)
        names.insert(0, DEFAULT_CATEGORY)
    prefs = load()
    prefs["categories"] = names
    save(prefs)
    return True


def set_workflow_order(category, order):
    """一次性写入某分组的完整工作流顺序；必须与磁盘文件一一对应。"""
    names = _dedupe(order or [])
    existing = set(workflow_names(category))
    if set(names) != existing:
        return False
    prefs = load()
    prefs["workflows"][category] = names
    save(prefs)
    return True

