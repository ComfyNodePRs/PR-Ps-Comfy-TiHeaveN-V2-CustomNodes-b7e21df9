> 项目简称：**psct**（Ps-Comfy-TiHeaveN）。面板标题、日志文件名与日志前缀统一使用 `psct`。

# 02 · API 与路由契约（V2）

> 状态：**草案（随实现同步更新）**
> 适用版本：节点 2.x ＋ PS 插件 2.x
> 这份文档是**前后端唯一契约**：ComfyUI 前端面板（`web/panel.js`）和 PS 插件（UXP）都按它实现。
> 破坏性变更必须新开 `/v3`，不得在原路径上改语义。

---

## 1. 命名空间与版本

- 统一前缀：**`/ps-comfy-tiheaven/v2`**
- **路径里只有主版本**。2.0.0 → 2.9.x 共用同一批 URL，补丁升级不需要重编 PS 插件。
- 精确版本通过 `/info` 协商（响应里的 `node`、`api`、`schema`），**不要**把 `2.0.0` 塞进 URL。
- 与 V1 的关系：V1 的路由（`/workflows/*`、`/ps-comfy-tiheaven-*`）是平级字面量，与本前缀零重叠，因此 V1、V2 节点可以同时安装。
  **V2 绝不注册 V1 的路径**（否则两个节点同时存在时 aiohttp 会因重复注册抛错）。

## 2. 通用约定

| 项 | 约定 |
|---|---|
| 编码 | 请求/响应均 UTF-8，JSON |
| 成功响应 | `{"ok": true, ...}` |
| 失败响应 | HTTP 4xx/5xx ＋ `{"ok": false, "code": "字符串码", "message": "给人看的中文", "detail": {}}` |
| 路径安全 | 所有路径参数必须落在 `user/default/workflows/Ps-Comfy-TiHeaveN-V2` 内，用 `os.path.commonpath` 校验；拒绝 `..`、绝对路径、盘符 |
| 文件名清洗 | 去掉 `\ / : * ? " < > |` 与控制字符；去首尾空格与结尾的点；长度 ≤ 64；不允许以 `.` 开头；重名自动加 ` (2)` |
| 分类层级 | **只允许一层**：`V2/<分类>/<工作流>`，不支持嵌套 |
| 默认分类 | 无分类时自动创建 **`默认`**（不使用 V1 的 `示例`） |
| 文件命名 | UI 工作流 `<名字>.json`；API 工作流 `.<名字>.psapi`（**点前缀**，ComfyUI 前端的 glob 不列点文件，所以工作流列表里只会看到 .json）；临时 `.<名字>.psapi.tmp`；备份 `<名字>.json.bak-YYYYmmdd-HHMMSS` |
| 原子写 | 先写 `.tmp`，再 `os.replace()` 覆盖目标；写完校验 JSON 可解析 |
| 非有限数 | 落盘前把 `NaN`/`Infinity` 转成 `null`，`json.dumps(..., allow_nan=False)` |
| 重复注册 | 注册路由时若路径已存在，只记 warning，不抛异常（兼容 junction + 复制双份安装） |

## 3. 原生路由 vs 自有路由

文件级操作用 ComfyUI 自带接口，不自研；只有"目录级"和"编排级"才走自有路由。

| 能力 | 用哪条 | 说明 |
|---|---|---|
| 读工作流文件 | `GET /userdata/{file}` | 原生；`.psapi` 也能读（无扩展名白名单） |
| 写文件 | `POST /userdata/{file}` | 原生；会自动建父目录 |
| 删文件 | `DELETE /userdata/{file}` | 原生 |
| 移动/重命名文件 | `POST /userdata/{file}/move/{dest}` | 原生 |
| 列目录 / 建目录 / 删目录 | **自有 `/tree`、`/mkdir`、`/rmdir`** | 原生 `/userdata` 只返回文件，空目录看不见、也无法建空目录 |
| 一次写两份（UI＋API） | **自有 `/export`** | 需要原子性 + 备份 + 元信息校验 |
| 缩略图 | 自有 `/thumb` | 原生 `/view` 返回原图（可能几 MB），缩略图会缩到长边 512 并合成灰底显示 alpha |

## 4. 路由表

### 4.1 `GET /ps-comfy-tiheaven/v2/info`

版本协商 + 能力声明 + 语言包清单。PS 插件启动时先调它。

