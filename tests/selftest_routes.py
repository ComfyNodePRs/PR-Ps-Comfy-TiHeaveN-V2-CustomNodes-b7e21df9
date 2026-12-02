"""不依赖 ComfyUI 进程的路由自测：用 aiohttp 测试客户端跑一遍全部接口。

用法（ComfyUI 的 python 环境）：
    python tests/selftest_routes.py
"""

import asyncio
import copy
import json
import os
import sys
import tempfile

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import psct_v2_paths  # noqa: E402
import psct_v2_routes  # noqa: E402

FAILURES = []


def check(condition, message):
    if condition:
        print(f"  ok   {message}")
    else:
        print(f"  FAIL {message}")
        FAILURES.append(message)


def sample_payload():
    prompt = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "Ps-Comfy-TiHeaveN/empty.png"}},
        "9": {"class_type": "CLIPTextEncode", "inputs": {"text": "", "clip": ["4", 0]}},
        "32": {"class_type": "PreviewImage", "inputs": {"images": ["25", 0]}},
    }
    workflow = {
        "last_node_id": 32,
        "last_link_id": 1,
        "nodes": [
            {"id": 1, "type": "LoadImage", "title": "main", "inputs": [], "outputs": []},
            {"id": 9, "type": "CLIPTextEncode", "title": "#01 提示词 [text]", "inputs": [], "outputs": []},
            {"id": 32, "type": "PreviewImage", "title": "", "inputs": [], "outputs": []},
        ],
        "links": [],
    }
    meta = {
        "schema": 2,
        "pluginMinVersion": "2.0.0",
        "workflow": {"displayName": "测试流程", "order": 1, "tip": "自测"},
        "imageNode": {"nodeId": "1", "input": "image"},
        "outputNode": {"nodeId": "32"},
        "titles": {"9": "提示词", "32": "预览图像"},
        "params": [
            {
                "nodeId": "9",
                "order": 1,
                "title": "#01 提示词 [text]",
                "displayTitle": "提示词",
                "items": [
                    {"key": "text", "label": "text", "type": "STRING", "value": "", "multiline": True}
                ],
            }
        ],
    }
    return {"workflow": workflow, "prompt": prompt, "meta": meta}


