"""跨工作流共享的最近提示词。

位置：`<user>/default/ps-comfy-tiheaven-v2/prompt-history.json`

- 不再写入 UXP 的 localStorage / secureStorage；
- 由 UXP 通过 `/ps-comfy-tiheaven/v2/prompt-history` 读写；
- 最多保存 50 条，具体显示条数由 UXP 设置决定。
"""

import json
import os

import psct_v2_paths as paths

DIR_NAME = "ps-comfy-tiheaven-v2"
FILE_NAME = "prompt-history.json"
MAX_PROMPTS = 50


def _directory():
    directory = os.path.join(paths.user_directory(), "default", DIR_NAME)
    os.makedirs(directory, exist_ok=True)
    return directory


def history_path():
    return os.path.join(_directory(), FILE_NAME)


def _normalise(values):
    prompts = []
    for value in values or []:
        if not isinstance(value, str):
            continue
        text = value.strip()
        if text and text not in prompts:
            prompts.append(text)
        if len(prompts) >= MAX_PROMPTS:
            break
    return prompts


def load():
    try:
        with open(history_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return []
    if isinstance(data, dict):
        data = data.get("prompts")
    return _normalise(data if isinstance(data, list) else [])


def save(values):
    prompts = _normalise(values)
    paths.atomic_write_json(
        history_path(),
        {"version": 1, "prompts": prompts},
        make_backup=False,
    )
    return prompts