```json
{
  "ok": true,
  "api": 2,
  "schema": 2,
  "node": "2.0.0",
  "minPlugin": "2.0.0",
  "workflowRoot": "Ps-Comfy-TiHeaveN-V2",
  "defaultCategory": "默认",
  "capabilities": ["tree", "mkdir", "rmdir", "export", "move", "delete", "thumb"],
  "locales": ["zh_CN", "zh_TW", "en_US"]
}
```

- `api`：路由契约主版本，PS 只认 `2`
- `minPlugin`：节点要求的最低 PS 插件版本（节点能力依赖插件实现时用）
- 向前兼容：新增字段只加不删，PS 端忽略未知字段

### 4.2 `GET /ps-comfy-tiheaven/v2/tree`

返回分类与工作流清单（**包含空分类**）。PS 端的"工作流选择器"直接渲染这个结果。

查询参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `ui` | `false` | `true` 时同时返回 UI 文件信息（PS 一般不需要，面板用） |

```json
{
  "ok": true,
  "root": "Ps-Comfy-TiHeaveN-V2",
  "categories": [
    {
      "name": "默认",
      "workflows": [
        {
          "name": "00 Qwen2.1-移除、局部重绘_Turbo",
          "displayName": "Qwen2.1-移除、局部重绘_Turbo",
          "order": 0,
          "tip": "",
          "hasApi": true,
          "hasUi": true,
          "size": 18432,
          "mtime": 1763012345.12,
          "exportedAt": "2026-11-13T17:20:00+08:00",
          "stale": false
        }
      ]
    },
    { "name": "干净的示例", "workflows": [] }
  ]
}
```

- `hasApi`：是否存在 `.psapi`。PS 端**只列 `hasApi=true` 的项**
- `stale`：`true` 表示 UI 文件比 `.psapi` 新（用户在 ComfyUI 里改过但没重新导出），PS 端应提示"请重新导出"
- `displayName` 保持文件原名，不再解析 `01` 数字前缀或 `[备注]`；`order` 固定为 0；`tip` 从 `.psapi` 的 `meta.workflow.tip` 读取

### 4.3 `POST /ps-comfy-tiheaven/v2/mkdir`

```json
{ "category": "干净的示例", "renameFrom": null }
```

- `category` 必填；`renameFrom` 非空时执行"改名"（等价于先建后迁移，服务端用 `os.rename` 实现）
- 已存在同名 → `409 duplicate_category`

### 4.4 `POST /ps-comfy-tiheaven/v2/rmdir`

```json
{ "category": "干净的示例", "recursive": false, "confirm": true }
```

- 非空且 `recursive=false` → `409 category_not_empty`
- `confirm` 必须为 `true`，否则 `400 confirm_required`
- `默认` 分类**不允许删除**（`403 protected_category`）

### 4.5 `POST /ps-comfy-tiheaven/v2/export`

面板点"保存"时调用一次，**同时**写入 UI 工作流和 API 工作流。

请求体：

```json
{
  "category": "默认",
  "name": "00 Qwen2.1-移除、局部重绘_Turbo",
  "overwrite": true,
  "workflow": { "last_node_id": 32, "nodes": [], "links": [], "extra": {} },
  "prompt":   { "1": { "class_type": "LoadImage", "inputs": { "image": "x.png" } } },
  "meta": {
    "schema": 2,
    "pluginMinVersion": "2.0.0",
    "workflow": { "displayName": "Qwen2.1-移除、局部重绘_Turbo", "order": 0, "tip": "" },
    "source": { "uiFile": "00 Qwen2.1-移除、局部重绘_Turbo.json" },
    "imageNode": { "nodeId": "1", "input": "image" },
    "outputNode": { "nodeId": "32" },
    "params": []
  }
}
```

- `workflow` = `app.graph.serialize()` 的结果（UI 格式）
- `prompt` = `app.graphToPrompt().output`（API 格式）
- `meta` = 面板计算好的"零推导"元信息，服务端**不重新解析画布**，只做校验与落盘：

服务端校验项（任一失败返回 4xx，不写文件）：

1. `meta.schema == 2`
2. `prompt` 里每个节点 id 在 `meta.params`/`prompt` 中自洽（`params[].nodeId` 必须存在于 `prompt`；被忽略的节点不导出到 `meta.params`）
3. `imageNode.nodeId` 存在且 `class_type == "LoadImage"`（可缺省，缺省表示文生图工作流）
4. `outputNode.nodeId` 存在
5. 不含 `NaN`/`Infinity`

