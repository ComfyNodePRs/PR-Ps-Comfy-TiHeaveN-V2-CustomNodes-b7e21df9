# 03 · `.psapi` 工作流文件格式

> 状态：草案（与节点 2.0.0 / 插件 2.0.0 同步）
> 生产者：ComfyUI 前端面板（`web/panel.js` → `POST /ps-comfy-tiheaven/v2/export`）
> 消费者：Photoshop 插件（只读，不做任何推导）

## 1. 为什么需要这一层

PS 插件要能做到"零推导"：不解析节点标题、不猜控件类型、不推断哪个节点是入口/出口。
这些信息在导出时由**前端**（唯一知道活画布真实结构的地方）算好，写进 `.psapi` 的 `meta`。
出问题时只要改前端 JS 或补一个字段，不必重新编译 PS 插件。

## 2. 文件位置与命名

```
ComfyUI/user/default/workflows/Ps-Comfy-TiHeaveN-V2/<分类>/<名字>.json     ← UI 工作流（ComfyUI 可打开）
ComfyUI/user/default/workflows/Ps-Comfy-TiHeaveN-V2/<分类>/<名字>.psapi   ← API 工作流（仅 PS 插件读）
```

- `.psapi` 不是 `.json`，ComfyUI 前端的工作流列表只认 `.json`，因此**看不见也打不开**；
- 两份文件同一次导出写入，`meta.source.uiMtime` 记录导出时的 UI 文件时间，用于判断"过期未重新导出"；
- 备份文件为 `<名字>.json.bak-YYYYmmdd-HHMMSS`，PS 端忽略。

## 3. 顶层结构

```jsonc
{
  "kind": "ps-comfy-tiheaven/workflow",  // 固定标记，读到别的值视为无效文件
  "schema": 2,                            // 文件格式版本，与路由版本解耦
  "meta": { ... },                        // 见第 4 节
  "prompt": { ... }                       // 标准 ComfyUI API 格式（可直接 POST /prompt）
}
```

`prompt` 里**不能**混入 `meta`/`_ps_*` 之类的额外键 —— PS 端会把它原样提交给 `/prompt`。

## 4. `meta` 字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | int | 固定 `2` |
| `pluginMinVersion` | string | 需要的最低 PS 插件版本 |
| `node` | string | 导出时的节点版本（排查用，可不读） |
| `workflow.displayName` | string | 显示名（去掉序号与 `[备注]`） |
| `workflow.order` | int \| null | 序号 |
| `workflow.tip` | string | `[备注]` 内容 |
| `source.uiFile` | string | 配套 UI 文件名 |
| `source.uiMtime` | float | 导出时 UI 文件的 mtime（epoch 秒） |
| `source.exportedAt` | string | 导出时间（ISO） |
| `imageNode` | object \| null | `{ nodeId, input }`；`null` 表示文生图（不依赖 PS 选区） |
| `outputNode` | object \| null | `{ nodeId, classType }`；PS 运行时把该节点的 `class_type` 换成 `SaveImageWebsocket` 取图 |
| `params` | array | 参数组（见第 5 节），按 `order` 排序 |

## 5. `params` 结构

```jsonc
{
  "nodeId": "9",
  "order": 1,
  "title": "#01 提示词 [text]",      // 原始节点标题
  "displayTitle": "提示词",
  "items": [
    {
      "key": "text",                 // 必须存在于 prompt[nodeId].inputs
      "label": "text",
      "type": "STRING",              // STRING | INT | FLOAT | BOOLEAN | COMBO
      "value": "",                   // 导出时的值，作为 PS 端初始值
      "multiline": true,
      "options": null,               // COMBO 的候选项数组
      "min": null, "max": null, "step": null,
      "controlAfterGenerate": false  // 种子类控件：PS 可据此决定是否随机
    }
  ]
}
```

### 控件类型约定

| `type` | PS 端控件 | 提交时的值 |
|---|---|---|
| `STRING` | 单行/多行文本框（看 `multiline`） | 字符串 |
| `INT` | 数字输入（`step` 默认 1） | 整数 |
| `FLOAT` | 数字输入（`step` 默认 0.01） | 浮点 |
| `BOOLEAN` | 复选框 | `true` / `false` |
| `COMBO` | 下拉框（`options`） | 选项中的原始值 |

## 6. PS 端的读取流程（零推导）

1. `GET /ps-comfy-tiheaven/v2/tree` → 只取 `hasApi=true` 的工作流；
2. `GET /userdata/workflows%2FPs-Comfy-TiHeaveN-V2%2F<分类>%2F<名字>.psapi` → 得到本文件；
3. 按 `meta.params` 渲染表单，初始值取 `items[].value`；
4. 点执行时：`structuredClone(prompt)` → 写入用户改过的值 → 若 `meta.imageNode` 存在，导出选区 PNG 并上传后覆盖 `prompt[imageNode.nodeId].inputs[imageNode.input]` → 把 `prompt[outputNode.nodeId].class_type` 改成 `SaveImageWebsocket` → `POST /prompt`；
5. 通过 `/ws` 收图，按 `imageNode` 是否存在决定"贴回当前文档图层"还是"新建文档"。

## 7. 版本与兼容

- `schema` 变化才需要 PS 端改代码；新增字段只加不删，PS 端忽略未知字段；
- 文件格式版本（本文件）与路由版本（`/v2`）解耦，可以各自演进；
- 面板导出时会做校验（参数 key 必须存在于 prompt），避免产出"PS 端渲染得出来但提交就报错"的文件。

## 8. 待定

- [ ] 是否把 `uiHash` 也写进 `source`（用于精确判断 UI 是否变化，而不只靠 mtime）
- [ ] 是否需要 `capabilities`（例如告知 PS 端该工作流支持"扩展选区边界"等附加行为）

## meta.titles（节点显示名）

导出时把画布节点标题里"给人看"的部分单独存一份，供 PS 插件在进度里显示：

```json
"titles": { "9": "提示词", "32": "预览图像" }
```

- 规则：`#02 颜色还原 [strength]` → `颜色还原`；不带 `#NN` 前缀的标题不收录（PS 直接用 prompt 里的 `_meta.title`）；
- 只收录"清洗后与原始标题不同"的节点，省体积；
- PS 端优先用 `meta.titles[nodeId]`，缺失时回退 `prompt[nodeId]._meta.title`。

## PS 端默认忽略

`meta.params[].defaultIgnore` 表示该开放节点在 Photoshop 插件中**默认闭眼**：

```json
{
  "nodeId": "53",
  "defaultIgnore": true,
  "items": []
}
```

- 字段来自 ComfyUI 节点属性 `properties.psct.defaultIgnore`；
- 只影响 PS 端加载后的初始可见状态；
- 节点仍然在 API prompt 中；
- UXP 中用户仍可点开眼睛恢复执行；
- 与 `ignored` 不同：`ignored` 表示节点不在 API prompt 中，PS 端不能重新启用。

## 被忽略的节点

被禁用/绕过、不会进入 API prompt 的节点，**不会导出到 `meta.params`，也不会进入 API prompt**。
`meta.params` 只包含真正参与执行的节点，不再保留 `ignored` / `ignoreReason` 字段。
