"""`.psapi` 工作流文件的格式定义与校验（与 docs/02-api.md、docs/03-psapi.md 保持一致）。"""

import os
import re

SCHEMA = 2
SEED_KEY_PATTERN = re.compile(r"(^|_)seed$", re.IGNORECASE)
KIND = "ps-comfy-tiheaven/workflow"


class ApiError(Exception):
    """带 HTTP 语义的业务异常，由路由层统一转成 JSON 响应。"""

    def __init__(self, status, code, message, detail=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.detail = detail or {}


def _require(condition, code, message, detail=None):
    if not condition:
        raise ApiError(400, code, message, detail)


def normalize_meta(meta, prompt):
    """校验面板传来的 meta，返回补全后的副本。"""
    _require(isinstance(meta, dict), "invalid_meta", "meta 必须是对象")
    _require(meta.get("schema") == SCHEMA, "unsupported_schema",
             f"meta.schema 必须为 {SCHEMA}", {"got": meta.get("schema")})
    _require(isinstance(prompt, dict) and prompt, "invalid_prompt", "prompt 必须是非空对象")

    # 节点 id → 名称（面板上报，用于报错时给出人类可读的节点名）
    raw_names = meta.get("nodeNames")
    node_names = {}
    if isinstance(raw_names, dict):
        for key, value in list(raw_names.items())[:4000]:
            key_text = str(key).strip()
            if not key_text:
                continue
            if isinstance(value, dict):
                title = str(value.get("title") or "").strip()[:120]
                node_type = str(value.get("type") or "").strip()[:120]
            else:
                title = str(value).strip()[:120]
                node_type = ""
            if title or node_type:
                node_names[key_text] = {"title": title, "type": node_type}

    def node_label(node_id):
        item = node_names.get(str(node_id))
        if not item:
            return ""
        parts = []
        if item.get("title"):
            parts.append(f"节点标题：{item['title']}")
        if item.get("type"):
            parts.append(f"节点名称：{item['type']}")
        return f"（{' | '.join(parts)}）" if parts else ""

    params = meta.get("params")
    _require(isinstance(params, list), "invalid_params", "meta.params 必须是数组")

    normalized_params = []
    for row in params:
        _require(isinstance(row, dict), "invalid_params", "meta.params 的元素必须是对象")
        node_id = str(row.get("nodeId", ""))
        # 已忽略/不在 API 里的节点：直接丢弃，不导出到 meta.params
        if bool(row.get("ignored")):
            continue
        _require(node_id in prompt, "unknown_node",
                 f"params 引用了不存在的节点 {node_id}{node_label(node_id)}"
                 "，可能已禁用/绕过，或不会进入 API 导出",
                 {
                     "nodeId": node_id,
                     "nodeTitle": (node_names.get(node_id) or {}).get("title"),
                     "nodeType": (node_names.get(node_id) or {}).get("type"),
                 })
        items = row.get("items") or []
        _require(isinstance(items, list), "invalid_params", "params[].items 必须是数组")
        clean_items = []
        for item in items:
            _require(isinstance(item, dict) and item.get("key"), "invalid_params",
                     "params[].items[].key 不能为空")
            key = str(item["key"])
            _require(key in (prompt[node_id].get("inputs") or {}), "unknown_input",
                     f"节点 {node_id} 不存在输入 {key}", {"nodeId": node_id, "key": key})
            clean_item = {
                "key": key,
                "label": item.get("label") or key,
                "type": item.get("type") or "STRING",
                "value": item.get("value"),
                "multiline": bool(item.get("multiline")),
                "options": item.get("options"),
                "min": item.get("min"),
                "max": item.get("max"),
                "step": item.get("step"),
            }
            # 只有真正的 seed 参数才写 seedMode/controlAfterGenerate。
            # 普通 INT/FLOAT/COMBO 参数不再带 "fixed"/false，避免 UXP 误判。
            if key == "seed" or SEED_KEY_PATTERN.search(key):
                seed_mode = str(item.get("seedMode") or "").strip().lower()
                if seed_mode not in ("fixed", "randomize", "increment", "decrement"):
                    seed_mode = "randomize" if item.get("controlAfterGenerate") is True else "fixed"
                clean_item["seedMode"] = seed_mode
                clean_item["controlAfterGenerate"] = seed_mode != "fixed"
            clean_items.append(clean_item)
        normalized = {
            "nodeId": node_id,
            "order": row.get("order", 0),
            "title": row.get("title") or "",
            "displayTitle": row.get("displayTitle") or row.get("title") or node_id,
            "defaultIgnore": bool(row.get("defaultIgnore")),
            "items": clean_items,
        }
        normalized_params.append(normalized)

    image_node = meta.get("imageNode")
    if image_node:
        node_id = str(image_node.get("nodeId", ""))
        _require(node_id in prompt, "unknown_node",
                 f"imageNode 引用了不存在的节点 {node_id}{node_label(node_id)}")
        class_type = prompt[node_id].get("class_type")
        _require(class_type == "LoadImage", "invalid_image_node",
                 f"imageNode 必须是 LoadImage，实际是 {class_type}", {"nodeId": node_id})
        image_node = {"nodeId": node_id, "input": image_node.get("input") or "image"}

    output_node = meta.get("outputNode")
    if output_node:
        node_id = str(output_node.get("nodeId", ""))
        _require(node_id in prompt, "unknown_node",
                 f"outputNode 引用了不存在的节点 {node_id}{node_label(node_id)}")
        output_node = {"nodeId": node_id, "classType": prompt[node_id].get("class_type")}

    titles = {}
    raw_titles = meta.get("titles")
    if isinstance(raw_titles, dict):
        for key, value in list(raw_titles.items())[:4000]:
            node_id = str(key).strip()
            text_value = str(value).strip()
            if node_id in prompt and text_value:
                titles[node_id] = text_value[:80]

    images = []
    for entry in meta.get("images") or []:
        _require(isinstance(entry, dict), "invalid_images", "images[] 必须是对象")
        node_id = str(entry.get("nodeId", ""))
        _require(node_id in prompt, "unknown_node",
                 f"images 引用了不存在的节点 {node_id}{node_label(node_id)}")
        _require(prompt[node_id].get("class_type") == "LoadImage", "invalid_image_node",
                 f"images 里的节点必须是 LoadImage（{node_id} 是 {prompt[node_id].get('class_type')}）")
        images.append({
            "nodeId": node_id,
            "input": entry.get("input") or "image",
            "title": entry.get("title") or "",
            "isMain": bool(entry.get("isMain")),
        })

    workflow_meta = meta.get("workflow") or {}
    return {
        "schema": SCHEMA,
        "pluginMinVersion": meta.get("pluginMinVersion") or "2.0.0",
        "node": meta.get("node"),
        "key": str(meta.get("key") or "").strip(),
        "workflow": {
            "displayName": workflow_meta.get("displayName") or "",
            "order": workflow_meta.get("order"),
            "tip": workflow_meta.get("tip") or "",
        },
        "imageNode": image_node,
        "outputNode": output_node,
        "images": images,
        "titles": titles,
        "params": sorted(normalized_params, key=lambda row: (row.get("order") or 0)),
    }


def build_psapi(meta, prompt, ui_filename, ui_mtime, node_version, exported_at):
    """组装最终落盘的 .psapi 内容。"""
    document = dict(meta)
    document["node"] = node_version
    document.setdefault("workflow", {})
    document["source"] = {
        "uiFile": ui_filename,
        "uiMtime": round(float(ui_mtime), 3) if ui_mtime else None,
        "exportedAt": exported_at,
    }
    return {"kind": KIND, "schema": SCHEMA, "meta": document, "prompt": prompt}


def read_psapi(path):
    """读取并做最低限度校验，返回 (meta, prompt)。"""
    import json

    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict) or data.get("kind") != KIND:
        raise ApiError(422, "invalid_psapi", "不是有效的 .psapi 文件")
    if data.get("schema") != SCHEMA:
        raise ApiError(422, "unsupported_schema", f"不支持的 .psapi 版本 {data.get('schema')}")
    return data.get("meta") or {}, data.get("prompt") or {}


def psapi_paths(category, name):
    from psct_v2_paths import UI_SUFFIX, api_filename, safe_path

    return {
        "ui": safe_path(category, name + UI_SUFFIX),
        "api": safe_path(category, api_filename(name)),
    }


def is_stale(ui_mtime, api_mtime, tolerance=1.0):
    if not ui_mtime or not api_mtime:
        return False
    return ui_mtime > api_mtime + tolerance


def guess_display_name(filename):
    return os.path.splitext(os.path.basename(filename))[0]