服务端行为：

1. 写入 `<分类>/<名字>.json`（UI），备份旧文件为 `.bak-时间戳`
### 导出时的 `writeUi`

`POST /export` 支持 `writeUi` 参数（默认 `true`）：

- `true`：按老流程同时写 `<名字>.json` 与 `.<名字>.psapi`；
- `false`：**只更新 `.<名字>.psapi`**，要求 `<名字>.json` 已存在（否则 404 `ui_missing`），
  用于"ComfyUI 前端保存工作流后自动同步 API 文件"的场景——此时 UI 文件刚被前端写过，
  插件端不能再用 `graph.serialize()` 覆盖它。

前端面板里的开关「保存时尝试自动导出 ps 插件端工作流」（默认开启）就是走这条路径：
包装 `api.storeUserData`，保存成功后 500ms 防抖，仅当路径位于
`workflows/Ps-Comfy-TiHeaveN-V2/<分类>/` 下才触发。

2. 写入 `<分类>/.<名字>.psapi`：`{"kind":"ps-comfy-tiheaven/workflow","schema":2,"meta":{...含 source.uiMtime 与 exportedAt...},"prompt":{...}}`
3. 两步都原子写；第二步失败则回滚第一步

响应：

```json
{ "ok": true, "uiFile": "默认/00 xxx.json", "apiFile": "默认/.00 xxx.psapi", "backup": "默认/00 xxx.json.bak-20261113-172000" }
```

### 4.6 `POST /ps-comfy-tiheaven/v2/move`

```json
{ "from": { "category": "默认", "name": "00 xxx" }, "to": { "category": "干净的示例", "name": "00 xxx 改名" } }
```

- 同时移动 `.json`、`.psapi`（点前缀保持，备份文件不动）
- 目标存在且 `overwrite=true` 时覆盖，否则 `409 target_exists`

### 4.7 `DELETE /ps-comfy-tiheaven/v2/file`

查询参数：`category`、`name`、`withBackup=false`

- 删除 `.json` 与 `.psapi`；`withBackup=true` 时连同 `.bak-*`
- 返回 `{"ok": true, "removed": ["默认/00 xxx.json", "默认/.00 xxx.psapi"]}`

### 4.8 `GET /ps-comfy-tiheaven/v2/locales/{file}.json`

语言包（`zh_CN` / `zh_TW` / `en_US`），从节点包 `locales/` 目录读取。
`<file>` 只允许 `[A-Za-z0-9_]+`，防止路径穿越。

### 4.9 `GET /ps-comfy-tiheaven/v2/thumb/{path:.*}`

缩略图（长边 512 JPEG，RGBA 合成 25% 灰底）。`path` 相对 ComfyUI `input` 目录，例如
`Ps-Comfy-TiHeaveN/123.png`。同样做 `commonpath` 校验。

## 5. 版本兼容策略

| 变更类型 | 做法 |
|---|---|
| 加字段、加路由、加能力 | 直接在 `/v2` 内加，PS 端忽略未知字段 |
| 改字段语义、删路由 | 必须新开 `/v3`，`/v2` 保留至少一个大版本 |
| `info.api` | 固定 `2`；只有开 v3 才变 |
| PS 收到 404 | 提示「节点未安装或版本过旧」 |
| PS 收到 410 | 提示「接口已升级，请更新 PS 插件」 |
| `.psapi` 的 `schema` | 与路由版本解耦，可更慢演进；PS 按 `schema` 分支 |

## 6. 附录 A · `.psapi` 外层字段（初稿）

```jsonc
{
  "kind": "ps-comfy-tiheaven/workflow",
  "schema": 2,
  "meta": {
    "schema": 2,
    "pluginMinVersion": "2.0.0",
    "node": "2.0.0",                    // 导出时的节点版本
    "exportedAt": "2026-11-13T17:20:00+08:00",
    "workflow": { "displayName": "...", "order": 0, "tip": "" },
    "source": { "uiFile": "...json", "uiMtime": 1763012345.12 },
    "imageNode": { "nodeId": "1", "input": "image" },   // null 表示文生图
    "outputNode": { "nodeId": "32" },
    "params": [                          // PS 按这个数组渲染表单
      {
        "nodeId": "9", "order": 1, "title": "#01 提示词", "displayTitle": "提示词",
        "items": [
          { "key": "Text", "label": "Text", "type": "STRING", "multiline": true, "value": "" }
        ]
      }
    ]
  },
  "prompt": { "1": { "class_type": "LoadImage", "inputs": {} } }
}
```

