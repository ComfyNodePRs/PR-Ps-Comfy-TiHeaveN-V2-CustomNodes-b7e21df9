# Ps-Comfy-TiHeaveN-V2 · CustomNodes

ComfyUI 侧组件：为 Photoshop 插件（Ps-Comfy-TiHeaveN-V2-UXP-Plugin）提供工作流发布与运行所需的 HTTP 路由，
并附带一个 ComfyUI 前端面板，用于把当前画布导出成 Photoshop 端可直接使用的 `.psapi` 工作流。

## 目录

```
__init__.py        包入口：注册 /ps-comfy-tiheaven/v2/* 路由，声明 WEB_DIRECTORY
routes.py          路由实现
paths.py           目录根、文件名清洗、原子写、备份
meta.py            .psapi 外层格式的读写与校验
thumbnail.py       缩略图（长边 512 JPEG）
locales/           语言包（zh_CN / zh_TW / en_US）
web/               前端面板扩展（ComfyUI 自动加载，纯 ESM）
docs/              契约文档（先看 docs/02-api.md）
```

## 状态

可用。节点端路由、`.psapi` 导出、前端面板与自测均已落地。

## 开发与自测

```powershell
# 1) 路由自测：不需要 ComfyUI 进程，用 aiohttp 测试客户端跑全部接口
C:\AIGC\python-env\Scripts\python.exe tests\selftest_routes.py

# 2) 面板渲染冒烟：Node + 最小 DOM 桩，验证注册与渲染路径
node tests\panel_smoke.mjs

# 3) 运行链路冒烟：需要一个正在运行的 ComfyUI（零模型依赖的最小图）
C:\AIGC\python-env\Scripts\python.exe tests\run_path_smoke.py

# 4) 打包（作者本机，两个仓库同级时）
powershell -ExecutionPolicy Bypass -File tools\package.ps1
```

## 与 V1 的关系

V2 使用独立目录 `/ps-comfy-tiheaven/v2/*` 与 `Ps-Comfy-TiHeaveN-V2/` 工作流根，
**不注册 V1 的任何路由**，因此 V1、V2 节点可以同时安装、互不影响。

## 约定

- 路由前缀固定 `/ps-comfy-tiheaven/v2`，2.x 内只增不改；破坏性变更新开 `/v3`。
- 工作流根目录：`ComfyUI/user/default/workflows/Ps-Comfy-TiHeaveN-V2/<分类>/`。
- 每个工作流两份文件：`<名字>.json`（UI，ComfyUI 可打开）＋ `<名字>.psapi`（API，仅 PS 插件读取）。
- 不注册 V1 的任何路由（V1 与 V2 可同时安装）。

## 许可证

MIT（见 LICENSE，公开发布前补）。
