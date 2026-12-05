"""Ps-Comfy-TiHeaveN-V2 · CustomNodes

提供三部分能力：
1. `TiHeaveN颜色修复`、`TiHeaveN重绘尺寸`、`TiHeaveN文生图示例卡` 和 `TiHeaveN图生图示例卡` 四个节点；
2. 为 PS 插件挂 `/ps-comfy-tiheaven/v2/*` 路由（工作流目录 / 导出 / 缩略图 / 语言包）；
3. 提供一个 ComfyUI 前端侧边栏面板，把当前画布导出成 `.psapi` 工作流。
"""

import json
import logging
import os
import platform
import shutil
import sys

_DIR = os.path.dirname(os.path.abspath(__file__))
if _DIR not in sys.path:
    sys.path.append(_DIR)

from psct_v2_paths import ROOT_NAME  # noqa: E402
from psct_v2_routes import node_version, register_routes  # noqa: E402

from psct_nodes.tiheaven_color_repair import TiHeaveNColorRepair  # noqa: E402
from psct_nodes.tiheaven_repaint_size import TiHeaveNRepaintSize  # noqa: E402
from psct_nodes.tiheaven_text_sample_card import TiHeaveNTextSampleCard  # noqa: E402
from psct_nodes.tiheaven_image_sample_card import TiHeaveNImageSampleCard  # noqa: E402

NODE_CLASS_MAPPINGS = {
    "TiHeaveNColorRepair": TiHeaveNColorRepair,
    "TiHeaveNRepaintSize": TiHeaveNRepaintSize,
    "TiHeaveNTextSampleCard": TiHeaveNTextSampleCard,
    "TiHeaveNImageSampleCard": TiHeaveNImageSampleCard,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "TiHeaveNColorRepair": "TiHeaveN颜色修复",
    "TiHeaveNRepaintSize": "TiHeaveN重绘尺寸",
    "TiHeaveNTextSampleCard": "TiHeaveN文生图示例卡",
    "TiHeaveNImageSampleCard": "TiHeaveN图生图示例卡",
}

# ComfyUI 会把 web/ 下的 *.js 注入前端（侧边栏面板）
WEB_DIRECTORY = "./web"

__version__ = node_version()
__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY", "__version__"]

logger = logging.getLogger("psct")


INPUT_DIR_NAME = "Ps-Comfy-TiHeaveN-V2"
TEMP_DIR_NAME = "temp"
REFERENCE_DIR_NAME = "reference"
FAVORITE_DIR_NAME = "favorite"
INPUT_NOTICE_NAME = "PSCT-README.txt"


def _input_target_dir():
    import folder_paths

    return os.path.join(folder_paths.get_input_directory(), INPUT_DIR_NAME)


def _clear_input_temp():
    """启动时清空临时主图和参考图，保留 favorite。"""
    try:
        target_dir = _input_target_dir()
        os.makedirs(target_dir, exist_ok=True)
        for name in (TEMP_DIR_NAME, REFERENCE_DIR_NAME):
            path = os.path.join(target_dir, name)
            if os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)
        # 兼容旧版：清掉根目录下平铺的图片，目录和说明文件保留。
        image_suffixes = (".png", ".jpg", ".jpeg", ".webp", ".bmp")
        for entry in os.scandir(target_dir):
            if entry.is_file() and entry.name.lower().endswith(image_suffixes):
                try:
                    os.remove(entry.path)
                except OSError:
                    pass
        logger.info("[PSCT] 已清空 temp/reference：%s", target_dir)
    except Exception as error:
        logger.warning("[PSCT] 清空 input 临时目录失败：%s", error)


def _write_input_notice(folder, locale_key):
    """在指定目录写入三语说明；每次启动重写。"""
    lines = ["PSCT / Ps-Comfy-TiHeaveN V2", ""]
    locale_labels = (("zh_CN", "简体中文"), ("zh_TW", "繁體中文"), ("en_US", "English"))
    for code, label in locale_labels:
        locale_path = os.path.join(_DIR, "locales", f"{code}.json")
        try:
            with open(locale_path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            notice = str(data.get("panel", {}).get(locale_key, "")).strip()
        except Exception:
            notice = ""
        if notice:
            lines.extend([f"[{label}]", notice, ""])
    notice_path = os.path.join(folder, INPUT_NOTICE_NAME)
    with open(notice_path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines).rstrip() + "\n")