字段级细节（各 `type` 支持的控件、`options/min/max/step`、seed 的 `controlAfterGenerate` 等）见
`docs/03-psapi-格式.md`（待写）。

> 注意：`prompt` 内**不得**包含 `meta`/`_ps_*` 之类的额外键，PS 端会把它原样 POST 给 `/prompt`。

---

## 7. 未决事项

- [ ] `tree` 是否返回文件哈希（用于 PS 端做缓存校验）
- [ ] `export` 失败回滚的粒度（整次回滚 vs 仅回滚已写文件）
- [ ] 是否需要 `/check`（导出前的自检接口，返回"哪些 # 节点参数对不上"）

## 统一日志

- `POST /ps-comfy-tiheaven/v2/log`：批量上报 `{ source: "panel" | "ps", lines: [{level, msg, data}] }`（单次最多 100 条、单条 2KB）；`source` 缺省为 `panel`；
- `GET  /ps-comfy-tiheaven/v2/log?limit=200`：回读最后 N 行（text/plain），方便在面板里查看；
- 落盘位置：`<user>/default/ps-comfy-tiheaven-v2/logs/psct-YYYYMMDD.log`（JSONL，按行 `{t, source, level, msg, data}`，`source` 区分 `node` / `panel`）；
- 单文件超过 8MB 滚动为 `.1`，只保留一份历史；不记录 prompt 正文与图片数据。

## 备份与临时文件命名

- 备份：`.<原名>.bak-YYYYmmdd-HHMMSS`（**点前缀**，ComfyUI 前端 `glob('*')` 不会列出）；
- 临时：`.<原名>.tmp`（同样是点前缀，避免保存瞬间被前端当成工作流）。

## PS 插件本地日志

PS 插件除了上报这里（`source=ps`），还会在本机 UXP 插件数据目录另存一份：

```
<UXP 插件数据目录>/logs/psct-ps-YYYYmmddHHmmss-partNN.log
```

- 同 JSONL 格式：`{t, source:"ps", level, msg, data}`；
- ComfyUI 未启动时照常写本地；本地文件系统不可用时只上报；
- 每次启动一套新文件（文件名含启动时间），每 400 行切一个 `partNN`，保留 14 天。

## 分组 / 工作流排序

- 偏好文件：`<user>/default/ps-comfy-tiheaven-v2/prefs.json`
  ```json
  { "categories": ["默认", "test测试分组1"], "workflows": { "默认": ["B", "A"] } }
  ```
- “默认”分组永远排第一位，不参与排序；
- 排序只依赖 `prefs.json`，不解析文件名里的 `01` 数字前缀；显示名保持文件原名；
- 接口：`POST /ps-comfy-tiheaven/v2/order`
  ```json
  { "kind": "category", "name": "test测试分组1", "direction": "up" }
  { "kind": "workflow", "category": "默认", "name": "工作流A", "direction": "down" }
  ```
  到边界时返回 409 `order_noop`。
- `GET /tree` 返回的分类与工作流都已按偏好排序。

### 一次提交完整顺序（拖拽排序）

```json
{ "kind": "reorder_categories", "order": ["默认", "test测试分组1", "test测试分组2"] }
{ "kind": "reorder_workflows", "category": "默认", "order": ["工作流B", "工作流A"] }
```

- `reorder_categories` 的 `order` 必须与磁盘分组一一对应，`默认` 会被强制放到第一位；
- `reorder_workflows` 的 `order` 必须与该分组下的工作流一一对应；
- 不一致（列表已变化）返回 `409 order_mismatch`，前端应刷新后重试。

### 自动追加规则

- 新建分组：自动追加到 `prefs.categories` 末尾；
- 导出/保存新工作流：自动追加到 `prefs.workflows[分组]` 末尾；
- 重命名分组：`prefs` 里的分组名与 `workflows` key 同步迁移；
- 删除分组 / 删除工作流：同步清理 `prefs` 记录；
- 移动工作流：目标分组追加，源分组移除。

