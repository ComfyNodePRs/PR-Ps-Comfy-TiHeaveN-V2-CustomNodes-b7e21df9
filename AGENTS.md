# 项目约定（PSCT V2 节点端）

## 正式发版

- 正式发版由 AI 代理按 [`docs/04-release.md`](docs/04-release.md) 执行；
- 只有用户明确说“发布 / 发版 vX.Y.Z”时才执行，不擅自定版本、不擅自打 tag；
- 版本三处必须一致：`pyproject.toml`、`psct_v2_routes.py` 的 `PLUGIN_MIN_VERSION`、插件 `plugin/manifest.json`；
- 发版前必须跑：
  ```powershell
  C:\AIGC\python-env\Scripts\python.exe tests\selftest_routes.py
  node tests\panel_smoke.mjs
  ```
- 发布附件：节点仓库 Release 上传插件 zip；
- 不改工作流文件、不删除模型文件、不触碰 `C:\AIGC\备份`。

## 版本判断（V2 模式）

- `api`：接口协议版本，插件要求完全相等；
- `minPlugin`：节点要求的最低插件版本；
- 产品版本：用于展示和 Release；
- 插件依赖新节点但接口未变时，按 `docs/04-release.md` 第 2 节 E 处理，不要假装兼容。

## 语言包维护（2026-11-19 合并后约定）

- 语言包以节点端 `locales/` 为主来源。
- 两端任何代码修改，只要新增或修改用户可见文字，都必须同时编辑三种语言：
  `locales/zh_CN.json`、`locales/zh_TW.json`、`locales/en_US.json`。
- 改完后把这三份语言包同步复制到：
  `Ps-Comfy-TiHeaveN-V2-UXP-Plugin/src/locales/`。
- UXP 在线时仍从节点端 `/ps-comfy-tiheaven/v2/locales/<code>` 读取最新语言包；
  离线时使用 UXP 打包的三语副本兜底。
- 合并记录与未使用字段报告：`docs/05-locales.md`。
- 不要只改 UXP 端语言包，否则两端文案会再次漂移。
