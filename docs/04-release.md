# PSCT 发布手册（V2 模式）

本文件是 `Ps-Comfy-TiHeaveN-V2` 的正式发版操作手册。
以后用户说“发布 / 发版 vX.Y.Z”时，由 AI 代理按本文件执行。

---

## 1. 三个版本号

| 版本 | 位置 | 作用 |
|---|---|---|
| `api` | 节点 `psct_v2_routes.py` 的 `/info`，当前 `2` | 节点 HTTP 接口版本；PS 插件要求完全相等 |
| `minPlugin` | 节点 `psct_v2_routes.py` 的 `PLUGIN_MIN_VERSION`，当前 `2.0.0` | 节点要求的最低 PS 插件版本 |
| `node` / 插件 `version` | 节点 `pyproject.toml`、插件 `plugin/manifest.json` | 产品语义版本，用于展示与发布 |

当前基线：

- 节点：`pyproject.toml` → `version = "2.0.0"`
- 节点：`PLUGIN_MIN_VERSION = "2.0.0"`
- 节点：`/info` → `api=2`
- 插件：`plugin/manifest.json` → `"version": "2.0.0"`
- 插件：`checkNodeInfo()` 里判断 `info.api !== 2`

---

## 2. 改动类型决定版本怎么动

### A. 只改节点内部，插件不用动

例如修 bug、优化性能、改日志。

- 节点版本：`2.0.0 → 2.0.1`
- `api` 不变
- `minPlugin` 不变
- 只发节点

### B. 节点新增可选接口/字段，旧插件仍可用

- 节点版本：`2.0.0 → 2.1.0`
- `api` 不变
- `minPlugin` 不变
- 插件可选升级，用 `/info` 的 `capabilities` 判断新能力

### C. 节点要求新版插件

例如旧插件无法理解新字段/新流程。

- 节点版本：`2.0.0 → 2.1.0`
- `minPlugin`：`2.0.0 → 2.1.0`
- 插件 `manifest.json`：`2.1.0`
- 节点 + 插件都发

### D. 接口破坏性变更

例如改 `/export` 请求格式、删路由、改 `.psapi` schema。

- 节点 `api`：`2 → 3`
- 节点版本：`3.0.0`
- `minPlugin`：`3.0.0`
- 插件 `manifest.json`：`3.0.0`
- 插件 `checkNodeInfo()` 改为判断 `info.api !== 3`
- 节点 + 插件同时发，并写迁移说明

### E. 插件依赖新节点字段，但接口没变

当前 V2 模式无法表达“插件要求节点 ≥ 2.1.0”，只能：

1. 把该变更视为 API 变更，`api + 1`；或
2. 以后给 `/info` 增加 `minNode`，插件比较 `info.node`。

在加 `minNode` 之前，遇到这种情况按 D 处理，不要假装兼容。

---

## 3. 发版前检查

1. 确认本次改动属于 A–E 哪一类；
2. 确认 `api` / `minPlugin` / 产品版本三处一致；
3. 确认没有改工作流文件、没有删除模型文件；
4. 跑测试：

```powershell
cd F:\Ps-Comfy-TiHeaveN-V2\Ps-Comfy-TiHeaveN-V2-CustomNodes
C:\AIGC\python-env\Scripts\python.exe tests\selftest_routes.py
node tests\panel_smoke.mjs

cd F:\Ps-Comfy-TiHeaveN-V2\Ps-Comfy-TiHeaveN-V2-UXP-Plugin
npm run build
```

---

## 4. 正式发版步骤

### 4.1 改版本号

节点：

```toml
# pyproject.toml
version = "2.1.0"
```

```python
# psct_v2_routes.py（按类型决定是否改）
PLUGIN_MIN_VERSION = "2.1.0"
```

插件：

```json
// plugin/manifest.json
"version": "2.1.0"
```

### 4.2 构建插件

```powershell
cd F:\Ps-Comfy-TiHeaveN-V2\Ps-Comfy-TiHeaveN-V2-UXP-Plugin
npm run build
```

产物在 `dist/`（同时同步到 `plugin/`）。

### 4.3 打包插件 zip

把 `dist/` **里面的内容**打成 zip，不要多套一层目录：

```text
Ps-Comfy-TiHeaveN-V2-UXP-Plugin-2.1.0.zip
├─ manifest.json
├─ index.html
├─ main.js
├─ style.css
└─ icons/
```

### 4.4 提交并打标签

```powershell
# 节点
cd F:\Ps-Comfy-TiHeaveN-V2\Ps-Comfy-TiHeaveN-V2-CustomNodes
git add -A
git commit -m "release: v2.1.0"
git tag v2.1.0
git push origin main --tags

# 插件
cd F:\Ps-Comfy-TiHeaveN-V2\Ps-Comfy-TiHeaveN-V2-UXP-Plugin
git add -A
git commit -m "release: v2.1.0"
git tag v2.1.0
git push origin main --tags
```

### 4.5 发布 Release

在节点仓库发布页：

```text
https://gitee.com/tiheaven/ps-comfy-tiheaven-v2-custom-nodes/releases
```

- 标题：`v2.1.0`
- 附件：`Ps-Comfy-TiHeaveN-V2-UXP-Plugin-2.1.0.zip`
- 说明至少写：
  - 节点最低版本
  - 插件最低版本
  - 是否必须同时升级

下载地址常量在节点：

```python
# psct_v2_plugin.py
DOWNLOAD_URL = "https://gitee.com/tiheaven/ps-comfy-tiheaven-v2-custom-nodes/releases"
```

仓库地址变化时才需要改。

### 4.6 用户升级

- 节点：更新 `custom_nodes/Ps-Comfy-TiHeaveN-V2-CustomNodes` 后**重启 ComfyUI**；
- 插件：重新安装/加载新的 zip 或 `.ccx`；
- 面板“Photoshop插件”里能看到新版本上报。

---

## 5. 发版后验证

1. `GET /ps-comfy-tiheaven/v2/info` 的 `api`、`node`、`minPlugin` 与发布说明一致；
2. 新插件 + 新节点：正常连接；
3. **旧插件 + 新节点**：应提示“插件版本过低”（当 `minPlugin` 提升时）；
4. **新插件 + 旧节点**：应提示“节点版本过低”（当 `api` 提升或缺少 `/v2/info` 时）；
5. PSCT 面板 → “Photoshop插件”：能看到版本、客户端列表。

---

## 6. 兼容表（每次发版更新）

| 节点版本 | 要求插件版本 | API |
|---|---|---|
| 2.0.x | ≥ 2.0.0 | 2 |
| 2.1.x | ≥ 2.1.0 | 2 |
| 3.0.x | ≥ 3.0.0 | 3 |

---

## 7. AI 代理执行约定

- 用户明确说“发布 / 发版 vX.Y.Z”后，由 AI 代理按本文件执行；
- 没给版本号时先问用户，不擅自定版本；
- 按第 2 节判断改动类型，改对应的 `pyproject.toml` / `PLUGIN_MIN_VERSION` / `manifest.json` / `info.api`；
- 必须跑第 3 节测试，失败就不发版；
- 完成后提交、打 tag、推送；Release 附件上传如果缺少凭据，准备好 zip 并明确告知用户需要手动上传；
- 不修改工作流文件，不删除模型文件，不触碰 `C:\AIGC\备份`；
- 发版说明里必须写清楚“节点最低版本 / 插件最低版本 / 是否必须同时升级”。