### API 版本内的参数节点顺序

- 读取：`GET /ps-comfy-tiheaven/v2/meta?category=默认&name=工作流`
  ```json
  { "ok": true, "nodeIds": ["9", "77"], "params": [{ "nodeId": "9", "displayTitle": "提示词" }] }
  ```
- 写入：`POST /ps-comfy-tiheaven/v2/meta/param-order`
  ```json
  { "category": "默认", "name": "工作流", "order": ["77", "9"] }
  ```
  只重排 `.psapi` 里 `meta.params` 的顺序，不改 prompt / UI 工作流 / 节点标题；
  未出现在 `order` 里的参数组按原顺序追加。
- 面板预览的卡片拖拽会调用该接口；没有 `.psapi` 时顺序只存在当前会话，下一次“保存到PS插件端”时按预览顺序写入。

### PS 插件状态上报（多客户端）

- 上报：`POST /ps-comfy-tiheaven/v2/plugin`
  ```json
  {
    "clientId": "psct-...",
    "hostname": "DESIGN-PC-01",
    "user": "Administrator",
    "version": "2.0.0",
    "lastRun": "2026-11-16T22:00:00Z"
  }
  ```
- 读取：`GET /ps-comfy-tiheaven/v2/plugin`
  ```json
  {
    "clients": [
      {
        "clientId": "psct-...",
        "hostname": "DESIGN-PC-01",
        "user": "Administrator",
        "ip": "192.168.1.23",
        "hostName": "photoshop",
        "hostVersion": "26.0.0",
        "platform": "Windows",
        "osRelease": "10.0.19045",
        "arch": "x64",
        "version": "2.0.0",
        "lastRun": "...",
        "lastSeen": "...",
        "online": true
      }
    ],
    "onlineCount": 2,
    "totalCount": 3,
    "versions": { "2.0.0": 2, "1.9.0": 1 },
    "latestVersion": "2.0.0",
    "downloadUrl": "https://gitee.com/tiheaven/ps-comfy-tiheaven-v2-custom-nodes/releases"
  }
  ```
- `ip` 由节点端从 TCP 连接获取，PS 插件无需上报；
- 设备名优先取 `os.hostname()`；UXP 不提供时用 `平台 + 系统版本 + Photoshop 版本 + clientId 后 4 位` 生成；
- 按 `clientId` 合并；同一设备重载插件不会产生新记录；
- `lastSeen` 45 秒内视为在线；超过 7 天自动清理；最多保留 50 个客户端；
- 状态写入 `user/default/ps-comfy-tiheaven-v2/plugin-status.json`。

### 日志文件管理

- 列表：`GET /ps-comfy-tiheaven/v2/logs`
  ```json
  {
    "files": [{ "name": "PSCT-20261117.log", "size": 12345, "mtime": "2026-11-17T11:00:00" }],
    "totalSize": 12345
  }
  ```
- 读取：`GET /ps-comfy-tiheaven/v2/logs/file?name=PSCT-20261117.log&limit=3000`
  ```json
  {
    "name": "PSCT-20261117.log",
    "size": 12345,
    "entries": [{ "t": "...", "source": "panel", "level": "info", "msg": "...", "data": {} }],
    "truncated": false
  }
  ```
- 删除单个：`POST /ps-comfy-tiheaven/v2/logs/delete` → `{ "name": "PSCT-20261117.log" }`
- 清空全部：`POST /ps-comfy-tiheaven/v2/logs/clear` → `{ "confirm": true }`
- 只允许操作 `PSCT-YYYYMMDD.log` / `.log.N`，不会删除其它文件。

### 复制工作流

`POST /ps-comfy-tiheaven/v2/copy`

```json
{ "category": "默认", "name": "源工作流", "newName": "新工作流" }
```

- 同一分组内复制 `.json` 与 `.psapi`；
- 目标已存在返回 `409 target_exists`；
- 复制后把 `.psapi` 的 `meta.workflow.displayName` 更新为新名称；
- 新工作流追加到排序末尾。

### 孤立 .psapi

工作流列表以 `.json` 为准。只有 `.psapi`、没有同名 `.json` 的文件不会出现在 `/tree` 或 PSCT 面板中；
文件本身保留，不会在刷新时自动删除，避免误删唯一副本。