def _ensure_input_directory():
    """确保 temp/reference/favorite 存在，并写入三语目录说明。"""
    try:
        target_dir = _input_target_dir()
        folders = {
            "": "inputDirectoryNotice",
            TEMP_DIR_NAME: "inputTempNotice",
            REFERENCE_DIR_NAME: "inputReferenceNotice",
            FAVORITE_DIR_NAME: "inputFavoriteNotice",
        }
        for name, locale_key in folders.items():
            folder = os.path.join(target_dir, name) if name else target_dir
            os.makedirs(folder, exist_ok=True)
            _write_input_notice(folder, locale_key)
        logger.info("[PSCT] 上传目录已就绪：%s", target_dir)
    except Exception as error:
        logger.warning("[PSCT] 初始化上传目录失败：%s", error)



def _file_log(level, message, **data):
    """写统一日志文件；失败不影响启动。"""
    try:
        import psct_v2_logs as logs

        logs.write("node", level, message, data or None)
    except Exception:
        pass


def _migrate_hidden_psapi():
    """把旧的 <名字>.psapi 重命名为 .<名字>.psapi。

    ComfyUI 前端用 glob('**/*') 列 workflows，Python 的 glob 不匹配点文件，
    点前缀后前端就不再显示这些 API 工作流（.json 仍正常显示）。
    """
    try:
        from psct_v2_paths import API_PREFIX, API_SUFFIX, list_categories, safe_path

        renamed = 0
        for category in list_categories():
            directory = safe_path(category)
            for entry in os.scandir(directory):
                if not entry.is_file():
                    continue
                name = entry.name
                if not name.endswith(API_SUFFIX) or name.startswith(API_PREFIX):
                    continue
                target = os.path.join(directory, API_PREFIX + name)
                if os.path.exists(target):
                    logger.warning("[PSCT] 迁移跳过（目标已存在）：%s", target)
                    continue
                os.rename(entry.path, target)
                renamed += 1
        if renamed:
            logger.info("[PSCT] 已把 %s 个 .psapi 迁移为点前缀隐藏文件", renamed)
            _file_log("info", "迁移 .psapi 为点前缀", count=renamed)
    except Exception as error:
        logger.warning("[PSCT] 迁移 .psapi 失败：%s", error)


def _official_websocket_file_exists():
    """检查 ComfyUI 官方自带的 websocket_image_save.py。"""
    try:
        import folder_paths

        roots = folder_paths.get_folder_paths("custom_nodes")
    except Exception:
        roots = [os.path.dirname(_DIR)]
    for root in roots:
        if os.path.isfile(os.path.join(root, "websocket_image_save.py")):
            return True
    return False


def _register_websocket_node():
    """官方自带时优先使用官方节点；只有缺失时才注册随包版本。"""
    try:
        if _official_websocket_file_exists():
            logger.info("[PSCT] 使用 ComfyUI 官方 SaveImageWebsocket，跳过随包注册")
            return
        import nodes as comfy_nodes

        if "SaveImageWebsocket" in getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {}):
            return
        from psct_v2_websocket import SaveImageWebsocket

        NODE_CLASS_MAPPINGS["SaveImageWebsocket"] = SaveImageWebsocket
        logger.info("[PSCT] 已注册 SaveImageWebsocket 节点（随包提供）")
    except Exception as error:
        logger.warning("[PSCT] 注册 SaveImageWebsocket 失败：%s", error)


def _install():
    try:
        from server import PromptServer
    except Exception as error:
        logger.error("[PSCT] 无法导入 PromptServer，路由未注册：%s", error)
        return
    server = getattr(PromptServer, "instance", None)
    if server is None:
        logger.error("[PSCT] PromptServer 实例不存在，路由未注册")
        return
    count = register_routes(server.app)
    logger.info("[PSCT] 已注册 %s 条 /ps-comfy-tiheaven/v2 路由（节点版本 %s）", count, __version__)


_install()
_register_websocket_node()
# 先清理本次上传目录，再放入目录说明文件
_clear_input_temp()
_migrate_hidden_psapi()
_ensure_input_directory()

try:
    try:
        import comfyui_version

        comfyui_version = str(getattr(comfyui_version, "__version__", "") or "")
    except Exception:
        comfyui_version = ""
    _file_log(
        "info",
        "节点启动",
        version=__version__,
        python=sys.version.split()[0],
        comfyui=comfyui_version,
        platform=platform.platform(),
        arch=platform.machine(),
        log=os.path.join("user", "default", "ps-comfy-tiheaven-v2", "logs"),
    )
except Exception:
    pass