async def main():
    workspace = tempfile.mkdtemp(prefix="psv2-selftest-")
    psct_v2_paths.user_directory = lambda: workspace  # 隔离到临时目录，不碰真实 ComfyUI

    app = web.Application()
    registered = psct_v2_routes.register_routes(app)
    duplicate = psct_v2_routes.register_routes(app)  # 重复注册不能抛异常

    client = TestClient(TestServer(app))
    await client.start_server()
    try:
        print(f"临时工作区: {workspace}")
        check(registered == len(psct_v2_routes.ROUTES), f"注册路由 {registered} 条")
        check(duplicate == 0, "重复注册被安全忽略")

        response = await client.get("/ps-comfy-tiheaven/v2/info")
        info = await response.json()
        check(response.status == 200 and info["api"] == 2, "GET /info 返回 api=2")
        check(info["defaultCategory"] == "默认", "默认分类为「默认」")
        check("zh_CN" in info["locales"], "语言包列表包含 zh_CN")

        response = await client.get("/ps-comfy-tiheaven/v2/tree")
        tree = await response.json()
        check(response.status == 200 and len(tree["categories"]) == 1, "空目录时自动出现一个分类")
        check(tree["categories"][0]["name"] == "默认", "自动分类名为「默认」")

        payload = sample_payload()
        response = await client.post(
            "/ps-comfy-tiheaven/v2/export",
            json={"category": "默认", "name": "01 测试流程 [自测]", **payload},
        )
        result = await response.json()
        check(response.status == 200 and result["ok"], "POST /export 成功")
        check(result["params"] == 1, "导出参数节点数量为 1")

        api_file = os.path.join(workspace, "default", "workflows", "Ps-Comfy-TiHeaveN-V2", "默认", ".01 测试流程 [自测].psapi")
        ui_file = os.path.join(os.path.dirname(api_file), "01 测试流程 [自测].json")
        check(os.path.isfile(api_file) and os.path.isfile(ui_file), "UI 与 API 两份文件都写入")
        document = json.load(open(api_file, encoding="utf-8"))
        check(document["kind"] == "ps-comfy-tiheaven/workflow", ".psapi 带 kind 标记")
        check(document["meta"]["source"]["uiFile"].endswith(".json"), ".psapi 记录了 UI 文件名")
        check(document["meta"].get("titles", {}).get("9") == "提示词", ".psapi 保留了节点显示名")
        response = await client.get(
            "/ps-comfy-tiheaven/v2/meta?category=默认&name=01 测试流程 [自测]"
        )
        meta_body = await response.json()
        check(response.status == 200 and meta_body.get("tip") == "自测", "GET /meta 返回工作流描述")
        check(document["prompt"]["9"]["inputs"]["text"] == "", "prompt 内容原样保留")

        # writeUi=false：只更新 .psapi，不动 .json（自动同步走这条路径）
        ui_before = os.path.getmtime(ui_file)
        payload_only_api = copy.deepcopy(payload)
        payload_only_api.pop("workflow", None)  # 不写 UI 时允许不带 workflow
        payload_only_api["meta"]["params"] = [
            {**payload["meta"]["params"][0], "items": [{**payload["meta"]["params"][0]["items"][0], "value": "自动同步测试"}]}
        ]
        response = await client.post(
            "/ps-comfy-tiheaven/v2/export",
            json={"category": "默认", "name": "01 测试流程 [自测]", "writeUi": False, **payload_only_api},
        )
        check(response.status == 200, "writeUi=false 导出成功")
        result2 = await response.json()
        check(result2.get("writeUi") is False, "返回体标明未写 UI")
        check(abs(os.path.getmtime(ui_file) - ui_before) < 1, "writeUi=false 不改动 .json")

        # 统一日志：前端上报 → 落盘 → 可回读
        response = await client.post(
            "/ps-comfy-tiheaven/v2/log",
            json={"lines": [
                {"level": "info", "msg": "面板自测1"},
                {"level": "error", "msg": "面板自测2", "data": {"client": "test"}},
            ]},
        )
        check(response.status == 200, "POST /log 成功")
        log_dir = os.path.join(workspace, "default", "ps-comfy-tiheaven-v2", "logs")
        log_files = [name for name in os.listdir(log_dir)] if os.path.isdir(log_dir) else []
        check(
            any(name.startswith(("PSCT-", "psct-")) and name.endswith(".log") for name in log_files),
            "日志文件按天命名并落在 user 目录下",
        )
        log_files.sort(key=lambda name: os.path.getmtime(os.path.join(log_dir, name)))
        log_file = os.path.join(log_dir, log_files[-1]) if log_files else ""
        response = await client.get("/ps-comfy-tiheaven/v2/log?limit=10")
        tail_text = await response.text()
        check("面板自测2" in tail_text, "GET /log 能读到最后一条")

        # PS 插件端上报：source=ps，与面板/节点同一文件同一格式
        response = await client.post(
            "/ps-comfy-tiheaven/v2/log",
            json={"source": "ps", "lines": [{"level": "info", "msg": "PS插件自测", "data": {"client": "ps-test"}}]},
        )
        check(response.status == 200, "source=ps 上报成功")
        with open(log_file, "r", encoding="utf-8") as handle:
            log_lines = [json.loads(line) for line in handle if line.strip()]
        ps_lines = [row for row in log_lines if row.get("source") == "ps"]
        check(bool(ps_lines) and ps_lines[-1]["msg"] == "PS插件自测", "ps 日志写入同一文件且带 source=ps")
        check(all(row.get("t") for row in ps_lines), "ps 日志同样带时间戳字段")

        response = await client.get("/ps-comfy-tiheaven/v2/logs")
        logs_body = await response.json()
        check(response.status == 200, "GET /logs 成功")
        check(logs_body.get("totalSize", 0) > 0, "日志列表返回总占用空间")
        log_names = [row.get("name") for row in logs_body.get("files", [])]
        check(os.path.basename(log_file) in log_names, "日志列表包含当前文件")
        response = await client.get(
            f"/ps-comfy-tiheaven/v2/logs/file?name={os.path.basename(log_file)}"
        )
        log_body = await response.json()
        check(response.status == 200, "GET /logs/file 成功")
        check(any("面板自测2" in row.get("msg", "") for row in log_body.get("entries", [])), "日志读取包含格式化记录")
        response = await client.post(
            "/ps-comfy-tiheaven/v2/logs/delete",
            json={"name": os.path.basename(log_file)},
        )
        check(response.status == 200, "删除单个日志成功")
        response = await client.post(
            "/ps-comfy-tiheaven/v2/logs/clear",
            json={"confirm": False},
        )
        check(response.status == 400, "清空日志需要确认")
        response = await client.post(
            "/ps-comfy-tiheaven/v2/logs/clear",
            json={"confirm": True},
        )
        check(response.status == 200, "清空全部日志成功")

        # 导出不再生成 .bak 备份
        entries = [entry.name for entry in os.scandir(os.path.dirname(ui_file)) if entry.is_file()]
        backups = [name for name in entries if ".bak-" in name]
        check(not backups, "导出/保存不再生成 .bak 备份文件")

        response = await client.get("/ps-comfy-tiheaven/v2/tree?ui=true")
        tree = await response.json()
        item = tree["categories"][0]["workflows"][0]
        check(item["hasApi"] and item["hasUi"], "tree 返回 hasApi/hasUi")
        check(item["displayName"] == "01 测试流程 [自测]", "tree 显示名保持文件原名")
        check(item["tip"] == "自测", "tree 返回 .psapi 描述")
        check(item["order"] == 0, "tree 不再解析数字排序号")
        check(item["stale"] is False, "刚导出时 stale=false")

        response = await client.post("/ps-comfy-tiheaven/v2/export", json={"category": "默认", "name": "坏数据", **payload, "meta": {**payload["meta"], "params": [{"nodeId": "9", "items": [{"key": "nope"}]}]}})
        check(response.status == 400, "引用不存在的输入会被拒绝")

        # 不存在的节点：错误里应带上节点名称
        bad_node_payload = copy.deepcopy(payload)
        bad_node_payload["meta"] = {
            **payload["meta"],
            "params": [{"nodeId": "161", "items": []}],
            "nodeNames": {
                "161": {
                    "title": "#03 ACE人像:portrait 物品:subject",
                    "type": "NunchakuFluxLoraLoader",
                }
            },
        }
        response = await client.post(
            "/ps-comfy-tiheaven/v2/export",
            json={"category": "默认", "name": "节点名报错", **bad_node_payload},
        )
        body = await response.json()
        check(response.status == 400, "不存在的节点会被拒绝")
        message = body.get("message") or ""
        check("NunchakuFluxLoraLoader" in message, "错误信息里带上了节点类型")
        check("#03 ACE人像" in message, "错误信息里带上了节点标题")

        # ignored：被禁用/绕过的暴露节点，允许 nodeId 不在 prompt 里
        ignored_payload = copy.deepcopy(payload)
        ignored_payload["meta"] = {
            **payload["meta"],
            "params": [
                {
                    "nodeId": "999",
                    "order": 1,
                    "title": "#09 已忽略",
                    "displayTitle": "#09 已忽略",
                    "ignored": True,
                    "ignoreReason": "not_in_prompt",
                    "items": [
                        {"key": "image", "label": "图像", "type": "COMBO", "value": "x.png"}
                    ],
                }
            ],
        }
        response = await client.post(
            "/ps-comfy-tiheaven/v2/export",
            json={"category": "默认", "name": "忽略节点", **ignored_payload},
        )
        check(response.status == 200, "ignored 节点允许不在 prompt 中")
        ignored_file = os.path.join(
            workspace, "default", "workflows", "Ps-Comfy-TiHeaveN-V2", "默认", ".忽略节点.psapi"
        )
        if os.path.isfile(ignored_file):
            document = json.load(open(ignored_file, encoding="utf-8"))
            check(document["meta"]["params"] == [], "ignored 节点不再导出到 meta.params")
            check(
                all(row.get("nodeId") != "161" for row in document["meta"]["params"]),
                "ignored 节点不进入 API 参数列表",
            )
        else:
            check(False, "ignored 导出文件存在")
        await client.delete("/ps-comfy-tiheaven/v2/file?category=默认&name=忽略节点")

        response = await client.post("/ps-comfy-tiheaven/v2/mkdir", json={"category": "干净的示例"})
        check(response.status == 200, "新建分类")
        response = await client.post("/ps-comfy-tiheaven/v2/mkdir", json={"category": "干净的示例"})
        check(response.status == 409, "重复建分类返回 409")
        response = await client.post("/ps-comfy-tiheaven/v2/mkdir", json={"category": "示例2", "renameFrom": "干净的示例"})
        check(response.status == 200, "重命名分类")

        response = await client.post(
            "/ps-comfy-tiheaven/v2/move",
            json={"from": {"category": "默认", "name": "01 测试流程 [自测]"}, "to": {"category": "示例2", "name": "02 移动后"}},
        )
        moved = await response.json()
        check(response.status == 200 and len(moved["moved"]) == 2, "移动工作流（UI+API 两份）")

        # 只移动 .psapi（重命名跟随用）：.json 保持不动
        ui_kept = os.path.join(workspace, "default", "workflows", "Ps-Comfy-TiHeaveN-V2", "示例2", "02 移动后.json")
        api_moved = os.path.join(workspace, "default", "workflows", "Ps-Comfy-TiHeaveN-V2", "示例2", ".03 只移动API.psapi")
        response = await client.post(
            "/ps-comfy-tiheaven/v2/move",
            json={
                "from": {"category": "示例2", "name": "02 移动后"},
                "to": {"category": "示例2", "name": "03 只移动API"},
                "files": ["api"],
            },
        )
        api_only = await response.json()
        check(response.status == 200 and len(api_only["moved"]) == 1, "files=[api] 只移动 .psapi")
        check(os.path.isfile(ui_kept) and os.path.isfile(api_moved), "只移动 API 时 .json 原位保留")
        document2 = json.load(open(api_moved, encoding="utf-8"))
        check(document2["meta"]["source"]["uiFile"] == "02 移动后.json", "移动后 psapi 的 uiFile 指回原 .json")
        # 移回去，后续步骤仍按原名字走
        response = await client.post(
            "/ps-comfy-tiheaven/v2/move",
            json={
                "from": {"category": "示例2", "name": "03 只移动API"},
                "to": {"category": "示例2", "name": "02 移动后"},
                "files": ["api"],
            },
        )
        check(response.status == 200, "把 .psapi 移回原名字")

        response = await client.post("/ps-comfy-tiheaven/v2/rmdir", json={"category": "默认", "recursive": True, "confirm": True})
        check(response.status == 403, "默认分类禁止删除")
        response = await client.post("/ps-comfy-tiheaven/v2/rmdir", json={"category": "示例2", "recursive": False, "confirm": True})
        check(response.status == 409, "非空分类未递归时返回 409")

        response = await client.delete("/ps-comfy-tiheaven/v2/file?category=示例2&name=02 移动后")
        deleted = await response.json()
        check(response.status == 200 and len(deleted["removed"]) == 2, "删除工作流")

        response = await client.post("/ps-comfy-tiheaven/v2/rmdir", json={"category": "示例2", "recursive": True, "confirm": True})
        check(response.status == 200, "删除空分类")

        # 复制工作流
        await client.post(
            "/ps-comfy-tiheaven/v2/export",
            json={"category": "默认", "name": "复制源", **sample_payload()},
        )
        response = await client.post(
            "/ps-comfy-tiheaven/v2/copy",
            json={"category": "默认", "name": "复制源", "newName": "复制目标"},
        )
        check(response.status == 200, "复制工作流成功")
        copied_api = os.path.join(workspace, "default", "workflows", "Ps-Comfy-TiHeaveN-V2", "默认", ".复制目标.psapi")
        check(os.path.isfile(copied_api), "复制生成了 .psapi")
        if os.path.isfile(copied_api):
            copied_doc = json.load(open(copied_api, encoding="utf-8"))
            check(copied_doc["meta"]["workflow"]["displayName"] == "复制目标", "复制后更新 displayName")
        response = await client.post(
            "/ps-comfy-tiheaven/v2/copy",
            json={"category": "默认", "name": "复制源", "newName": "复制目标"},
        )
        check(response.status == 409, "复制到同名工作流被拒绝")
        await client.delete("/ps-comfy-tiheaven/v2/file?category=默认&name=复制源")
        await client.delete("/ps-comfy-tiheaven/v2/file?category=默认&name=复制目标")

        # 孤立 .psapi（没有同名 .json）不应出现在工作流列表
        orphan_dir = os.path.join(workspace, "default", "workflows", "Ps-Comfy-TiHeaveN-V2", "默认")
        os.makedirs(orphan_dir, exist_ok=True)
        orphan_path = os.path.join(orphan_dir, ".孤立API.psapi")
        with open(orphan_path, "w", encoding="utf-8") as handle:
            handle.write("{}")
        tree = await (await client.get("/ps-comfy-tiheaven/v2/tree?ui=true")).json()
        default = next((item for item in tree["categories"] if item["name"] == "默认"), None)
        orphan_names = [row["name"] for row in (default or {}).get("workflows", [])]
        check("孤立API" not in orphan_names, "孤立 .psapi 不显示为工作流")
        os.remove(orphan_path)

        # 排序偏好：分组 / 工作流
        await client.post("/ps-comfy-tiheaven/v2/mkdir", json={"category": "排序A"})
        await client.post("/ps-comfy-tiheaven/v2/mkdir", json={"category": "排序B"})
        prefs_file = os.path.join(workspace, "default", "ps-comfy-tiheaven-v2", "prefs.json")
        with open(prefs_file, encoding="utf-8") as handle:
            created_prefs = json.load(handle)
        check(
            created_prefs.get("categories", [])[-2:] == ["排序A", "排序B"],
            "新建分组追加到 prefs 末尾",
        )
        response = await client.post(
            "/ps-comfy-tiheaven/v2/order",
            json={"kind": "category", "name": "排序B", "direction": "up"},
        )
        check(response.status == 200, "分组上移成功")
        tree = await (await client.get("/ps-comfy-tiheaven/v2/tree?ui=true")).json()
        names = [item["name"] for item in tree["categories"]]
        check(names[0] == "默认", "默认分组永远第一位")
        check(names.index("排序B") < names.index("排序A"), "分组顺序已按偏好调整")

        response = await client.post(
            "/ps-comfy-tiheaven/v2/order",
            json={"kind": "category", "name": "默认", "direction": "down"},
        )
        check(response.status == 409, "默认分组不参与排序")

        for name in ("A1", "B2"):
            await client.post(
                "/ps-comfy-tiheaven/v2/export",
                json={"category": "排序A", "name": name, **sample_payload()},
            )
        with open(prefs_file, encoding="utf-8") as handle:
            created_prefs = json.load(handle)
        check(
            created_prefs.get("workflows", {}).get("排序A") == ["A1", "B2"],
            "新导出工作流追加到 prefs 末尾",
        )
        response = await client.post(
            "/ps-comfy-tiheaven/v2/order",
            json={"kind": "workflow", "category": "排序A", "name": "A1", "direction": "down"},
        )
        check(response.status == 200, "工作流下移成功")
        tree = await (await client.get("/ps-comfy-tiheaven/v2/tree?ui=true")).json()
        category = next((item for item in tree["categories"] if item["name"] == "排序A"), None)
        workflow_names = [row["name"] for row in (category or {}).get("workflows", [])]
        check(workflow_names == ["B2", "A1"], "工作流顺序已按偏好调整")
        check(os.path.isfile(prefs_file), "排序偏好写入 prefs.json")
        with open(prefs_file, encoding="utf-8") as handle:
            prefs = json.load(handle)
        check(prefs.get("workflows", {}).get("排序A") == ["B2", "A1"], "prefs.json 记录了工作流顺序")

        # 一次性重排（拖拽接口）
        response = await client.post(
            "/ps-comfy-tiheaven/v2/order",
            json={"kind": "reorder_workflows", "category": "排序A", "order": ["A1", "B2"]},
        )
        check(response.status == 200, "一次性重排工作流成功")
        tree = await (await client.get("/ps-comfy-tiheaven/v2/tree?ui=true")).json()
        category = next((item for item in tree["categories"] if item["name"] == "排序A"), None)
        check(
            [row["name"] for row in (category or {}).get("workflows", [])] == ["A1", "B2"],
            "重排后的工作流顺序正确",
        )
        response = await client.post(
            "/ps-comfy-tiheaven/v2/order",
            json={"kind": "reorder_workflows", "category": "排序A", "order": ["B2"]},
        )
        check(response.status == 409, "重排工作流缺少条目时拒绝")

        response = await client.post(
            "/ps-comfy-tiheaven/v2/order",
            json={"kind": "reorder_categories", "order": ["默认", "排序A", "排序B"]},
        )
        check(response.status == 200, "一次性重排分组成功")
        tree = await (await client.get("/ps-comfy-tiheaven/v2/tree?ui=true")).json()
        names = [item["name"] for item in tree["categories"]]
        check(names.index("排序A") < names.index("排序B"), "重排后的分组顺序正确")

        # API 版本内的参数节点顺序（面板拖拽持久化）
        two_params = copy.deepcopy(sample_payload())
        two_params["prompt"]["77"] = {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": "", "clip": ["4", 0]},
        }
        two_params["workflow"]["nodes"].append(
            {"id": 77, "type": "CLIPTextEncode", "title": "#02 第二段 [text]", "inputs": [], "outputs": []}
        )
        two_params["meta"]["params"].append(
            {
                "nodeId": "77",
                "order": 2,
                "title": "#02 第二段 [text]",
                "displayTitle": "第二段",
                "items": [
                    {"key": "text", "label": "文本", "type": "STRING", "value": ""},
                ],
            }
        )
        response = await client.post(
            "/ps-comfy-tiheaven/v2/export",
            json={"category": "排序A", "name": "参数排序", **two_params},
        )
        check(response.status == 200, "导出双参数节点工作流")
        response = await client.get(
            "/ps-comfy-tiheaven/v2/meta?category=排序A&name=参数排序"
        )
        meta_body = await response.json()
        check(meta_body.get("nodeIds") == ["9", "77"], "读取 API 版本参数顺序")
        response = await client.post(
            "/ps-comfy-tiheaven/v2/meta/param-order",
            json={"category": "排序A", "name": "参数排序", "order": ["77", "9"]},
        )
        check(response.status == 200, "写入 API 版本参数顺序")
        response = await client.get(
            "/ps-comfy-tiheaven/v2/meta?category=排序A&name=参数排序"
        )
        meta_body = await response.json()
        check(meta_body.get("nodeIds") == ["77", "9"], "参数顺序已持久化到 psapi")
        api_path = psct_v2_paths.safe_path("排序A", psct_v2_paths.api_filename("参数排序"))
        with open(api_path, encoding="utf-8") as handle:
            saved_doc = json.load(handle)
        saved_params = saved_doc["meta"]["params"]
        check(
            [row.get("order") for row in saved_params] == [0, 1],
            "参数行 order 字段同步重排",
        )
        await client.delete(
            "/ps-comfy-tiheaven/v2/file?category=排序A&name=参数排序"
        )

        # 重命名分组时迁移 prefs
        response = await client.post(
            "/ps-comfy-tiheaven/v2/mkdir",
            json={"category": "排序C", "renameFrom": "排序B"},
        )
        check(response.status == 200, "重命名分组成功（prefs 迁移用例）")
        with open(prefs_file, encoding="utf-8") as handle:
            prefs = json.load(handle)
        check("排序B" not in prefs.get("categories", []), "重命名后旧分组名从 prefs 移除")
        check("排序C" in prefs.get("categories", []), "重命名后新分组名写入 prefs")

        for name in ("A1", "B2"):
            await client.delete(f"/ps-comfy-tiheaven/v2/file?category=排序A&name={name}")
        await client.post(
            "/ps-comfy-tiheaven/v2/rmdir",
            json={"category": "排序A", "recursive": True, "confirm": True},
        )
        await client.post(
            "/ps-comfy-tiheaven/v2/rmdir",
            json={"category": "排序C", "recursive": True, "confirm": True},
        )
        with open(prefs_file, encoding="utf-8") as handle:
            prefs = json.load(handle)
        check("排序A" not in prefs.get("categories", []), "删除分组后 prefs 清理分组记录")
        check("排序C" not in prefs.get("categories", []), "删除分组后 prefs 清理重命名记录")

        for client_id, version in (("selftest-a", "1.9.0"), ("selftest-b", "2.0.0")):
            response = await client.post(
                "/ps-comfy-tiheaven/v2/plugin",
                json={
                    "clientId": client_id,
                    "hostname": client_id.upper(),
                    "user": "tester",
                    "version": version,
                    "lastRun": "2026-11-16T22:00:00Z",
                },
            )
            check(response.status == 200, f"PS 插件状态上报成功（{client_id}）")
        response = await client.get("/ps-comfy-tiheaven/v2/plugin")
        plugin_body = await response.json()
        clients = plugin_body.get("clients") or []
        ids = {row.get("clientId") for row in clients}
        check({"selftest-a", "selftest-b"}.issubset(ids), "多客户端分别记录")
        check(plugin_body.get("onlineCount") >= 2, "在线客户端数量正确")
        check(plugin_body.get("latestVersion") == "2.0.0", "返回最新插件版本")
        check(plugin_body.get("versions", {}).get("1.9.0") == 1, "版本分布统计正确")
        check(any(row.get("ip") for row in clients), "记录客户端 IP 地址")
        check(bool(plugin_body.get("downloadUrl")), "返回 PS 插件下载地址")

        response = await client.get("/ps-comfy-tiheaven/v2/locales/zh_CN")
        check(response.status == 200 and "panel" in await response.text(), "语言包可读取")
        response = await client.get("/ps-comfy-tiheaven/v2/locales/../etc/passwd")
        check(response.status in (400, 404), "语言包路径穿越被拒绝")

        # 缩略图：造一张临时 PNG 并伪造 input 目录
        from PIL import Image

        input_dir = os.path.join(workspace, "input")
        os.makedirs(os.path.join(input_dir, "Ps-Comfy-TiHeaveN"), exist_ok=True)
        image_path = os.path.join(input_dir, "Ps-Comfy-TiHeaveN", "a.png")
        Image.new("RGBA", (64, 32), (255, 0, 0, 128)).save(image_path)
        psct_v2_routes._input_directory = lambda: input_dir
        response = await client.get("/ps-comfy-tiheaven/v2/thumb/Ps-Comfy-TiHeaveN/a.png")
        check(response.status == 200 and response.content_type == "image/jpeg", "缩略图返回 JPEG")
        response = await client.get("/ps-comfy-tiheaven/v2/thumb/../../secret.png")
        check(response.status in (400, 403, 404), "缩略图路径穿越被拒绝")

        # 兼容新前端的资产标记：clipspace/x.png [input]
        clip_dir = os.path.join(input_dir, "clipspace")
        os.makedirs(clip_dir, exist_ok=True)
        Image.new("RGBA", (32, 32), (0, 0, 255, 255)).save(os.path.join(clip_dir, "painted.png"))
        response = await client.get("/ps-comfy-tiheaven/v2/thumb/clipspace/painted.png%20%5Binput%5D")
        check(response.status == 200, "缩略图兼容 [input] 资产标记")
    finally:
        await client.close()

    print()
    if FAILURES:
        print(f"失败 {len(FAILURES)} 项：")
        for item in FAILURES:
            print(f"  - {item}")
        return 1
    print("全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
