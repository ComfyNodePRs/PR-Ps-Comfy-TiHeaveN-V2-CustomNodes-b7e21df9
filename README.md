# Ps-Comfy-TiHeaveN-V2 · CustomNodes

ComfyUI 侧组件：为 Photoshop 插件（Ps-Comfy-TiHeaveN-V2-UXP-Plugin）提供工作流发布与运行所需的 HTTP 路由，
并附带一个 ComfyUI 前端面板，用于把当前画布导出成 Photoshop 端可直接使用的 `.psapi` 工作流。

## 安装

将本目录放到：

```text
ComfyUI/custom_nodes/Ps-Comfy-TiHeaveN-V2-CustomNodes
```

然后重启 ComfyUI。

也可以使用 ComfyUI Manager 从本仓库安装。

## 目录

```text
__init__.py              包入口：注册 /ps-comfy-tiheaven/v2/* 路由，声明 WEB_DIRECTORY
psct_v2_routes.py        路由实现
psct_v2_paths.py         目录根、文件名清洗、原子写、备份
psct_v2_meta.py          .psapi 外层格式的读写与校验
psct_v2_thumb.py         缩略图（长边 512 JPEG）
psct_v2_logs.py          节点与面板日志
psct_v2_plugin.py        插件状态存储
psct_v2_prefs.py         节点偏好
psct_v2_presets.py       参数预设
psct_v2_prompt_history.py 最近提示词
psct_v2_websocket.py     SaveImageWebsocket 兜底节点
psct_nodes/              自定义节点
locales/                 语言包（zh_CN / zh_TW / en_US）
web/                     ComfyUI 前端面板扩展（纯 ESM）
```

## 状态

可用。节点端路由、`.psapi` 导出、前端面板均已落地。

## 约定

- 路由前缀固定 `/ps-comfy-tiheaven/v2`，2.x 内只增不改；破坏性变更新开 `/v3`。
- 工作流根目录：`ComfyUI/user/default/workflows/Ps-Comfy-TiHeaveN-V2/<分类>/`。
- 每个工作流两份文件：`<名字>.json`（UI，ComfyUI 可打开）＋ `<名字>.psapi`（API，仅 PS 插件读取）。
- 不注册 V1 的任何路由，V1 与 V2 可同时安装。

## 许可证

MIT，见 `LICENSE`。
