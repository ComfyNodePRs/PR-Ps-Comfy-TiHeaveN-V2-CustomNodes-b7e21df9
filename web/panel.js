/**
 * Ps-Comfy-TiHeaveN-V2 · ComfyUI 侧边栏面板
 *
 * 职责：把"当前画布"发布成 PS 插件能直接消费的 `.psapi` 工作流。
 * 关键点：转换完全由 ComfyUI 前端自己做（app.graphToPrompt），这里只负责
 *        收集参数元信息、做发布前自检、把结果写到 workflows 目录。
 */

import { app } from "../../scripts/app.js";

const API = "/ps-comfy-tiheaven/v2";
const WORKFLOW_ROOT_PREFIX = "workflows/Ps-Comfy-TiHeaveN-V2/";
const PSCT_ICON_URL = new URL("./psct-icon-mask.png", import.meta.url).href;
const PSCT_TUTORIAL_IMAGE = new URL("./psct-tutorial.webp", import.meta.url).href;
const PSCT_TUTORIAL_EXPOSED_IMAGE = new URL("./psct-tutorial-exposed.webp", import.meta.url).href;
const PSCT_TUTORIAL_DIALOG_IMAGE = new URL("./psct-tutorial-dialog.webp", import.meta.url).href;
let dragWorkflow = null;
let dragParamNode = null;
let workflowDropIndex = null;
let paramDropIndex = null;

function clearDropIndicator() {
  for (const element of document.querySelectorAll(".ps-v2-drop-before, .ps-v2-drop-after")) {
    element.classList.remove("ps-v2-drop-before", "ps-v2-drop-after");
  }
}

/** 在目标项上显示“插入位置”虚线（不占布局，避免拖动时闪烁） */
function markDropIndicator(element, before) {
  clearDropIndicator();
  if (!element) return;
  element.classList.add(before ? "ps-v2-drop-before" : "ps-v2-drop-after");
}

const state = {
  info: null,
  categories: [],
  category: null,
  workflows: [],
  busy: false,
  message: "",
  watchedSignature: "",
  issues: [],
  exportCategory: "",
  saveResult: null,
  hints: [],
  recentlyDeleted: {},
  ignoredExposedNodes: 0,
  exposedNodeCount: 0,
  activeTab: "workflow",
  pluginStatus: null,
  pluginLoading: false,
  terminalNodeId: "",
  terminalSignature: "",
  forceActions: false,
  tutorialOpen: false,
  workflowDescription: "",
  descriptionEditing: false,
  logFiles: [],
  logPath: "",
  logTotalSize: 0,
  logSelected: "",
  logEntries: [],
  logTruncated: false,
  logLoading: false,
  logError: "",
  paramOrder: [],
  legacyConvertedPath: "",
  panelBuilt: false,
  refreshRunning: false,
};

let i18n = { panel: {} };
let workflowWatchTimer = null;
let paramNameTranslations = null;
let paramNameTranslationsPromise = null;

/* ------------------------------------------------------------------ 工具 */

function t(key, fallback, params) {
  let text = (i18n.panel && i18n.panel[key]) || fallback || key;
  if (params) {
    text = String(text).replace(/\{(\w+)\}/g, (match, name) =>
      params[name] === undefined ? match : String(params[name])
    );
  }
  return text;
}

function categoryDisplayName(name) {
  return name === "默认" ? t("defaultCategory", "默认") : name;
}

/* ---------------------------------------------------------------- 日志上报 */

const LOG_CLIENT = Math.random().toString(36).slice(2, 8);
const logQueue = [];
let logTimer = null;

/** 统一日志：同时写浏览器控制台，并批量上报给节点写入同一个日志文件 */
function panelLog(level, message, data) {
  try {
    if (level === "error") console.error(`[PSCT] ${message}`, data || "");
    else if (level === "warn") console.warn(`[PSCT] ${message}`, data || "");
    else console.log(`[PSCT] ${message}`, data || "");
    logQueue.push({ level, msg: String(message ?? ""), data: data || null });
    if (logQueue.length >= 20) {
      flushLogs();
      return;
    }
    if (!logTimer) logTimer = setTimeout(flushLogs, 800);
  } catch (error) {
    /* 日志本身不能抛错 */
  }
}

async function flushLogs() {
  if (logTimer) {
    clearTimeout(logTimer);
    logTimer = null;
  }
  if (!logQueue.length) return;
  const batch = logQueue.splice(0, 50).map((line) => ({
    ...line,
    data: { ...(line.data || {}), client: LOG_CLIENT },
  }));
  try {
    await fetch(`${API}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lines: batch }),
      keepalive: true,
    });
  } catch (error) {
    console.warn("[PSCT] 日志上报失败", error);
  }
}

globalThis.addEventListener?.("beforeunload", () => {
  if (!logQueue.length) return;
  try {
    globalThis.navigator?.sendBeacon?.(
      `${API}/log`,
      new Blob([JSON.stringify({ lines: logQueue.splice(0, 50) })], { type: "application/json" })
    );
  } catch (error) {
    /* ignore */
  }
});

function h(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== undefined && value !== null) node.setAttribute(key, value);
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

async function request(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    ...options,
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch (error) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.message || `${response.status} ${response.statusText}`);
  }
  return payload;
}

function nodeList() {
  return app.graph?._nodes || app.graph?.nodes || [];
}

function executionOrder() {
  try {
    const ordered = app.graph.computeExecutionOrder?.(false) || [];
    return ordered.filter(Boolean);
  } catch (error) {
    return nodeList();
  }
}

/* --------------------------------------------------- 从画布收集参数元信息 */

/**
 * 节点定义缓存（来自 ComfyUI 原生 /object_info）。
 * 控件类型以它为准：FLOAT 的 value 是整数时不能靠 `Number.isInteger` 判成 INT。
 */
const classSpecs = new Map();

function classOf(node) {
  return node.comfyClass || node.type;
}

async function ensureClassSpecs() {
  const classes = new Set();
  for (const node of nodeList()) {
    if (!isExposedNode(node)) continue;
    classes.add(classOf(node));
  }
  for (const name of classes) {
    if (classSpecs.has(name)) continue;
    try {
      const response = await fetch(`/object_info/${encodeURIComponent(name)}`);
      if (!response.ok) throw new Error(String(response.status));
      const payload = await response.json();
      classSpecs.set(name, payload?.[name]?.input || null);
    } catch (error) {
      classSpecs.set(name, null); // 失败也缓存，避免反复请求
      console.warn(`[PSCT] 读取 ${name} 的 object_info 失败`, error);
    }
  }
}

function specOf(node, inputName) {
  const input = classSpecs.get(classOf(node));
  if (!input) return null;
  const required = input.required?.[inputName];
  if (required) return required;
  return input.optional?.[inputName] || null;
}

function descriptorFromSpec(spec) {
  if (!Array.isArray(spec)) return null;
  const [typeSpec, options = {}] = spec;
  if (Array.isArray(typeSpec)) {
    return { type: "COMBO", options: typeSpec };
  }
  const type = String(typeSpec || "").toUpperCase();
  if (type === "INT") {
    const descriptor = { type: "INT", min: options.min, max: options.max, step: options.step ?? 1 };
    if (options.control_after_generate === true) descriptor.controlAfterGenerate = true;
    return descriptor;
  }
  if (type === "FLOAT") {
    return { type: "FLOAT", min: options.min, max: options.max, step: options.step ?? 0.01 };
  }
  if (type === "BOOLEAN") {
    return { type: "BOOLEAN" };
  }
  if (type === "STRING") {
    return { type: "STRING", multiline: options.multiline === true, options: options.options };
  }
  return null;
}

function widgetDescriptor(widget, node) {
  const options = widget.options || {};

  // 1) 优先用节点定义（权威来源）
  const spec = node ? specOf(node, widget.name) : null;
  const fromSpec = descriptorFromSpec(spec);
  if (fromSpec) return fromSpec;

  // 2) 回退到控件自身属性
  if (widget.type === "combo") {
    return { type: "COMBO", options: options.values || [] };
  }
  if (widget.type === "toggle") {
    return { type: "BOOLEAN" };
  }
  if (widget.type === "number") {
    const precision = Number(options.precision);
    const step = Number(options.step);
    let type = "FLOAT";
    if (precision === 0) type = "INT";
    else if (Number.isFinite(precision) && precision > 0) type = "FLOAT";
    else if (Number.isFinite(step) && step >= 1 && Number.isInteger(step)) type = "INT";
    else if (!Number.isFinite(step) && Number.isInteger(widget.value)) type = "INT";
    const descriptor = { type, min: options.min, max: options.max, step: options.step };
    if (options.control_after_generate === true) descriptor.controlAfterGenerate = true;
    return descriptor;
  }

  const multiline = options.multiline === true || widget.type === "customtext";
  return { type: "STRING", multiline };
}

function exposedParamNames(node) {
  const psct = node?.properties?.psct;
  if (psct?.main) return [];
  if (!psct?.exposed) return undefined;
  return Array.isArray(psct.params) ? psct.params.map(String) : null;
}

/**
 * 子图外层节点上的控件可能被提升自内部节点。
 * 返回执行 prompt 中真正的 nodeId / widgetName；非子图直接返回自身。
 */
function resolveSubgraphParamTarget(node, widget) {
  if (!node?.isSubgraphNode?.() || typeof node.resolvePromotedTarget !== "function") {
    return { nodeId: String(node.id), key: widget.name };
  }
  let current = node;
  let target = current.resolvePromotedTarget(widget.name);
  if (!target) return { nodeId: String(node.id), key: widget.name };
  const parts = [String(node.id)];
  for (let guard = 0; target && guard < 20; guard += 1) {
    parts.push(String(target.nodeId));
    const inner = current.subgraph?.getNodeById?.(target.nodeId);
    if (inner?.isSubgraphNode?.() && typeof inner.resolvePromotedTarget === "function") {
      const next = inner.resolvePromotedTarget(target.widgetName);
      if (next) {
        current = inner;
        target = next;
        continue;
      }
    }
    return { nodeId: parts.join(":"), key: target.widgetName };
  }
  return { nodeId: String(node.id), key: widget.name };
}

const SEED_MODES = ["fixed", "randomize", "increment", "decrement"];

function normalizeSeedMode(value, legacyBool) {
  const text = String(value ?? "").toLowerCase();
  if (SEED_MODES.includes(text)) return text;
  if (value === true || legacyBool === true) return "randomize";
  return "fixed";
}

function seedModeForWidget(node, widget, target) {
  const key = String(target?.key || widget?.name || "");
  if (!/(^|_)seed$/i.test(key) && key !== "seed") return "";
  let control = (node?.widgets || []).find((entry) => entry?.name === "control_after_generate");
  if (!control && String(target?.nodeId || "").includes(":")) {
    const innerId = String(target.nodeId).split(":").pop();
    const inner = node?.subgraph?.getNodeById?.(innerId);
    control = (inner?.widgets || []).find((entry) => entry?.name === "control_after_generate");
  }
  return normalizeSeedMode(control?.value, control?.value === true);
}

function collectParams() {
  const params = [];
  const warnings = [];
  for (const node of nodeList()) {
    if (!isExposedNode(node) || isMainNode(node)) continue;

    const title = String(node.title || "");
    const displayTitle = plainNodeTitle(title, node.type);
    const filters = exposedParamNames(node);
    const widgets = dedupeWidgetsByName(nodeWidgetObjects(node)).filter(
      (widget) => widget && widget.name && !(widget.options && widget.options.serialize === false)
    );

    const nameOf = (widget) => String(widget.name || "").trim().toLowerCase();
    const labelOf = (widget) => String(widget.label || "").trim().toLowerCase();
    let matchedWidgets = null;
    if (Array.isArray(filters)) {
      matchedWidgets = new Set();
      for (const filter of filters) {
        const wanted = String(filter).trim().toLowerCase();
        if (!wanted) continue;
        // 先按英文原名匹配，再按中文标签匹配
        const byName = widgets.filter((widget) => nameOf(widget) === wanted);
        const byLabel = widgets.filter((widget) => labelOf(widget) && labelOf(widget) === wanted);
        const candidates = byName.length ? byName : byLabel;
        if (!candidates.length) {
          warnings.push(`${displayTitle}：参数 ${filter} ${t("unmatched", "找不到同名参数")}`);
          continue;
        }
        if (candidates.length > 1) {
          warnings.push(`${displayTitle}：参数 ${filter} 对应多个控件，已取第一个`);
        }
        matchedWidgets.add(candidates[0]);
      }
    }

    const itemGroups = new Map();
    for (const widget of widgets) {
      if (matchedWidgets && !matchedWidgets.has(widget)) continue;
      const descriptor = widgetDescriptor(widget, node);
      const target = resolveSubgraphParamTarget(node, widget);
      const seedMode = seedModeForWidget(node, widget, target);
      if (!itemGroups.has(target.nodeId)) itemGroups.set(target.nodeId, []);
      itemGroups.get(target.nodeId).push({
        key: target.key,
        label: exportedWidgetLabel(widget),
        type: descriptor.type,
        value: widget.value,
        multiline: descriptor.multiline,
        options: descriptor.options,
        min: descriptor.min,
        max: descriptor.max,
        step: descriptor.step,
        seedMode: seedMode || undefined,
        controlAfterGenerate: seedMode ? seedMode !== "fixed" : descriptor.controlAfterGenerate,
      });
    }

    const isLoadImageNode = String(node.comfyClass || node.type || "") === "LoadImage";
    for (const [targetNodeId, items] of itemGroups) {
      params.push({
        nodeId: targetNodeId,
        order: params.length,
        title: displayTitle,
        displayTitle,
        defaultIgnore:
          !isLoadImageNode && node?.properties?.psct?.defaultIgnore === true,
        items,
      });
    }
  }
  const preferred = new Map();
  for (const [index, nodeId] of (state.paramOrder || []).entries()) {
    const id = String(nodeId);
    preferred.set(id, index);
    // 兼容子图外层 ID 与展开后的 169:168
    if (id.includes(":")) preferred.set(id.split(":")[0], index);
  }
  params.sort((a, b) => {
    const aIndex = preferred.get(String(a.nodeId));
    const bIndex = preferred.get(String(b.nodeId));
    const aValue = aIndex === undefined ? Number.POSITIVE_INFINITY : aIndex;
    const bValue = bIndex === undefined ? Number.POSITIVE_INFINITY : bIndex;
    if (aValue !== bValue) return aValue - bValue;
    return (a.order || 0) - (b.order || 0);
  });
  // 数组顺序与每行 order 必须同时更新，否则后端 normalize_meta 会按旧 order 排回去
  params.forEach((row, index) => {
    row.order = index;
  });
  return { params, warnings };
}

/** 把画布上的节点标题转成"给人看"的名称：#02 颜色还原 [strength] → 颜色还原 */
function cleanNodeTitle(title) {
  const text = String(title || "").trim();
  if (!text) return "";
  const match = text.match(/^#(\d+)\s*(.*?)\s*(?:\[(.*)\])?$/);
  if (!match) return text;
  const name = (match[2] || "").trim();
  return name || text;
}

/** 只收集"需要改名"的节点（其余用 prompt 里的原始标题即可，省体积） */
function collectCleanTitles(prompt) {
  const titles = {};
  for (const [nodeId, node] of Object.entries(prompt || {})) {
    const raw = String(node?._meta?.title || "").trim();
    if (!raw) continue;
    const clean = cleanNodeTitle(raw);
    if (clean && clean !== raw) titles[nodeId] = clean;
  }
  return titles;
}

function isMainNode(node) {
  return Boolean(node?.properties?.psct?.main);
}

function findImageNode(ordered) {
  const candidates = ordered.filter(
    (node) => (node.comfyClass || node.type) === "LoadImage" && isMainNode(node)
  );
  const node = candidates[0] || null;
  return node ? { nodeId: String(node.id), input: "image" } : null;
}

/** 所有 LoadImage 节点（PS 端据此显示"参考图"上传区） */
function collectImages(ordered) {
  return ordered
    .filter((node) => (node.comfyClass || node.type) === "LoadImage")
    .map((node) => {
      const title = (node.title || "").trim();
      return {
        nodeId: String(node.id),
        input: "image",
        title,
        isMain: isMainNode(node),
      };
    });
}

function findOutputNode(ordered) {
  // 终点只能是执行顺序里的最后一个节点，而且必须是预览图/SaveImageWebsocket。
  // 不能把链路中间或旁支上的 PreviewImage 误认为终点。
  const node = ordered.length ? ordered[ordered.length - 1] : null;
  if (!node) return null;
  const type = node.comfyClass || node.type;
  if (!["PreviewImage", "SaveImageWebsocket"].includes(type)) return null;
  return { nodeId: String(node.id) };
}

function graphNodeById(nodeId) {
  return nodeList().find((node) => String(node.id) === String(nodeId)) || null;
}

function graphLinkById(linkId) {
  const links = app.graph?.links;
  if (!links || linkId == null) return null;
  if (typeof links.get === "function") return links.get(linkId) || null;
  return links[linkId] || null;
}

/** 判断 node 是否在 outputNode 的上游（含 outputNode 自身） */
function isNodeUpstreamOf(nodeId, outputNode) {
  if (!outputNode) return false;
  const target = String(nodeId);
  const visited = new Set();
  const stack = [outputNode];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    const id = String(node.id);
    if (visited.has(id)) continue;
    visited.add(id);
    if (id === target) return true;
    for (const input of node.inputs || []) {
      const link = graphLinkById(input?.link);
      if (!link) continue;
      const originId = Array.isArray(link) ? link[1] : link.origin_id;
      const origin = graphNodeById(originId);
      if (origin) stack.push(origin);
    }
  }
  return false;
}

/** 插件分组内某个工作流的绝对路径（ComfyUI 的 userdata 路径） */
function workflowPathOf(category, name) {
  return `${WORKFLOW_ROOT_PREFIX}${category}/${name}.json`;
}

/** 读取当前 API 版本（.psapi）里的参数节点顺序 */
let paramOrderSeq = 0;
async function loadParamOrder() {
  const info = currentWorkflowInfo();
  const seq = ++paramOrderSeq;
  if (!info.inPlugin || !info.parsed) {
    if (seq === paramOrderSeq) {
      state.paramOrder = [];
      state.workflowDescription = "";
    }
    return;
  }
  try {
    const data = await request(
      `/meta?category=${encodeURIComponent(info.parsed.category)}&name=${encodeURIComponent(info.parsed.name)}`
    );
    if (seq !== paramOrderSeq) return;
    state.paramOrder = (data.nodeIds || []).map(String);
    state.workflowDescription = String(data.tip || "");
  } catch (error) {
    /* 没有 API 版本时保留当前顺序，避免刷新时先跳回默认顺序 */
  }
}

let paramOrderTimer = null;
/** 把当前面板里的参数节点顺序写回 API 版本（.psapi 的 meta.params 顺序） */
function persistParamOrder() {
  const info = currentWorkflowInfo();
  if (!info.inPlugin || !info.parsed) return;
  if (paramOrderTimer) clearTimeout(paramOrderTimer);
  paramOrderTimer = setTimeout(async () => {
    paramOrderTimer = null;
    try {
      await request("/meta/param-order", {
        method: "POST",
        body: JSON.stringify({
          category: info.parsed.category,
          name: info.parsed.name,
          order: state.paramOrder,
        }),
      });
    } catch (error) {
      state.message = `参数顺序未写入 API 版本：${error.message}`;
      renderPanel();
    }
  }, 180);
}

function graphSignature() {
  const path = activeWorkflowPath();
  const nodes = app.graph?._nodes || [];
  const ids = nodes.map((node) => String(node?.id)).join(",");
  let hash = 0;
  for (let index = 0; index < ids.length; index += 1) {
    hash = (hash * 31 + ids.charCodeAt(index)) | 0;
  }
  return `${path}|${nodes.length}|${hash}`;
}

/** 等待画布签名变化（切换工作流后 graph 替换是异步的） */
function activeWorkflowPath() {
  try {
    return String(app.extensionManager?.workflow?.activeWorkflow?.path || "");
  } catch (error) {
    return "";
  }
}

function isActiveWorkflow(category, name) {
  const path = activeWorkflowPath();
  return Boolean(path) && path === workflowPathOf(category, name);
}

/** 这个名字在哪些分组里已经导出过 */
function exportedGroups(name) {
  const groups = [];
  for (const category of state.categories || []) {
    if ((category.workflows || []).some((workflow) => workflow.name === name && workflow.hasApi)) {
      groups.push(category.name);
    }
  }
  return groups;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function formatSaveTime(date) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/** 记录一次保存结果（手动导出 / 前端保存自动同步），显示在面板底部 */
/** 调用 ComfyUI 右上角的 toast；不可用时返回 false，保留面板内提示 */
function showFrontendToast(kind, message) {
  try {
    const toast = app.extensionManager?.toast;
    if (!toast) return false;
    const severity = kind === "error" ? "error" : kind === "info" ? "info" : "success";
    if (typeof toast.add === "function") {
      toast.add({ severity, summary: message, life: 5000 });
      return true;
    }
    if (typeof toast[severity] === "function") {
      toast[severity](message);
      return true;
    }
    return false;
  } catch (error) {
    return false;
  }
}

function markSaveResult(kind, message) {
  const text = String(message || "");
  state.saveResult = { kind, message: text, at: new Date() };
  // 同步到浏览器控制台 + 统一日志（source=panel）
  panelLog(kind === "error" ? "error" : "info", text, { kind });
  showFrontendToast(kind, `${text} · ${formatSaveTime(state.saveResult.at)}`);
  // 右上角 toast 与面板底部提示同时保留
  renderPanel();
}

function renderSaveResult() {
  if (!state.saveResult) return null;
  const { kind, message, at } = state.saveResult;
  const icon = kind === "error" ? "❌" : kind === "info" ? "ℹ️" : "✅";
  const extra = kind === "error" ? "ps-v2-error" : kind === "info" ? "ps-v2-muted" : "ps-v2-ok";
  return h(
    "div",
    { class: `ps-v2-save-result ${extra}`, title: message },
    `${icon} ${message} · ${formatSaveTime(at)}`
  );
}

function activeWorkflowName() {
  try {
    return app.extensionManager?.workflow?.activeWorkflow?.name || "";
  } catch (error) {
    return "";
  }
}

function workflowOpenFailure(name, reason) {
  return t(
    "workflowOpenFailure",
    "打开「{name}」失败：{reason}。请在 ComfyUI 顶部工作流标签或左侧「工作流」面板中手动打开。",
    { name, reason }
  );
}

let workflowServicePromise = null;

async function resolveWorkflowService() {
  if (workflowServicePromise) return workflowServicePromise;
  workflowServicePromise = (async () => {
    try {
      const urls = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((url) => /\/assets\/useAuthActions-.*\.js(?:\?|$)/.test(url));
      for (const url of urls) {
        try {
          const module = await import(url);
          const factory = module.s || module.useWorkflowService;
          if (typeof factory !== "function") continue;
          const service = factory();
          if (service && typeof service.openWorkflow === "function") return service;
        } catch (error) {
          /* try next */
        }
      }
    } catch (error) {
      /* fallback */
    }
    return null;
  })();
  return workflowServicePromise;
}

async function openPluginWorkflow(category, name) {
  const targetPath = workflowPathOf(category, name);
  const store = app.extensionManager?.workflow;
  if (!store) {
    state.message = workflowOpenFailure(name, t("wfNoInterface", "当前前端没有 workflow 接口"));
    renderPanel();
    return false;
  }
  if (typeof store.getWorkflowByPath !== "function") {
    state.message = workflowOpenFailure(name, t("wfNoPathLookup", "当前前端不支持按路径查找工作流"));
    renderPanel();
    return false;
  }
  if (typeof app.loadGraphData !== "function") {
    state.message = workflowOpenFailure(name, t("wfNoLoadGraph", "当前前端不支持 loadGraphData"));
    renderPanel();
    return false;
  }

  state.message = t("workflowOpening", "正在打开「{name}」…", { name });
  renderPanel();

  try {
    let target = store.getWorkflowByPath(targetPath) || null;
    let syncError = null;
    if (!target && typeof store.syncWorkflows === "function") {
      try {
        await store.syncWorkflows();
      } catch (error) {
        syncError = error;
      }
      target = store.getWorkflowByPath(targetPath) || null;
    }
    if (!target) {
      const reason = syncError
        ? t("workflowSyncFailed", "同步工作流列表失败：{error}", { error: syncError.message || syncError })
        : t("workflowFileNotFound", "找不到工作流文件：{path}", { path: targetPath });
      state.message = workflowOpenFailure(name, reason);
      renderPanel();
      return false;
    }

    if (store.activeWorkflow?.path === target.path && target.isLoaded) {
      panelLog("info", "打开工作流：跳过（已是当前工作流）", { category, name });
      state.message = t("workflowAlreadyOpen", "「{name}」已是当前工作流", { name });
      renderPanel();
      return true;
    }

    const service = await resolveWorkflowService();
    if (service) {
      panelLog("info", "打开工作流：workflowService", { category, name });
      const opened = await service.openWorkflow(target, { initiator: "user" });
      if (opened === false) {
        state.message = workflowOpenFailure(name, t("wfServiceRejected", "workflowService 拒绝打开"));
        renderPanel();
        return false;
      }
    } else {
      panelLog("warn", "打开工作流：兼容模式（workflowService 不可用）", { category, name });
      if (typeof target.load === "function" && !target.isLoaded) {
        await target.load();
      }
      target.changeTracker?.prepareForSave?.();
      const opened = await app.loadGraphData(
        target.activeState,
        true,
        true,
        target,
        {
          checkForRerouteMigration: false,
          deferWarnings: true,
          skipAssetScans: false,
        }
      );
      if (opened === false) {
        state.message = workflowOpenFailure(name, t("wfLoadFailed", "画布加载返回失败"));
        renderPanel();
        return false;
      }
    }
    state.message = t("workflowOpened", "已打开「{name}」", { name });
    renderPanel();
    return true;
  } catch (error) {
    panelLog("error", "打开工作流异常", {
      category,
      name,
      error: String(error?.message || error),
    });
    state.message = workflowOpenFailure(name, error.message || error);
    renderPanel();
    return false;
  }
}

/* -------------------------------------------------------------- 面板渲染 */

function injectStyle() {
  if (document.getElementById("ps-v2-style")) return;
  const style = document.createElement("style");
  style.id = "ps-v2-style";
  style.textContent = `
    .side-bar-button-icon.psct-sidebar-icon,
    .psct-icon {
      display: inline-block;
      flex: 0 0 auto;
      vertical-align: middle;
      width: 1.15em;
      height: 1.15em;
      background-color: currentColor;
      -webkit-mask-image: url("${PSCT_ICON_URL}");
      -webkit-mask-size: contain;
      -webkit-mask-repeat: no-repeat;
      -webkit-mask-position: center;
      mask-image: url("${PSCT_ICON_URL}");
      mask-size: contain;
      mask-repeat: no-repeat;
      mask-position: center;
    }
    /* 插件目录的工作流 Tab 标题前加 PSCT 胶囊（当前前端 Tab id 包含工作流路径） */
    [data-psct-badge="true"] { cursor: pointer; }
    [data-testid="workflow-tab"][data-workflow-path*="Ps-Comfy-TiHeaveN-V2"]::before,
    [data-testid="workflow-tab"] button[role="tab"][id*="Ps-Comfy-TiHeaveN-V2"]::before {
      content: "PSCT";
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      height: 16px;
      margin-right: 4px;
      padding: 0 5px;
      border-radius: 4px;
      background: #1473e6;
      color: #fff;
      font-size: 9px;
      font-weight: 700;
      line-height: 1;
      letter-spacing: .3px;
      vertical-align: middle;
    }
    .ps-v2-panel { padding: 10px; font-size: 12px; color: #b7bfc9; display: flex; flex-direction: column; gap: 14px; }
    .ps-v2-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border-color, #444); }
    .ps-v2-tab { padding: 5px 8px; border: 1px solid transparent; border-bottom: none; border-radius: 6px 6px 0 0; background: transparent; color: #8f99a5; cursor: pointer; font-size: 12px; }
    .ps-v2-tab:hover { background: var(--comfy-menu-bg, #333); }
    .ps-v2-tab-active { background: var(--comfy-input-bg, #2a2a2a); border-color: var(--border-color, #444); color: #dde4ec; }
    .ps-v2-placeholder { text-align: center; padding: 24px 12px; color: var(--fg-color, #999); }
    .ps-v2-plugin-row { display: flex; gap: 10px; padding: 4px 0; font-size: 12px; align-items: baseline; }
    .ps-v2-plugin-row > span:first-child { flex: 0 0 auto; min-width: 96px; }
    .ps-v2-plugin-row > span:last-child, .ps-v2-plugin-row > a { flex: 1; min-width: 0; }
    .ps-v2-tutorial { display: flex; flex-direction: column; gap: 4px; }
    .ps-v2-log-path { margin-bottom: 10px; padding: 7px 8px; border: 1px solid var(--border-color, #444); border-radius: 4px; background: rgba(255,255,255,.02); }
    .ps-v2-log-path-label { margin-bottom: 5px; color: #8b95a1; font-size: 11px; }
    .ps-v2-log-path-row { display: flex; align-items: center; gap: 8px; }
    .ps-v2-log-path-value { flex: 1 1 auto; min-width: 0; padding: 4px 6px; border-radius: 3px; background: rgba(0,0,0,.18); color: #c6d0db; font-size: 11px; line-height: 1.4; word-break: break-all; }
    .ps-v2-log-path-row .ps-v2-btn { flex: 0 0 auto; }
    .ps-v2-log-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .ps-v2-log-files { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }
    .ps-v2-log-file { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border: 1px solid var(--border-color, #444); border-radius: 4px; cursor: pointer; }
    .ps-v2-log-file:hover { background: var(--comfy-menu-bg, #333); }
    .ps-v2-log-file-active { border-color: #1473e6; background: rgba(20, 115, 230, .15); }
    .ps-v2-log-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ps-v2-log-size { flex: 0 0 auto; color: #8b95a1; font-size: 11px; }
    .ps-v2-log-detail { margin-top: 8px; border-top: 1px solid var(--border-color, #444); padding-top: 8px; }
    .ps-v2-log-detail-title { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; font-weight: 600; color: #c6d0db; }
    .ps-v2-log-entries { display: flex; flex-direction: column; gap: 4px; max-height: 360px; overflow-y: auto; }
    .ps-v2-log-entry { padding: 4px 6px; border-left: 2px solid #666; background: rgba(255,255,255,.02); font-size: 11px; }
    .ps-v2-log-entry.ps-v2-log-warn { border-left-color: #e8a33d; }
    .ps-v2-log-entry.ps-v2-log-error { border-left-color: #e06060; }
    .ps-v2-log-head { display: flex; gap: 6px; color: #8b95a1; margin-bottom: 2px; }
    .ps-v2-log-time { flex: 0 0 auto; }
    .ps-v2-log-source { flex: 0 0 auto; }
    .ps-v2-log-level { flex: 0 0 auto; text-transform: uppercase; }
    .ps-v2-log-msg { color: #b7bfc9; word-break: break-word; }
    .ps-v2-log-data { margin: 3px 0 0; padding: 4px; background: #1b1b1b; border-radius: 3px; overflow-x: auto; font-size: 10px; color: #9aa4b0; }
    .ps-v2-collapsible { display: flex; align-items: center; justify-content: space-between; cursor: pointer; user-select: none; color: #8fb8e8; }
    .ps-v2-collapse-arrow { color: #7f9bb8; font-size: 11px; }
    .ps-v2-tutorial-body { display: flex; flex-direction: column; gap: 4px; }
    .ps-v2-tutorial-image { width: 100%; max-width: 360px; margin-top: 6px; border: 1px solid var(--border-color, #444); border-radius: 6px; }
    .ps-v2-plugin-summary { padding: 2px 0 6px; font-weight: 600; color: #c6d0db; }
    .ps-v2-client-list { display: flex; flex-direction: column; gap: 4px; margin: 4px 0; }
    .ps-v2-client-row { display: flex; align-items: flex-start; gap: 6px; padding: 6px 8px; border: 1px solid var(--border-color, #444); border-radius: 5px; }
    .ps-v2-client-row.is-offline { opacity: .5; }
    .ps-v2-client-dot { color: #4db110; font-size: 10px; line-height: 1.6; }
    .ps-v2-client-row.is-offline .ps-v2-client-dot { color: #888; }
    .ps-v2-client-main { flex: 1; min-width: 0; }
    .ps-v2-client-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ps-v2-client-meta { color: var(--fg-color, #aaa); font-size: 11px; margin-top: 2px; }
    .ps-v2-client-state { font-size: 11px; color: #4db110; }
    .ps-v2-client-row.is-offline .ps-v2-client-state { color: #888; }
    .ps-v2-row { display: flex; gap: 6px; align-items: center; }
    .ps-v2-row > select, .ps-v2-row > input { flex: 1; min-width: 0; }
    .ps-v2-btn { padding: 3px 8px; border-radius: 4px; border: 1px solid var(--border-color, #444); background: var(--comfy-input-bg, #222); color: #c0c8d1; cursor: pointer; }
    .ps-v2-btn:hover { background: var(--comfy-menu-bg, #333); }
    .ps-v2-btn[disabled] { opacity: .5; cursor: not-allowed; }
    .ps-v2-icon-btn { padding: 2px 6px; font-size: 12px; line-height: 1; min-width: 24px; }
    .ps-v2-section { border: 1px solid var(--border-color, #444); border-radius: 6px; padding: 8px; }
    .ps-v2-section-plain { border: none; border-radius: 0; padding: 0; }
    .ps-v2-current { margin: 8px 0 4px; padding: 0 2px; line-height: 1.6; min-width: 0; }
    .ps-v2-current-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .ps-v2-desc { margin-top: 3px; padding: 2px 4px; border-radius: 3px; font-size: 11px; color: #9aa4b0; cursor: text; white-space: pre-wrap; }
    .ps-v2-desc:hover { background: rgba(255,255,255,.04); }
    .ps-v2-desc-empty { color: #6f7883; font-style: italic; }
    .ps-v2-desc-input { width: 100%; box-sizing: border-box; padding: 4px 6px; border-radius: 4px; border: 1px solid #4a4a4a; background: #1e1e1e; color: #cfd6df; font-size: 11px; }
    .ps-v2-current-badge { flex: 0 0 auto; padding: 1px 7px; border-radius: 6px; background: #1473e6; color: #fff; font-size: 10px; font-weight: 700; line-height: 1.6; letter-spacing: .3px; }
    .ps-v2-current-name { flex: 1; min-width: 0; font-size: 14px; font-weight: 600; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #aab4c0; opacity: 1; }
    .ps-v2-btn-primary { background: #1473e6; border-color: #1473e6; color: #fff; font-weight: 600; }
    .ps-v2-btn-primary:hover { background: #0f63c9; }
    .ps-v2-btn-success { background: #2f8f46; border-color: #2f8f46; }
    .ps-v2-btn-success:hover { background: #277a3b; }
    .ps-v2-title { font-weight: 600; margin-bottom: 8px; line-height: 1.5; color: #c6d0db; }
    .ps-v2-section-plain .ps-v2-title { margin-bottom: 10px; }
    .ps-v2-section-plain > .ps-v2-muted { margin-top: 6px; line-height: 1.7; }
    .ps-v2-table { width: 100%; border-collapse: collapse; }
    .ps-v2-table td, .ps-v2-table th { padding: 2px 4px; text-align: left; vertical-align: top; }
    .ps-v2-table th { opacity: .7; font-weight: 500; }
    .ps-v2-warn { color: #e8a33d; }
    .ps-v2-item > span.ps-v2-missing-key-dot,
    .ps-v2-item > span.ps-v2-missing-api-dot { flex: 0 0 auto; width: auto; font-size: 10px; line-height: 1; }
    .ps-v2-item > span.ps-v2-missing-key-dot { color: #e8a33d; }
    .ps-v2-item > span.ps-v2-missing-api-dot { color: #e06060; }
    .ps-v2-error { color: #e06060; }
    .ps-v2-ok { color: #6cbf5f; }
    .ps-v2-muted { color: #8b95a1; opacity: 1; }
    .ps-v2-save-result { margin-top: 2px; font-size: 11px; line-height: 15px; white-space: normal; word-break: break-all; }
    .ps-v2-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ps-v2-item {
      color: #b8c2cc;
      display: flex;
      gap: 6px;
      align-items: center;
      padding: 4px 6px;
      border-radius: 4px;
      background: var(--comfy-input-bg, #2a2a2a);
      border: 1px solid var(--border-color, #444);
    }
    .ps-v2-item-active {
      background: rgba(20, 115, 230, .22);
      border-color: #1473e6;
      border-left: 3px solid #1473e6;
      padding-left: 6px;
      font-weight: 700;
    }
    .ps-v2-item > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ps-v2-item { cursor: pointer; }
    .ps-v2-drag-handle { cursor: grab; }
    .ps-v2-drag-handle:active { cursor: grabbing; }
    .ps-v2-item.ps-v2-dragging { opacity: .45; }
    .ps-v2-param-list { display: flex; flex-direction: column; gap: 6px; }
    .ps-v2-param-card { flex: 0 0 auto; border: 1px solid var(--border-color, #444); border-radius: 6px; background: var(--comfy-input-bg, #242424); overflow: hidden; }
    .ps-v2-param-card-clickable { transition: background .12s ease, transform .08s ease; }
    .ps-v2-param-card-clickable:hover { background: rgba(78, 161, 255, .12); }
    .ps-v2-param-card-clickable:active { transform: translateY(1px); }
    .ps-v2-param-card-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; }
    .ps-v2-param-handle { cursor: grab; color: #777; user-select: none; font-size: 12px; }
    .ps-v2-param-title { flex: 1 1 auto; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #c3ccd6; }
    .ps-v2-param-sort { display: flex; gap: 4px; align-items: center; }
    .ps-v2-drag-handle { cursor: grab; color: #777; user-select: none; margin-right: 2px; }
    .ps-v2-item > span.ps-v2-drag-handle { flex: 0 0 auto; overflow: visible; }
    .ps-v2-param-rows { padding: 0 8px 6px; }
    .ps-v2-param-row { display: flex; gap: 8px; padding: 2px 0; font-size: 11px; }
    .ps-v2-param-row > span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #aeb8c3; }
    .ps-v2-param-type { color: #7d8793; opacity: 1; }
    .ps-v2-param-card.ps-v2-dragging { opacity: .45; }
    .ps-v2-param-card[draggable="true"] { cursor: grab; }
    .ps-v2-item, .ps-v2-param-card { position: relative; }
    .ps-v2-drop-before::before, .ps-v2-drop-after::after {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      height: 0;
      border-top: 2px dashed #4ea1ff;
      pointer-events: none;
    }
    .ps-v2-drop-before::before { top: 0; }
    .ps-v2-drop-after::after { bottom: 0; }
    .ps-v2-item.ps-v2-dragging { opacity: .45; }
  `;
  document.head.appendChild(style);
}

function render(container) {
  container.innerHTML = "";
  container.appendChild(
    h("div", { class: "ps-v2-panel" }, [
      renderHeader(),
      renderTabs(),
      ...renderActiveTab(),
      h("div", { class: "ps-v2-muted" }, state.message || ""),
      renderSaveResult(),
    ])
  );
  if (state.scrollActivePending) {
    state.scrollActivePending = false;
    const active = typeof container.querySelector === "function"
      ? container.querySelector(".ps-v2-item-active")
      : null;
    active?.scrollIntoView?.({ block: "nearest" });
  }
}

/** 当前打开的工作流信息：名称 / 所在分类 / 是否能直接导出 */
function currentWorkflowInfo() {
  let path = "";
  let name = "";
  try {
    const active = app.extensionManager?.workflow?.activeWorkflow;
    path = String(active?.path || "");
    name = String(active?.name || "");
  } catch (error) {
    /* 老前端拿不到 activeWorkflow */
  }
  const parsed = path ? parseWorkflowPath(path) : null;
  const fileName = path ? String(path).split("/").pop().replace(/\.json$/i, "") : "";
  const title = (parsed ? parsed.name : name || fileName || "").trim();
  const exportedGroup = parsed ? parsed.category : title ? exportedGroups(title)[0] || null : null;
  return {
    path,
    parsed,
    title: title || t("descriptionEmpty", "（未保存的工作流）"),
    category: parsed ? parsed.category : "",
    exportedGroup,
    inPlugin: Boolean(parsed),
    ready: Boolean(title),
  };
}

function renderCurrentWorkflow() {
  const info = currentWorkflowInfo();
  return h("div", { class: "ps-v2-current" }, [
    h("div", { class: "ps-v2-current-line" }, [
      info.inPlugin ? h("span", { class: "ps-v2-current-badge" }, "PSCT") : null,
      h("div", { class: "ps-v2-current-name", title: info.path || info.title }, info.title),
    ]),
    state.descriptionEditing
      ? h("input", {
          class: "ps-v2-desc-input",
          value: state.workflowDescription,
          placeholder: t("descriptionPlaceholder", "可在此描述工作流(可选)"),
          autofocus: "autofocus",
          oninput: (event) => {
            state.workflowDescription = event.target.value;
          },
          onblur: (event) => {
            state.workflowDescription = String(event.target.value || "").trim();
            state.descriptionEditing = false;
            renderPanel();
          },
          onkeydown: (event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.target.blur();
            }
            if (event.key === "Escape") {
              state.descriptionEditing = false;
              renderPanel();
            }
          },
        })
      : h(
          "div",
          {
            class: state.workflowDescription
              ? "ps-v2-desc"
              : "ps-v2-desc ps-v2-desc-empty",
            title: t("editDescription", "点击编辑工作流描述"),
            onclick: () => {
              state.descriptionEditing = true;
              renderPanel();
              requestAnimationFrame(() => {
                document.querySelector(".ps-v2-desc-input")?.focus();
              });
            },
          },
          state.workflowDescription || t("descriptionPlaceholder", "可在此描述工作流(可选)")
        ),
  ]);
}

/** 旧版标题：#01 提示词 [Text] / main */
function parseLegacyTitle(title) {
  const value = String(title || "").trim();
  if (!value) return null;
  if (value.toLowerCase() === "main") {
    return { kind: "main", base: "", params: [] };
  }
  const match = value.match(/^#\s*(?:(\d+)\s*)?(.*?)(?:\s*\[([^\]]*)\])?\s*$/);
  if (!match) return null;
  const base = String(match[2] || "").trim();
  const params = String(match[3] || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return { kind: "numbered", number: match[1] ? Number(match[1]) : null, base, params };
}

/** 节点原生标题：优先节点定义标题，其次内置中文名 */
function defaultNodeTitle(node) {
  const type = String(node?.type || node?.comfyClass || "");
  if (frontendLocale().startsWith("zh") && ZH_NODE_TITLES[type]) return ZH_NODE_TITLES[type];
  const registered = globalThis.LiteGraph?.registered_node_types?.[type];
  const registeredTitle = String(registered?.title || "").trim();
  if (registeredTitle && registeredTitle !== type) return registeredTitle;
  const constructorTitle = String(node?.constructor?.title || "").trim();
  if (constructorTitle && constructorTitle !== type) return constructorTitle;
  return type || t("node", "节点");
}

/** 旧参数名可能写中文标签，转成控件真实 name */
function resolveLegacyParamNames(node, rawParams) {
  const widgets = (node?.widgets || []).filter((widget) => widget && widget.name);
  const resolved = [];
  for (const raw of rawParams || []) {
    const wanted = String(raw || "").trim().toLowerCase();
    if (!wanted) continue;
    const widget = widgets.find(
      (item) =>
        String(item.name || "").trim().toLowerCase() === wanted ||
        String(item.label || "").trim().toLowerCase() === wanted
    );
    const name = widget ? String(widget.name) : String(raw).trim();
    if (name && !resolved.includes(name)) resolved.push(name);
  }
  return resolved;
}

/** 判断当前文件是否是“旧版工作流”：旧版目录或旧版标题标记 */
function isLegacyWorkflow(info) {
  const path = String(info?.path || "").replace(/\\/g, "/");
  if (!path) return false;
  const hasLegacyTitles = nodeList().some((node) => Boolean(parseLegacyTitle(node.title)));
  if (hasLegacyTitles) return true;
  if (path.startsWith(WORKFLOW_ROOT_PREFIX)) return false;
  return /(^|\/)Ps-Comfy-TiHeaveN\//.test(path);
}

function cleanLegacyWorkflowName(name) {
  return String(name || "")
    .replace(/^#\s*\d*\s*/, "")
    .replace(/^\d{2}\s*/, "")
    .replace(/^api[_\s-]+/i, "")
    .replace(/\s*\[[^\]]*\]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 把旧版标题里的开放参数迁移到 properties.psct */
function convertLegacyWorkflow() {
  const info = currentWorkflowInfo();
  if (!isLegacyWorkflow(info)) {
    state.message = t("legacyNotFormat", "当前工作流不是旧版格式");
    renderPanel();
    return;
  }

  let convertedNodes = 0;
  let convertedParams = 0;
  for (const node of nodeList()) {
    const legacy = parseLegacyTitle(node.title);
    if (!legacy) continue;
    if (!node.properties) node.properties = {};

    if (legacy.kind === "main") {
      node.properties.psct = { main: true, exposed: false, params: [], version: 1 };
      node.title = defaultNodeTitle(node);
      convertedNodes += 1;
      continue;
    }

    node.title = legacy.base || defaultNodeTitle(node);
    let params = [];
    if (legacy.params.length) {
      params = resolveLegacyParamNames(node, legacy.params);
    } else {
      params = widgetEntries(node).map((entry) => entry.name);
    }
    if (params.length) {
      node.properties.psct = { exposed: true, params, version: 1 };
      convertedParams += params.length;
    }
    convertedNodes += 1;
  }

  if (!convertedNodes) {
    state.message = t("legacyNoTitles", "没有找到可转换的旧版标题");
    renderPanel();
    return;
  }

  state.legacyConvertedPath = info.path;
  state.forceActions = true;
  state.message = info.inPlugin
    ? t("legacyConvertedInPlugin", "已转换 {nodes} 个旧版节点、{params} 个开放参数；请在下方点击「更新到PS插件端」更新当前工作流", { nodes: convertedNodes, params: convertedParams })
    : t("legacyConvertedSaved", "已转换 {nodes} 个旧版节点、{params} 个开放参数；请在下方保存到新版目录", { nodes: convertedNodes, params: convertedParams });
  markGraphChanged();
  renderPanel();
}

function renderLegacyWorkflowSection() {
  const info = currentWorkflowInfo();
  if (!isLegacyWorkflow(info)) return null;

  const remainingLegacyTitles = nodeList().some((node) => Boolean(parseLegacyTitle(node.title)));
  const converted = state.legacyConvertedPath === info.path && !remainingLegacyTitles;
  const inPlugin = Boolean(info.inPlugin);
  const suggestedName = cleanLegacyWorkflowName(info.title);
  const nameHint = inPlugin
    ? t("legacyInPluginHint", "当前文件已在新版目录，更新时会提示修改旧文件名。")
    : suggestedName && suggestedName !== info.title
      ? t("legacySuggestedName", "参考文件名：{name}", { name: suggestedName })
      : t("legacyNameHint", "保存前请手动把工作流文件名改成不带排序和中括号描述的名称。");

  return h("div", { class: "ps-v2-section" }, [
    h("div", { class: "ps-v2-title" }, t("legacyTitle", "旧版工作流")),
    h(
      "div",
      { class: "ps-v2-muted", style: { lineHeight: "1.6", marginBottom: "6px" } },
      t("legacyIntro", "检测到当前文件是旧版工作流。旧版通过修改节点标题来标记开放参数：标题以 # 开头即可（如 #00、#01、# 标题），中括号列出参数时只开放这些参数，没有中括号时开放该节点的全部参数；main 是起点。新版不需要修改节点标题，开放参数会记录在节点属性中。")
    ),
    h(
      "div",
      { class: "ps-v2-muted", style: { lineHeight: "1.6", marginBottom: "8px" } },
      t("legacyConvertHint", "一键转换会移除标题里的 #序号/# 和 [参数]，把参数写入新版开放参数；main 节点会恢复为原节点标题（如“加载图像”）。")
    ),
    h(
      "button",
      {
        class: "ps-v2-btn ps-v2-btn-primary",
        disabled: converted ? "disabled" : undefined,
        onclick: () => convertLegacyWorkflow(),
      },
      converted ? t("legacyConverted", "已转换为新版") : t("legacyConvert", "一键转换为新版")
    ),
    h(
      "div",
      {
        class: converted ? "ps-v2-ok" : "ps-v2-muted",
        style: { marginTop: "8px", lineHeight: "1.6" },
      },
      inPlugin
        ? converted
          ? t("legacyDoneUpdate", "转换完成。请在下方点击「更新到PS插件端」更新当前工作流；已是打开状态，不需要重新打开。")
          : t("legacyDoneUpdate2", "转换后请在下方点击「更新到PS插件端」更新当前工作流，不需要重新打开。")
        : converted
          ? t("legacyDoneSave", "转换完成。请在下方点击「保存到PS插件端」保存到新版目录；保存前请手动把文件名改为去掉 #序号 和 [描述] 的名称。{hint}", { hint: nameHint })
          : t("legacyDoneSave2", "转换后请在下方点击「保存到PS插件端」保存到新版目录。文件名需要手动修改：{hint}", { hint: nameHint })
    ),
  ]);
}

async function refreshPluginStatus() {
  if (state.pluginLoading) return;
  state.pluginLoading = true;
  renderPanel();
  try {
    state.pluginStatus = await request("/plugin");
  } catch (error) {
    state.pluginStatus = { error: error.message || String(error) };
  } finally {
    state.pluginLoading = false;
    renderPanel();
  }
}

function formatStatusTime(value) {
  if (!value) return "—";
  try {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toLocaleString();
  } catch (error) {
    /* ignore */
  }
  return String(value);
}

function renderPluginStatus() {
  const status = state.pluginStatus;
  const rows = [];
  if (state.pluginLoading && !status) {
    rows.push(h("div", { class: "ps-v2-muted" }, t("pluginLoading", "正在读取 PS 插件状态…")));
    return h("div", { class: "ps-v2-section" }, [
      h("div", { class: "ps-v2-title" }, t("tabPhotoshop", "Photoshop插件")),
      ...rows,
    ]);
  }
  if (!status || status.error) {
    rows.push(
      h(
        "div",
        { class: "ps-v2-muted" },
        status?.error
          ? `${t("pluginError", "读取失败")}：${status.error}`
          : t("pluginNoReport", "尚未检测到 PS 插件端上报（旧版插件不会上报）")
      )
    );
    return h("div", { class: "ps-v2-section" }, [
      h("div", { class: "ps-v2-title" }, t("tabPhotoshop", "Photoshop插件")),
      ...rows,
    ]);
  }

  const clients = Array.isArray(status.clients) ? status.clients : [];
  if (clients.length) {
    rows.push(
      h(
        "div",
        { class: "ps-v2-plugin-summary" },
        `${t("pluginOnline", "在线")} ${status.onlineCount || 0} / ${t("pluginTotal", "共")} ${
          status.totalCount || clients.length
        }`
      )
    );
    const versionText = Object.entries(status.versions || {})
      .map(([version, count]) => `${version} ×${count}`)
      .join("，");
    if (versionText) {
      rows.push(
        h("div", { class: "ps-v2-plugin-row" }, [
          h("span", { class: "ps-v2-muted" }, t("pluginVersions", "版本分布")),
          h("span", {}, versionText),
        ])
      );
    }

    const list = clients.map((client) => {
      const online = Boolean(client.online);
      const outdated =
        Boolean(client.version) &&
        Boolean(status.latestVersion) &&
        client.version !== status.latestVersion;
      return h(
        "div",
        { class: online ? "ps-v2-client-row" : "ps-v2-client-row is-offline" },
        [
          h("span", { class: "ps-v2-client-dot" }, online ? "●" : "○"),
          h("div", { class: "ps-v2-client-main" }, [
            h(
              "div",
              { class: "ps-v2-client-name" },
              client.hostname || t("pluginUnknownDevice", "未知设备")
            ),
            h(
              "div",
              { class: "ps-v2-client-meta" },
              [
                client.version || t("pluginUnknown", "未知"),
                client.user,
                client.ip,
                client.platform,
                client.hostVersion ? `PS ${client.hostVersion}` : "",
                client.lastRun
                  ? `${t("pluginLastRunShort", "最近运行")} ${formatStatusTime(client.lastRun)}`
                  : t("pluginNoRun", "未运行"),
                outdated ? `⚠ ${t("pluginOutdated", "可升级")}` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            ),
          ]),
          h(
            "span",
            { class: "ps-v2-client-state" },
            online ? t("pluginClientOnline", "在线") : t("pluginClientOffline", "离线")
          ),
        ]
      );
    });
    rows.push(h("div", { class: "ps-v2-client-list" }, list));
  } else {
    rows.push(
      h("div", { class: "ps-v2-muted" }, t("pluginNoReport", "尚未检测到 PS 插件端上报（旧版插件不会上报）"))
    );
  }

  const linkRow = (label, fallback, url) =>
    h("div", { class: "ps-v2-plugin-row" }, [
      h("span", { class: "ps-v2-muted" }, t(label, fallback)),
      h(
        "a",
        {
          href: url || "#",
          target: "_blank",
          rel: "noreferrer",
          style: { color: "#4ea1ff", wordBreak: "break-all" },
        },
        url || "—"
      ),
    ]);

  rows.push(
    linkRow("pluginDownload", "GitHub 下载地址", status.downloadUrl),
    linkRow("pluginWebsiteDownload", "官网下载地址", status.websiteDownloadUrl),
    linkRow("pluginWebsite", "官网首页", status.websiteUrl),
    linkRow("pluginGithub", "GitHub 项目地址", status.githubUrl)
  );
  return h("div", { class: "ps-v2-section" }, [
    h("div", { class: "ps-v2-title" }, t("tabPhotoshop", "Photoshop插件")),
    ...rows,
  ]);
}

function formatLogSize(value) {
  const size = Number(value) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

async function refreshLogs() {
  state.logLoading = true;
  state.logError = "";
  renderPanel();
  try {
    const data = await request("/logs");
    state.logFiles = Array.isArray(data.files) ? data.files : [];
    state.logPath = String(data.path || "");
    state.logTotalSize = Number(data.totalSize) || 0;
    if (state.logSelected && !state.logFiles.some((file) => file.name === state.logSelected)) {
      state.logSelected = "";
      state.logEntries = [];
    }
    if (state.logSelected) {
      await loadLogFile(state.logSelected, false);
    }
  } catch (error) {
    state.logError = error.message || String(error);
  } finally {
    state.logLoading = false;
    renderPanel();
  }
}

async function copyLogPath() {
  const path = state.logPath;
  if (!path) return;
  try {
    await navigator.clipboard.writeText(path);
    showFrontendToast("success", t("logsCopied", "已复制日志路径"));
    return;
  } catch (error) {
    /* 继续尝试兼容方案 */
  }
  try {
    const area = document.createElement("textarea");
    area.value = path;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
    showFrontendToast("success", t("logsCopied", "已复制日志路径"));
  } catch (error) {
    showFrontendToast("error", t("logsCopyFailed", "复制日志路径失败"));
  }
}

async function loadLogFile(name, rerender = true) {
  state.logSelected = name;
  state.logLoading = true;
  state.logError = "";
  if (rerender) renderPanel();
  try {
    const data = await request(
      `/logs/file?name=${encodeURIComponent(name)}&limit=3000`
    );
    state.logEntries = Array.isArray(data.entries) ? data.entries : [];
    state.logTruncated = Boolean(data.truncated);
  } catch (error) {
    state.logEntries = [];
    state.logError = error.message || String(error);
  } finally {
    state.logLoading = false;
    renderPanel();
  }
}

async function deleteLogFile(name) {
  const confirmed = await openConfirmDialog({
    id: "psct-delete-log-dialog",
    title: t("logsDeleteTitle", "删除日志"),
    message: t("logsDeleteConfirm", `确定删除日志文件「${name}」？`).replace("{name}", name),
    confirmText: t("delete", "删除"),
    danger: true,
  });
  if (!confirmed) return;
  try {
    await request("/logs/delete", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    if (state.logSelected === name) {
      state.logSelected = "";
      state.logEntries = [];
    }
    await refreshLogs();
  } catch (error) {
    state.logError = error.message || String(error);
    renderPanel();
  }
}

async function clearAllLogs() {
  const message = t(
    "logsClearConfirm",
    `确定清空全部日志？共 ${state.logFiles.length} 个文件，${formatLogSize(state.logTotalSize)}，此操作不可恢复。`
  )
    .replace("{count}", String(state.logFiles.length))
    .replace("{size}", formatLogSize(state.logTotalSize));
  const confirmed = await openConfirmDialog({
    id: "psct-clear-logs-dialog",
    title: t("logsClearTitle", "清空日志"),
    message,
    confirmText: t("logsClearAction", "清空"),
    danger: true,
  });
  if (!confirmed) return;
  try {
    await request("/logs/clear", {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    state.logSelected = "";
    state.logEntries = [];
    await refreshLogs();
  } catch (error) {
    state.logError = error.message || String(error);
    renderPanel();
  }
}

function renderLogs() {
  const rows = state.logFiles.map((file) => {
    const active = file.name === state.logSelected;
    return h(
      "div",
      {
        class: active ? "ps-v2-log-file ps-v2-log-file-active" : "ps-v2-log-file",
        onclick: () => loadLogFile(file.name),
      },
      [
        h("span", { class: "ps-v2-log-name", title: file.name }, file.name),
        h("span", { class: "ps-v2-log-size" }, formatLogSize(file.size)),
        h(
          "button",
          {
            class: "ps-v2-btn ps-v2-icon-btn",
            title: t("logsDelete", "删除"),
            onclick: (event) => {
              event.stopPropagation();
              deleteLogFile(file.name);
            },
          },
          "✕"
        ),
      ]
    );
  });

  const entries = state.logEntries.map((entry) => {
    if (entry.raw) {
      return h("div", { class: "ps-v2-log-entry" }, [
        h("div", { class: "ps-v2-log-msg" }, entry.raw),
      ]);
    }
    const level = String(entry.level || "info").toLowerCase();
    return h("div", { class: `ps-v2-log-entry ps-v2-log-${level}` }, [
      h("div", { class: "ps-v2-log-head" }, [
        h("span", { class: "ps-v2-log-time" }, entry.t || ""),
        h("span", { class: "ps-v2-log-source" }, entry.source || ""),
        h("span", { class: "ps-v2-log-level" }, level),
      ]),
      h("div", { class: "ps-v2-log-msg" }, entry.msg || ""),
      entry.data
        ? h("pre", { class: "ps-v2-log-data" }, JSON.stringify(entry.data, null, 2))
        : null,
    ]);
  });

  return h("div", { class: "ps-v2-section" }, [
    h("div", { class: "ps-v2-log-path" }, [
      h("div", { class: "ps-v2-log-path-label" }, t("logsPath", "日志保存位置")),
      h("div", { class: "ps-v2-log-path-row" }, [
        h("code", {
          class: "ps-v2-log-path-value",
          title: state.logPath || "",
        }, state.logPath || "—"),
        h("button", {
          class: "ps-v2-btn",
          disabled: state.logPath ? undefined : "disabled",
          onclick: copyLogPath,
        }, t("logsCopyPath", "复制路径")),
      ]),
    ]),
    h("div", { class: "ps-v2-log-header" }, [
      h(
        "div",
        { class: "ps-v2-title", style: { marginBottom: "0" } },
        `${t("logsTitle", "日志文件")} · ${t("logsTotal", "占用空间")} ${formatLogSize(state.logTotalSize)}`
      ),
      h(
        "button",
        {
          class: "ps-v2-btn",
          disabled: state.logFiles.length ? undefined : "disabled",
          onclick: clearAllLogs,
        },
        t("logsClear", "清空全部日志")
      ),
    ]),
    state.logLoading
      ? h("div", { class: "ps-v2-muted" }, t("logsLoading", "加载中…"))
      : null,
    state.logError ? h("div", { class: "ps-v2-error" }, state.logError) : null,
    state.logFiles.length
      ? h("div", { class: "ps-v2-log-files" }, rows)
      : h("div", { class: "ps-v2-muted" }, t("logsEmpty", "没有日志文件")),
    state.logSelected
      ? h("div", { class: "ps-v2-log-detail" }, [
          h("div", { class: "ps-v2-log-detail-title" }, [
            h("span", {}, `${state.logSelected} · ${state.logEntries.length} ${t("logsEntries", "条记录")}`),
            state.logTruncated
              ? h("span", { class: "ps-v2-muted" }, t("logsTruncated", "（仅显示最近 3000 条）"))
              : null,
          ]),
          entries.length
            ? h("div", { class: "ps-v2-log-entries" }, entries)
            : h("div", { class: "ps-v2-muted" }, t("logsSelectHint", "点击上方日志文件查看内容")),
        ])
      : h("div", { class: "ps-v2-muted" }, t("logsSelectHint", "点击上方日志文件查看内容")),
  ]);
}

function renderTabs() {
  const tabs = [
    ["workflow", t("tabWorkflow", "当前工作流")],
    ["groups", t("tabGroups", "分组&工作流")],
    ["photoshop", t("tabPhotoshop", "Photoshop插件")],
    ["logs", t("tabLogs", "日志")],
  ];
  return h(
    "div",
    { class: "ps-v2-tabs", role: "tablist" },
    tabs.map(([id, label]) =>
      h(
        "button",
        {
          class: state.activeTab === id ? "ps-v2-tab ps-v2-tab-active" : "ps-v2-tab",
          role: "tab",
          "aria-selected": state.activeTab === id ? "true" : "false",
          onclick: () => {
            state.activeTab = id;
            renderPanel();
            if (id === "photoshop") refreshPluginStatus();
            if (id === "logs") refreshLogs();
          },
        },
        label
      )
    )
  );
}

function renderActiveTab() {
  if (state.activeTab === "groups") {
    return [renderCategories(), renderWorkflowList()];
  }
  if (state.activeTab === "photoshop") {
    return [renderPluginStatus()];
  }
  if (state.activeTab === "logs") {
    return [renderLogs()];
  }
  return [renderCurrentWorkflow(), renderLegacyWorkflowSection(), renderPreview(), renderActions(), renderTutorial()].filter(Boolean);
}

function renderHeader() {
  return h("div", {}, [
    h("div", { class: "ps-v2-row" }, [
      h(
        "span",
        {
          class: "ps-v2-title-wrap",
          style: { display: "flex", alignItems: "center", gap: "4px", minWidth: "0" },
        },
        [
          h("i", { class: "psct-icon", "aria-hidden": "true", style: { width: "1.3em", height: "1.3em" } }),
          h("span", { class: "ps-v2-title", style: { marginBottom: "0" } }, t("title", "Ps-Comfy-TiHeaveN V2")),
        ]
      ),
      h("span", { class: "ps-v2-muted", style: { marginLeft: "auto" } }, state.info ? `v${state.info.node}` : ""),
      h("button", { class: "ps-v2-btn", onclick: () => refresh(true) }, t("refresh", "刷新")),
    ]),
  ]);
}

function renderCategories() {
  const select = h(
    "select",
    {
      onchange: (event) => {
        state.category = event.target.value;
        refresh(false);
      },
    },
    state.categories.map((category) =>
      h("option", { value: category.name, selected: category.name === state.category ? "selected" : undefined }, categoryDisplayName(category.name))
    )
  );

  const index = state.categories.findIndex((item) => item.name === state.category);
  const canMoveUp = state.category !== "默认" && index > 1;
  const canMoveDown = state.category !== "默认" && index > 0 && index < state.categories.length - 1;

  return h("div", { class: "ps-v2-section" }, [
    h("div", { class: "ps-v2-title" }, t("category", "分组")),
    h("div", { class: "ps-v2-row", style: { flexWrap: "wrap" } }, [
      select,
      h(
        "button",
        {
          class: "ps-v2-btn ps-v2-icon-btn",
          title: t("categoryUp", "分组上移"),
          disabled: canMoveUp ? undefined : "disabled",
          onclick: () => moveCategory("up"),
        },
        "↑"
      ),
      h(
        "button",
        {
          class: "ps-v2-btn ps-v2-icon-btn",
          title: t("categoryDown", "分组下移"),
          disabled: canMoveDown ? undefined : "disabled",
          onclick: () => moveCategory("down"),
        },
        "↓"
      ),
      h(
        "button",
        {
          class: "ps-v2-btn ps-v2-icon-btn",
          title: t("categoryDragOrder", "拖拽调整分组顺序"),
          disabled: state.categories.length <= 2 ? "disabled" : undefined,
          onclick: openCategoryOrderDialog,
        },
        "⇅"
      ),
      h("button", { class: "ps-v2-btn", onclick: createCategory }, t("newCategory", "新建分组")),
      h("button", { class: "ps-v2-btn", onclick: renameCategory }, t("renameCategory", "重命名分组")),
      h("button", { class: "ps-v2-btn", onclick: deleteCategory }, t("deleteCategory", "删除分组")),
    ]),
  ]);
}

function renderWorkflowList() {
  const current = state.categories.find((item) => item.name === state.category);
  const workflows = current ? current.workflows : [];
  const rows = workflows.length
    ? workflows.map((workflow) => {
        const active = isActiveWorkflow(state.category, workflow.name);
        const workflowOpen = isWorkflowEntryOpen(state.category, workflow.name);
        const rowIndex = workflows.indexOf(workflow);
        return h(
          "div",
          {
            class: active ? "ps-v2-item ps-v2-item-active" : "ps-v2-item",
            title: active
              ? t("currentWorkflowOpenTip", "当前正在编辑的工作流，单击打开")
              : t("workflowOpenTip", "单击打开；拖动标题前的图标调整顺序"),
            onclick: (event) => {
              if (event.target?.closest?.(".ps-v2-drag-handle")) return;
              if (event.target?.closest?.("button")) return;
              openPluginWorkflow(state.category, workflow.name);
            },
            ondragover: (event) => {
              if (!dragWorkflow || dragWorkflow.category !== state.category) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              const before = event.clientY < rect.top + rect.height / 2;
              workflowDropIndex = rowIndex + (before ? 0 : 1);
              markDropIndicator(event.currentTarget, before);
            },
            ondrop: (event) => {
              event.preventDefault();
              event.stopPropagation();
              const source = dragWorkflow;
              const insertAt = workflowDropIndex;
              clearDropIndicator();
              dragWorkflow = null;
              if (!source || source.category !== state.category) return;
              applyWorkflowDrop(source.name, insertAt, workflows.map((item) => item.name));
            },
          },
          [
            h(
              "span",
              {
                class: "ps-v2-drag-handle",
                title: t("workflowDragOrder", "拖动排序"),
                draggable: "true",
                onclick: (event) => event.stopPropagation(),
                ondragstart: (event) => {
                  dragWorkflow = { category: state.category, name: workflow.name };
                  const row = event.currentTarget?.closest?.(".ps-v2-item");
                  row?.classList?.add("ps-v2-dragging");
                  event.dataTransfer?.setData("text/plain", workflow.name);
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
                },
                ondragend: (event) => {
                  const row = event.currentTarget?.closest?.(".ps-v2-item");
                  row?.classList?.remove("ps-v2-dragging");
                  dragWorkflow = null;
                  clearDropIndicator();
                },
              },
              "⋮⋮"
            ),
            !workflow.hasApi
              ? h(
                  "span",
                  {
                    class: "ps-v2-missing-api-dot",
                    title: t(
                      "workflowNeedsExport",
                      "此工作流缺少 Photoshop 插件端 api，请打开工作流后重新保存一次（可使用 Ctrl+S）"
                    ),
                  },
                  "●"
                )
              : null,
            workflow.hasApi && !workflow.hasKey
              ? h(
                  "span",
                  {
                    class: "ps-v2-missing-key-dot",
                    title: t(
                      "workflowNeedsResave",
                      "此工作流由旧版 PSCT 保存，请打开工作流并重新保存以启用最新功能"
                    ),
                  },
                  "●"
                )
              : null,
            h("span", { title: workflow.tip || "" }, workflow.displayName),
            workflow.stale ? h("span", { class: "ps-v2-warn", title: t("stale", "") }, "●") : null,
            h(
              "button",
              {
                class: "ps-v2-btn ps-v2-icon-btn",
                title: t("copyWorkflow", "复制工作流"),
                onclick: (event) => {
                  event.stopPropagation();
                  openCopyWorkflowDialog(state.category, workflow.name);
                },
              },
              "⧉"
            ),
            h(
              "button",
              {
                class: "ps-v2-btn ps-v2-icon-btn",
                title: workflowOpen ? t("workflowOpenFirst", "请先关闭该工作流") : t("renameWorkflow", "重命名工作流"),
                disabled: workflowOpen ? "disabled" : undefined,
                onclick: (event) => {
                  event.stopPropagation();
                  renameWorkflowEntry(state.category, workflow.name);
                },
              },
              "✎"
            ),
            h(
              "button",
              {
                class: "ps-v2-btn ps-v2-icon-btn",
                title: workflowOpen ? t("workflowOpenFirst", "请先关闭该工作流") : t("deleteWorkflow", "删除工作流"),
                disabled: workflowOpen ? "disabled" : undefined,
                onclick: (event) => {
                  event.stopPropagation();
                  deleteWorkflowEntry(state.category, workflow.name);
                },
              },
              t("deleteShort", "删")
            ),
            h(
              "button",
              {
                class: "ps-v2-btn ps-v2-icon-btn",
                title: workflowOpen ? t("workflowOpenFirst", "请先关闭该工作流") : t("moveToOtherGroup", "移动到其它分组"),
                disabled: workflowOpen ? "disabled" : undefined,
                onclick: (event) => {
                  event.stopPropagation();
                  moveWorkflowEntry(state.category, workflow.name);
                },
              },
              "⇄"
            ),
            h(
              "button",
              {
                class: "ps-v2-btn ps-v2-icon-btn",
                title: t("workflowUp", "工作流上移"),
                disabled: rowIndex > 0 ? undefined : "disabled",
                onclick: (event) => {
                  event.stopPropagation();
                  moveWorkflow(workflow.name, "up");
                },
              },
              "↑"
            ),
            h(
              "button",
              {
                class: "ps-v2-btn ps-v2-icon-btn",
                title: t("workflowDown", "工作流下移"),
                disabled: rowIndex < workflows.length - 1 ? undefined : "disabled",
                onclick: (event) => {
                  event.stopPropagation();
                  moveWorkflow(workflow.name, "down");
                },
              },
              "↓"
            ),
          ]
        );
      })
    : [h("div", { class: "ps-v2-muted" }, "—")];

  return h("div", { class: "ps-v2-section" }, [
    h("div", { class: "ps-v2-title" }, t("workflowList", "此分组下的工作流(用于Photoshop插件调用)")),
    h(
      "div",
      {
        class: "ps-v2-list",
        ondragover: (event) => {
          if (!dragWorkflow || dragWorkflow.category !== state.category) return;
          event.preventDefault();
          const rows = Array.from(event.currentTarget.querySelectorAll(".ps-v2-item"));
          if (!rows.length) {
            workflowDropIndex = 0;
            clearDropIndicator();
            return;
          }
          const y = event.clientY;
          const firstRect = rows[0].getBoundingClientRect();
          const lastRect = rows[rows.length - 1].getBoundingClientRect();
          if (y <= firstRect.top) {
            workflowDropIndex = 0;
            markDropIndicator(rows[0], true);
            return;
          }
          if (y >= lastRect.bottom) {
            workflowDropIndex = rows.length;
            markDropIndicator(rows[rows.length - 1], false);
            return;
          }
          let bestIndex = 0;
          let bestDistance = Number.POSITIVE_INFINITY;
          rows.forEach((row, index) => {
            const rect = row.getBoundingClientRect();
            const distance = Math.abs(y - (rect.top + rect.bottom) / 2);
            if (distance < bestDistance) {
              bestDistance = distance;
              bestIndex = index;
            }
          });
          const bestRect = rows[bestIndex].getBoundingClientRect();
          const before = y < bestRect.top + bestRect.height / 2;
          workflowDropIndex = bestIndex + (before ? 0 : 1);
          markDropIndicator(rows[bestIndex], before);
        },
        ondrop: (event) => {
          const source = dragWorkflow;
          const insertAt = workflowDropIndex;
          clearDropIndicator();
          dragWorkflow = null;
          if (!source || source.category !== state.category) return;
          event.preventDefault();
          applyWorkflowDrop(source.name, insertAt, workflows.map((item) => item.name));
        },
      },
      rows
    ),
  ]);
}

/** 点击列表里的工作流：先保存当前改动，再打开目标 */
/** 参数名显示：有中文标签时显示“中文/英文原名”，否则只显示原名 */
function displayParamLabel(item) {
  const key = String(item.key || "");
  const label = String(item.label || key);
  if (!key || label === key) return label;
  if (frontendLocale().startsWith("en")) return label;
  return `${label}/${key}`;
}

function focusNodeById(nodeId) {
  // 子图参数导出的是执行 ID（169:168），画布上只有外层节点 169
  const id = String(nodeId);
  const hostId = id.includes(":") ? id.split(":")[0] : id;
  const graph = app.graph;
  const node =
    graph?.getNodeById?.(Number(hostId)) ||
    graph?.getNodeById?.(hostId) ||
    (graph?._nodes || []).find((item) => String(item.id) === hostId);
  if (!node) return null;
  try {
    if (typeof app.canvas?.setZoom === "function") app.canvas.setZoom(1);
    else if (app.canvas?.ds) app.canvas.ds.scale = 1;
    app.canvas?.selectNode?.(node, false);
    if (typeof app.canvas?.centerOnNode === "function") {
      app.canvas.centerOnNode(node);
    } else if (app.canvas) {
      const canvas = app.canvas;
      const [x, y] = node.pos || [0, 0];
      canvas.ds.offset = [
        canvas.canvas.width / 2 / canvas.ds.scale - x,
        canvas.canvas.height / 2 / canvas.ds.scale - y,
      ];
    }
    app.canvas?.setDirty?.(true, true);
  } catch (error) {
    /* ignore */
  }
  return node;
}

/** 选中节点、缩放到 100%、居中显示，并打开该节点的开放参数面板 */
function focusNodeAndOpenExpose(nodeId) {
  const node = focusNodeById(nodeId);
  if (!node) {
    state.message = t("nodeMissing", "节点不存在，可能已被删除");
    renderPanel();
    return;
  }
  const open = () => {
    focusNodeById(node.id);
    openExposeDialog([node]);
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(open);
  else open();
}

/** 参数节点上移/下移（复用工作流的 ↑/↓ 逻辑） */
function moveParamNode(nodeId, direction) {
  const { params } = collectParams();
  const ids = params.map((node) => String(node.nodeId));
  const index = ids.indexOf(String(nodeId));
  const target = index + (direction === "up" ? -1 : 1);
  if (index < 0 || target < 0 || target >= ids.length) return;
  [ids[index], ids[target]] = [ids[target], ids[index]];
  state.paramOrder = ids;
  renderPanel();
  persistParamOrder();
}

/** 按插入位置重排参数节点，并写回 .psapi */
function applyParamDrop(fromId, insertIndex, nodeIds) {
  dragParamNode = null;
  if (!fromId) return;
  const from = nodeIds.indexOf(String(fromId));
  if (from < 0) return;
  let insertAt = insertIndex === null || insertIndex === undefined ? nodeIds.length : insertIndex;
  const order = nodeIds.slice();
  order.splice(from, 1);
  if (from < insertAt) insertAt -= 1;
  order.splice(Math.max(0, Math.min(insertAt, order.length)), 0, String(fromId));
  state.paramOrder = order;
  renderPanel();
  persistParamOrder();
}

function renderTutorial() {
  const title = h(
    "div",
    {
      class: "ps-v2-title ps-v2-collapsible",
      onclick: () => {
        state.tutorialOpen = !state.tutorialOpen;
        renderPanel();
      },
    },
    [
      h("span", {}, t("tutorialTitle", "如何设置开放参数？")),
      h("span", { class: "ps-v2-collapse-arrow" }, state.tutorialOpen ? "▾" : "▸"),
    ]
  );
  const body = state.tutorialOpen
    ? h("div", { class: "ps-v2-tutorial-body" }, [
        h("div", { class: "ps-v2-muted" }, t("tutorialStep1", "1. 选中节点，点击工具条上的「PSCT开放参数」")),
        h("div", { class: "ps-v2-muted" }, t("tutorialStep2", "2. 在弹窗里勾选要开放到 Photoshop 的参数")),
        h("div", { class: "ps-v2-muted" }, t("tutorialStep3", "3. 节点会显示 PSCT 标识，保存后即可在 PS 插件中使用")),
        h("img", {
          class: "ps-v2-tutorial-image",
          src: PSCT_TUTORIAL_IMAGE,
          alt: t("tutorialImageAlt", "PSCT开放参数按钮位置"),
        }),
        h(
          "div",
          { class: "ps-v2-muted", style: { marginTop: "6px" } },
          t("tutorialDialogCaption", "在弹窗里勾选要开放到 Photoshop 的参数")
        ),
        h("img", {
          class: "ps-v2-tutorial-image",
          src: PSCT_TUTORIAL_DIALOG_IMAGE,
          alt: t("tutorialDialogAlt", "设置开放参数弹窗"),
        }),
        h(
          "div",
          { class: "ps-v2-muted", style: { marginTop: "6px" } },
          t("tutorialExposedCaption", "开放后：参数名称变蓝，节点显示 PSCT 标识")
        ),
        h("img", {
          class: "ps-v2-tutorial-image",
          src: PSCT_TUTORIAL_EXPOSED_IMAGE,
          alt: t("tutorialExposedAlt", "已开放参数的节点效果"),
        }),
      ])
    : null;
  return h("div", { class: "ps-v2-section ps-v2-tutorial" }, [title, body]);
}

function renderPinnedParamCard({ role, title, ok, missingText, okColor = "#6cbf5f", nodeId = "" }) {
  const color = ok ? okColor : "#e06060";
  const canLocate = Boolean(nodeId && graphNodeById(String(nodeId).split(":")[0]));
  return h(
    "div",
    {
      class: `ps-v2-param-card ps-v2-param-card-pinned${canLocate ? " ps-v2-param-card-clickable" : ""}`,
      title: canLocate ? t("locateNode", "点击定位节点") : "",
      style: {
        margin: "4px 0",
        borderLeft: `3px solid ${color}`,
        cursor: canLocate ? "pointer" : "default",
      },
      onclick: canLocate ? () => focusNodeById(nodeId) : undefined,
    },
    [
      h("div", { class: "ps-v2-param-card-head" }, [
        h("span", { class: "ps-v2-param-title", style: { color, fontWeight: "bold" } }, [
          h("span", { style: { opacity: "0.8", marginRight: "6px" } }, role),
          h("span", {}, title),
        ]),
        !ok
          ? h(
              "span",
              {
                style: {
                  marginLeft: "auto",
                  color: "#e06060",
                  fontSize: "11px",
                  whiteSpace: "nowrap",
                },
              },
              missingText
            )
          : null,
      ]),
    ]
  );
}

function renderPreview() {
  const { params, warnings } = collectParams();
  const nodeIds = params.map((node) => String(node.nodeId));
  const ordered = executionOrder();
  const imageNodes = ordered.filter((node) => (node.comfyClass || node.type) === "LoadImage");
  const mainImage = imageNodes.find((node) => isMainNode(node)) || imageNodes[0] || null;
  const output = findOutputNode(ordered);
  const outputNode = output ? graphNodeById(output.nodeId) : null;
  const previewNodes = ordered.filter((node) => (node.comfyClass || node.type) === "PreviewImage");
  const endNode = outputNode || previewNodes[previewNodes.length - 1] || null;
  const startTitle = String(mainImage?.title || "").trim() || t("nodeLoadImage", "加载图像");
  const endTitle = String(endNode?.title || "").trim() || t("nodePreviewImage", "预览图像");

  const cards = params.map((node, nodeIndex) => {
    const nodeId = String(node.nodeId);
    const paramRows = node.items.length
      ? node.items.map((item) =>
          h("div", { class: "ps-v2-param-row" }, [
            h("span", { title: displayParamLabel(item) }, displayParamLabel(item)),
            h("span", { class: "ps-v2-param-type" }, item.type),
          ])
        )
      : [h("div", { class: "ps-v2-param-row ps-v2-error" }, t("unmatched", "找不到同名参数"))];

    const head = h("div", { class: "ps-v2-param-card-head" }, [
      h("span", { class: "ps-v2-param-handle", title: t("parameterDragOrder", "拖动排序") }, "⋮⋮"),
      h("span", { class: "ps-v2-param-title", title: node.displayTitle }, node.displayTitle),
      h("span", { class: "ps-v2-param-sort", style: { marginLeft: "auto" } }, [
        h(
          "button",
          {
            class: "ps-v2-btn ps-v2-icon-btn",
            title: t("locateExpose", "定位节点并设置开放参数"),
            onclick: (event) => {
              event.stopPropagation();
              focusNodeAndOpenExpose(nodeId);
            },
          },
          "⚙"
        ),
        h(
          "button",
          {
            class: "ps-v2-btn ps-v2-icon-btn",
            title: t("moveUp", "上移"),
            disabled: nodeIndex > 0 ? undefined : "disabled",
            onclick: (event) => {
              event.stopPropagation();
              moveParamNode(nodeId, "up");
            },
          },
          "↑"
        ),
        h(
          "button",
          {
            class: "ps-v2-btn ps-v2-icon-btn",
            title: t("moveDown", "下移"),
            disabled: nodeIndex < params.length - 1 ? undefined : "disabled",
            onclick: (event) => {
              event.stopPropagation();
              moveParamNode(nodeId, "down");
            },
          },
          "↓"
        ),
      ]),
    ]);

    return h(
      "div",
      {
        class: "ps-v2-param-card",
        draggable: "true",
        ondragstart: (event) => {
          dragParamNode = nodeId;
          event.currentTarget?.classList?.add("ps-v2-dragging");
          event.dataTransfer?.setData("text/plain", nodeId);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        },
        ondragend: (event) => {
          dragParamNode = null;
          event.currentTarget?.classList?.remove("ps-v2-dragging");
          clearDropIndicator();
        },
        ondragover: (event) => {
          if (!dragParamNode) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
          const rect = event.currentTarget.getBoundingClientRect();
          const before = event.clientY < rect.top + rect.height / 2;
          paramDropIndex = nodeIndex + (before ? 0 : 1);
          markDropIndicator(event.currentTarget, before);
        },
        ondrop: (event) => {
          event.preventDefault();
          event.stopPropagation();
          const insertAt = paramDropIndex;
          clearDropIndicator();
          applyParamDrop(dragParamNode, insertAt, nodeIds);
        },
      },
      [head, h("div", { class: "ps-v2-param-rows" }, paramRows)]
    );
  });

  const list = h(
    "div",
    {
      class: "ps-v2-param-list",
      ondragover: (event) => {
        if (!dragParamNode) return;
        event.preventDefault();
        const cards = Array.from(event.currentTarget.querySelectorAll(".ps-v2-param-card"));
        if (!cards.length) {
          paramDropIndex = 0;
          clearDropIndicator();
          return;
        }
        const y = event.clientY;
        const firstRect = cards[0].getBoundingClientRect();
        const lastRect = cards[cards.length - 1].getBoundingClientRect();
        if (y <= firstRect.top) {
          paramDropIndex = 0;
          markDropIndicator(cards[0], true);
          return;
        }
        if (y >= lastRect.bottom) {
          paramDropIndex = cards.length;
          markDropIndicator(cards[cards.length - 1], false);
          return;
        }
        let bestIndex = 0;
        let bestDistance = Number.POSITIVE_INFINITY;
        cards.forEach((card, index) => {
          const rect = card.getBoundingClientRect();
          const distance = Math.abs(y - (rect.top + rect.bottom) / 2);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestIndex = index;
          }
        });
        const bestRect = cards[bestIndex].getBoundingClientRect();
        const before = y < bestRect.top + bestRect.height / 2;
        paramDropIndex = bestIndex + (before ? 0 : 1);
        markDropIndicator(cards[bestIndex], before);
      },
      ondrop: (event) => {
        event.preventDefault();
        const insertAt = paramDropIndex;
        clearDropIndicator();
        applyParamDrop(dragParamNode, insertAt, nodeIds);
      },
    },
    cards
  );

  return h("div", { class: "ps-v2-section ps-v2-section-plain" }, [
    h(
      "div",
      {
        class: "ps-v2-title",
        title: t("previewTooltip", "将在Photoshop插件中显示以下开放参数"),
      },
      t("preview", "开放参数")
    ),
    renderPinnedParamCard({
      role: t("roleStart", "起点"),
      title: startTitle,
      ok: Boolean(mainImage && isMainNode(mainImage)),
      missingText: t("missingStart", "缺少起点"),
      okColor: "#4ea1ff",
      nodeId: mainImage ? String(mainImage.id) : "",
    }),
    params.length
      ? list
      : h("div", { class: "ps-v2-muted" }, t("noParams", "暂无开放参数, 请参考下方教程进行设置.")),
    renderPinnedParamCard({
      role: t("roleEnd", "终点"),
      title: endTitle,
      ok: Boolean(output),
      missingText: t("missingEnd", "缺少终点"),
      nodeId: endNode ? String(endNode.id) : "",
    }),
    ...warnings.map((warning) => h("div", { class: "ps-v2-warn" }, warning)),
  ]);
}

function renderActions() {
  const info = currentWorkflowInfo();
  if (info.inPlugin && !state.forceActions) return null;
  const groups = (state.categories || []).map((category) => category.name);
  if (!groups.length) groups.push("默认");
  const defaultGroup = state.exportCategory || info.exportedGroup || "默认";
  const group = groups.includes(defaultGroup) ? defaultGroup : groups[0];

  const groupSelect = h(
    "select",
    {
      title: t("targetGroup", "目标分组"),
      onchange: (event) => {
        state.exportCategory = event.target.value;
        renderPanel();
      },
    },
    groups.map((name) => {
      const option = h("option", { value: name }, categoryDisplayName(name));
      option.selected = name === group;
      return option;
    })
  );

  // 同名但不同文件：导出会覆盖，先确认
  const sameName = (state.categories.find((category) => category.name === group)?.workflows || []).some(
    (workflow) => workflow.name === info.title
  );
  // 只有“所选分组 + 同名”正好等于当前打开的那个插件文件，才算更新；
  // 其它情况（包括非插件目录的同名工作流）都算保存。
  const targetIsActiveFile = Boolean(
    info.inPlugin &&
      info.parsed &&
      info.parsed.category === group &&
      info.parsed.name === info.title
  );
  const existed = targetIsActiveFile;
  // 所选分组已有同名，但不是当前文件 → 保存后会覆盖
  const overwriteNeeded = sameName && !targetIsActiveFile;
  // 其它分组里也有同名（仅提示，不影响本次保存位置）
  const otherGroups = (state.categories || [])
    .filter(
      (category) =>
        category.name !== group &&
        (category.workflows || []).some((workflow) => workflow.name === info.title)
    )
    .map((category) => category.name);

  const canOverrideIssues = Boolean(info.inPlugin && info.parsed);
  const blocked = !info.ready || (state.issues.length > 0 && !canOverrideIssues);
  const blockReason = !info.ready
    ? t("pleaseSaveWorkflow", "请先保存这个工作流")
    : state.issues.length
      ? t("cannotExport", "还不能导出：{reason}", { reason: state.issues[0] })
      : "";

  const exportBtn = h(
    "button",
    {
      class: existed
        ? "ps-v2-btn ps-v2-btn-primary"
        : "ps-v2-btn ps-v2-btn-primary ps-v2-btn-success",
      title: blocked ? blockReason : t("saveToPluginHint", "保存到插件，PS 面板就能看到"),
      onclick: () => {
        if (blocked) {
          state.message = blockReason;
          renderPanel();
          return;
        }
        if (
          overwriteNeeded &&
          !globalThis.confirm?.(t("overwriteConfirm", "「{group}」里已有同名工作流，覆盖吗？", { group }))
        )
          return;
        saveWorkflow(info.title, group);
      },
    },
    existed
      ? t("updateToPlugin", "更新到PS插件端")
      : t("saveToPlugin", "保存到PS插件端")
  );
  if (blocked) exportBtn.setAttribute("disabled", "disabled");

  return h("div", { class: "ps-v2-section" }, [
    h(
      "div",
      { class: "ps-v2-title" },
      `${existed ? t("updatePrefix", "更新") : t("exportPrefix", "保存")}「${info.title}」${t("exportSuffix", "到 Photoshop 插件")}`
    ),
    h("div", { class: "ps-v2-row", style: { marginTop: "6px" } }, [
      h("span", { class: "ps-v2-muted", style: { flex: "0 0 auto" } }, t("groupLabel", "分组")),
      groupSelect,
      exportBtn,
    ]),
    state.issues.length && !info.inPlugin
      ? h(
          "div",
          { class: "ps-v2-warn", style: { marginTop: "4px" } },
          t("cannotExport", "还不能导出：{reason}", { reason: state.issues[0] }) +
            (state.issues.length > 1
              ? t("cannotExportIssues", "（共 {count} 个问题）", { count: state.issues.length })
              : "")
        )
      : null,
    !blocked && overwriteNeeded
      ? h(
          "div",
          { class: "ps-v2-warn", style: { marginTop: "4px" } },
          t("overwriteWarning", "⚠ 「{group}」里已有同名工作流，保存后将覆盖", { group })
        )
      : null,
    !blocked && !sameName && otherGroups.length
      ? h(
          "div",
          { class: "ps-v2-warn", style: { marginTop: "4px" } },
          t("otherGroupsWarning", "⚠ 其它分组已有同名工作流")
        )
      : null,
    state.hints.length
      ? h(
          "div",
          { class: "ps-v2-muted", style: { marginTop: "4px" } },
          state.hints.map((hint) => h("div", {}, `💡 ${hint}`))
        )
      : null,
  ]);
}

/* ------------------------------------------------------------ 面板行为 */

async function refresh(resetSelection) {
  if (state.refreshRunning) return;
  state.refreshRunning = true;
  try {
    return await refreshInternal(resetSelection);
  } finally {
    state.refreshRunning = false;
  }
}

async function refreshInternal(resetSelection) {
  const seq = (state.refreshSeq = (state.refreshSeq || 0) + 1);
  // 面板刷新时顺手修复资源管理器复制造成的重复 key
  try {
    const dedupe = await request("/keys/dedupe", { method: "POST", body: "{}" });
    if (dedupe?.repaired?.length) {
      panelLog("info", "已修复重复工作流 key", { count: dedupe.repaired.length });
    }
    const pruned = await request("/presets/prune", { method: "POST", body: "{}" });
    if (pruned?.removed?.length) {
      panelLog("info", "已清理孤立参数预设", { count: pruned.removed.length });
    }
  } catch (error) {
    panelLog("warn", "检查重复工作流 key 失败", { error: String(error?.message || error) });
  }
  // 手动刷新时清掉上一次保存的结果，避免刷新后仍显示旧的“已更新”
  if (resetSelection) state.saveResult = null;
  state.message = t("loading", "加载中…");
  renderPanel();
  try {
    if (!state.info) {
      state.info = await request("/info");
      await loadLocale(state.info);
    }
    const tree = await request("/tree?ui=true");
    // 并发刷新（例如重命名分组后立刻点刷新）时，丢弃过期的响应
    if (seq !== state.refreshSeq) return;
    state.categories = tree.categories || [];
    const activeInfo = currentWorkflowInfo();
    const names = state.categories.map((item) => item.name);
    if (resetSelection || !names.includes(state.category)) {
      state.category =
        activeInfo.category || tree.defaultCategory || state.categories[0]?.name || "默认";
      state.scrollActivePending = Boolean(activeInfo.category);
    }
    // 兜底：选中的分组必须真实存在，否则回到第一个分组
    if (!names.includes(state.category)) {
      state.category = state.categories[0]?.name || "默认";
      panelLog("warn", "选中的分组不存在，回退到第一个分组", { category: state.category, names });
    }
    panelLog("info", "刷新分类", {
      selected: state.category,
      counts: Object.fromEntries(state.categories.map((item) => [item.name, (item.workflows || []).length])),
    });
    await ensureClassSpecs();
    await loadParamOrder();
    await refreshIssues();
    state.watchedSignature = graphSignature();
    state.scrollActivePending = true;
    state.message = "";
  } catch (error) {
    state.message = t("loadFailed", "加载失败：{error}", { error: error.message });
  }
  if (resetSelection) {
    try {
      await syncFrontendWorkflows();
    } catch (error) {
      panelLog("warn", "刷新前端工作流列表失败", { error: String(error?.message || error) });
    }
  }
  if (state.activeTab === "photoshop") {
    await refreshPluginStatus();
  }
  if (state.activeTab === "logs") {
    await refreshLogs();
  }
  renderPanel();
}

async function refreshWorkflowTreeOnly() {
  const seq = (state.refreshSeq = (state.refreshSeq || 0) + 1);
  try {
    const tree = await request("/tree?ui=true");
    if (seq !== state.refreshSeq) return false;
    state.categories = tree.categories || [];
    const names = state.categories.map((item) => item.name);
    if (!names.includes(state.category)) {
      state.category = tree.defaultCategory || state.categories[0]?.name || "默认";
    }
    renderPanel();
    return true;
  } catch (error) {
    panelLog("warn", "刷新工作流树失败", { error: String(error?.message || error) });
    return false;
  }
}

async function loadLocale(info) {
  try {
    const raw =
      app?.ui?.settings?.getSettingValue?.("Comfy.Locale") ||
      globalThis.localStorage?.getItem("Comfy.Locale") ||
      "zh_CN";
    const normalized = String(raw).replace(/-/g, "_").toLowerCase();
    const aliases = {
      en: "en_US",
      en_us: "en_US",
      zh: "zh_CN",
      zh_cn: "zh_CN",
      zh_tw: "zh_TW",
    };
    const wanted = aliases[normalized] || String(raw);
    const code = (info.locales || []).includes(wanted) ? wanted : (info.locales || [])[0];
    if (!code) return;
    const response = await fetch(`${API}/locales/${encodeURIComponent(code)}`);
    if (response.ok) i18n = await response.json();
  } catch (error) {
    /* 语言包失败不影响功能 */
  }
}

async function createCategory() {
  const name = await openTextInputDialog({
    id: "psct-create-category-dialog",
    title: t("newCategory", "新建分组"),
    label: t("groupName", "分组名称"),
    value: "",
    confirmText: t("create", "创建"),
    validate: (value) =>
      validateEntryName(value, {
        existingNames: state.categories.map((item) => item.name),
      }),
  });
  if (!name) return;
  await runAction(async () => {
    const result = await request("/mkdir", { method: "POST", body: JSON.stringify({ category: name }) });
    state.category = result?.category || name;
    return result;
  }, t("categoryCreated", "分类已创建"));
  renderPanel();
}

/** 该分组下当前在标签页里打开的工作流（含后台 tab） */
function openWorkflowsInCategory(category) {
  const service = app.extensionManager?.workflow;
  if (!service || !category) return [];
  const root = state.info?.workflowRoot || "Ps-Comfy-TiHeaveN-V2";
  const prefixes = [`${WORKFLOW_ROOT_PREFIX}${category}/`, `${root}/${category}/`].map((item) =>
    item.toLowerCase()
  );
  return (service.openWorkflows || []).filter((workflow) => {
    if (!workflow || workflow.isTemporary) return false;
    const path = String(workflow.path || "").toLowerCase();
    return prefixes.some((prefix) => path.startsWith(prefix));
  });
}

/** 前端是否支持 syncWorkflows（等价于“工作流”面板右上角刷新） */
function canSyncFrontendWorkflows() {
  return typeof app.extensionManager?.workflow?.syncWorkflows === "function";
}

/** 调用前端工作流面板刷新；失败不影响主流程 */
async function syncFrontendWorkflows() {
  if (!canSyncFrontendWorkflows()) return false;
  try {
    await app.extensionManager.workflow.syncWorkflows();
    return true;
  } catch (error) {
    panelLog("warn", "刷新前端工作流面板失败", { error: String(error?.message || error) });
    return false;
  }
}

function openedTabsMessage(action, category, opened) {
  const names = opened.map((workflow) => workflow.filename || workflow.path || "").filter(Boolean);
  const shown = names.slice(0, 3).join(t("listSeparator", "、"));
  const more =
    names.length > 3
      ? t("openedTabsMore", " 等 {count} 个", { count: names.length })
      : "";
  const list = shown ? `（${shown}${more}）` : "";
  return t(
    "openedTabs",
    "「{category}」下还有 {count} 个工作流在标签页中打开{list}，请先在顶部标签栏关闭它们再{action}",
    { category, count: opened.length, list, action }
  );
}

async function renameCategory() {
  if (!state.category) return;
  const from = state.category;
  const opened = openWorkflowsInCategory(from);
  if (opened.length) {
    state.message = openedTabsMessage(t("renameCategory", "重命名分组"), from, opened);
    renderPanel();
    return;
  }
  const hasSync = canSyncFrontendWorkflows();
  const name = await openTextInputDialog({
    id: "psct-rename-category-dialog",
    title: t("renameCategory", "重命名分组"),
    label: t("newName", "新名称"),
    value: from,
    source: t("currentName", "当前名称：{name}", { name: from }),
    note: hasSync ? "" : t("renameHint", "重命名分组后，建议刷新浏览器，保证一致性。"),
    confirmText: t("rename", "重命名"),
    validate: (value) =>
      validateEntryName(value, {
        original: from,
        existingNames: state.categories.filter((item) => item.name !== from).map((item) => item.name),
      }),
  });
  if (!name) return;
  await runAction(async () => {
    const result = await request("/mkdir", {
      method: "POST",
      body: JSON.stringify({ category: name, renameFrom: from }),
    });
    // 用服务端清洗后的名字，并在刷新前就切换过去，避免下次提示还是旧名字
    state.category = result?.category || name;
    // 支持时同步 ComfyUI 自带“工作流”面板
    await syncFrontendWorkflows();
    return result;
  }, t("categoryRenamed", "已重命名"));
  renderPanel();
}

async function deleteCategory() {
  if (!state.category) return;
  const category = state.category;
  if (category === "默认") {
    state.message = t("defaultCannotDelete", "「默认」分组不能删除");
    renderPanel();
    return;
  }
  const opened = openWorkflowsInCategory(category);
  if (opened.length) {
    state.message = openedTabsMessage(t("deleteCategory", "删除分组"), category, opened);
    renderPanel();
    return;
  }
  const current = state.categories.find((item) => item.name === category);
  const files = current?.workflows || [];
  if (files.length) {
    state.message = t(
      "categoryHasWorkflows",
      "「{category}」下还有 {count} 个工作流，请先删除或移走它们再删除分组",
      { category, count: files.length }
    );
    renderPanel();
    return;
  }
  const hasSync = canSyncFrontendWorkflows();
  const hint = hasSync ? "" : t("deleteHint", "删除分组后，建议刷新浏览器，保证一致性。");
  const confirmText = [`${t("confirmDelete", "确定删除吗？")} ${category}`, hint].filter(Boolean).join("\n\n");
  if (!globalThis.confirm?.(confirmText)) return;
  await runAction(async () => {
    const result = await request("/rmdir", {
      method: "POST",
      body: JSON.stringify({ category, recursive: true, confirm: true }),
    });
    state.category = null;
    await syncFrontendWorkflows();
    return result;
  }, t("categoryDeleted", "分类已删除"));
  renderPanel();
}

/** 分组上移/下移（“默认”永远第一，不参与排序） */
async function moveCategory(direction) {
  if (!state.category || state.category === "默认") return;
  // 排序只改 prefs，不更新插件端；清掉上一次保存的结果，避免误以为触发了更新
  state.saveResult = null;
  await runAction(
    () =>
      request("/order", {
        method: "POST",
        body: JSON.stringify({ kind: "category", name: state.category, direction }),
      }),
    t("categoryOrderSaved", "已调整分组顺序")
  );
}

/** 当前分组内的工作流上移/下移 */
async function moveWorkflow(name, direction) {
  state.saveResult = null;
  await runAction(
    () =>
      request("/order", {
        method: "POST",
        body: JSON.stringify({ kind: "workflow", category: state.category, name, direction }),
      }),
    t("workflowOrderSaved", "已调整工作流顺序")
  );
}

/** 自定义复制工作流弹窗（不使用系统 prompt） */
const DIALOG_OVERLAY_STYLE =
  "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.5);" +
  "display:flex;align-items:center;justify-content:center;";
const DIALOG_PANEL_STYLE =
  "width:min(380px,92vw);background:#252525;color:#ddd;border:1px solid #444;" +
  "border-radius:8px;box-shadow:0 14px 36px rgba(0,0,0,.55);font-size:12px;";
const DIALOG_HEADER_STYLE =
  "display:flex;align-items:center;justify-content:space-between;padding:10px 12px;" +
  "border-bottom:1px solid #3a3a3a;font-weight:bold;font-size:13px;";
const DIALOG_BODY_STYLE = "padding:12px;display:flex;flex-direction:column;gap:8px;";
const DIALOG_FOOTER_STYLE = "display:flex;justify-content:flex-end;gap:8px;padding:0 12px 12px;";
const DIALOG_CLOSE_STYLE =
  "background:transparent;border:none;color:#bbb;font-size:18px;line-height:1;cursor:pointer;padding:0 4px;";

function createDialogFrame({ id, title: dialogTitle, panelStyle = "", bodyStyle = "", footerStyle = "" }) {
  document.getElementById(id)?.remove();

  const overlay = document.createElement("div");
  overlay.id = id;
  overlay.style.cssText = DIALOG_OVERLAY_STYLE;

  const panel = document.createElement("div");
  panel.style.cssText = DIALOG_PANEL_STYLE + panelStyle;

  const header = document.createElement("div");
  header.style.cssText = DIALOG_HEADER_STYLE;
  const title = document.createElement("span");
  title.textContent = dialogTitle;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "×";
  close.title = t("close", "关闭");
  close.style.cssText = DIALOG_CLOSE_STYLE;
  header.append(title, close);

  const body = document.createElement("div");
  body.style.cssText = DIALOG_BODY_STYLE + bodyStyle;
  const footer = document.createElement("div");
  footer.style.cssText = DIALOG_FOOTER_STYLE + footerStyle;

  panel.append(header, body, footer);
  overlay.appendChild(panel);
  return { overlay, panel, header, body, footer, close };
}

function validateEntryName(value, { existingNames = [], original = "", rejectOriginal = true } = {}) {
  if (!value) return { ok: false, message: t("nameEmpty", "名称不能为空"), color: "#e06060" };
  if (/[\\/:*?\"<>|]/.test(value)) {
    return { ok: false, message: t("nameInvalid", '名称不能包含 \\ / : * ? " < > |'), color: "#e06060" };
  }
  if (rejectOriginal && original && value === original) {
    return { ok: false, message: t("nameUnchanged", "名称未变化"), color: "#e06060" };
  }
  if (existingNames.some((item) => String(item).toLowerCase() === value.toLowerCase())) {
    return { ok: false, message: t("nameExists", "「{name}」已存在", { name: value }), color: "#e06060" };
  }
  return { ok: true, message: t("nameAvailable", "名称可用"), color: "#6cbf5f" };
}

function openTextInputDialog({
  id,
  title: dialogTitle,
  label: fieldLabel,
  value = "",
  source = "",
  note = "",
  confirmText = t("confirm", "确定"),
  validate,
}) {
  return new Promise((resolve) => {
    const { overlay, body, footer, close: closeButton } = createDialogFrame({
      id,
      title: dialogTitle,
    });

    if (source) {
      const sourceLine = document.createElement("div");
      sourceLine.className = "ps-v2-muted";
      sourceLine.textContent = source;
      body.appendChild(sourceLine);
    }
    if (note) {
      const noteLine = document.createElement("div");
      noteLine.className = "ps-v2-muted";
      noteLine.textContent = note;
      body.appendChild(noteLine);
    }
    const label = document.createElement("div");
    label.textContent = fieldLabel;
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.style.cssText =
      "width:100%;box-sizing:border-box;padding:6px 8px;border-radius:4px;" +
      "border:1px solid #4a4a4a;background:#1e1e1e;color:#ddd;font-size:12px;";
    const hint = document.createElement("div");
    hint.style.cssText = "min-height:16px;font-size:11px;";
    body.append(label, input, hint);

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ps-v2-btn";
    cancel.textContent = t("cancel", "取消");
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "ps-v2-btn ps-v2-btn-primary";
    confirm.textContent = confirmText;
    confirm.disabled = true;
    footer.append(cancel, confirm);

    let settled = false;
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish(null);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeyDown);
      overlay.remove();
      resolve(result);
    };
    const update = () => {
      const current = input.value.trim();
      const result = validate
        ? validate(current)
        : { ok: Boolean(current), message: current ? "" : t("nameEmpty", "名称不能为空"), color: current ? "#6cbf5f" : "#e06060" };
      hint.textContent = result.message || "";
      hint.style.color = result.color || (result.ok ? "#6cbf5f" : "#e06060");
      confirm.disabled = !result.ok;
    };

    closeButton.addEventListener("click", () => finish(null));
    cancel.addEventListener("click", () => finish(null));
    input.addEventListener("input", update);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !confirm.disabled) {
        event.preventDefault();
        finish(input.value.trim());
      }
    });
    confirm.addEventListener("click", () => {
      if (!confirm.disabled) finish(input.value.trim());
    });
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) finish(null);
    });
    document.addEventListener("keydown", onKeyDown);
    document.body.appendChild(overlay);
    update();
    input.focus();
    input.select();
  });
}

function openConfirmDialog({
  id,
  title: dialogTitle,
  message,
  item = "",
  confirmText = t("confirm", "确定"),
  danger = false,
}) {
  return new Promise((resolve) => {
    const { overlay, body, footer, close: closeButton } = createDialogFrame({
      id,
      title: dialogTitle,
    });

    const messageLine = document.createElement("div");
    messageLine.textContent = message;
    messageLine.style.lineHeight = "1.6";
    body.appendChild(messageLine);
    if (item) {
      const itemLine = document.createElement("div");
      itemLine.className = "ps-v2-muted";
      itemLine.textContent = item;
      body.appendChild(itemLine);
    }

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ps-v2-btn";
    cancel.textContent = t("cancel", "取消");
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "ps-v2-btn ps-v2-btn-primary";
    confirm.textContent = confirmText;
    if (danger) confirm.style.cssText = "background:#a33;border-color:#a33;";
    footer.append(cancel, confirm);

    let settled = false;
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish(false);
      if (event.key === "Enter") finish(true);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeyDown);
      overlay.remove();
      resolve(result);
    };

    closeButton.addEventListener("click", () => finish(false));
    cancel.addEventListener("click", () => finish(false));
    confirm.addEventListener("click", () => finish(true));
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) finish(false);
    });
    document.addEventListener("keydown", onKeyDown);
    document.body.appendChild(overlay);
    confirm.focus();
  });
}

function openChoiceDialog({
  id,
  title: dialogTitle,
  label: fieldLabel,
  value = "",
  options = [],
  source = "",
  confirmText = t("confirm", "确定"),
}) {
  return new Promise((resolve) => {
    const { overlay, body, footer, close: closeButton } = createDialogFrame({
      id,
      title: dialogTitle,
    });

    if (source) {
      const sourceLine = document.createElement("div");
      sourceLine.className = "ps-v2-muted";
      sourceLine.textContent = source;
      body.appendChild(sourceLine);
    }
    const label = document.createElement("div");
    label.textContent = fieldLabel;
    const select = document.createElement("select");
    select.style.cssText =
      "width:100%;box-sizing:border-box;padding:6px 8px;border-radius:4px;" +
      "border:1px solid #4a4a4a;background:#1e1e1e;color:#ddd;font-size:12px;";
    options.forEach((option) => {
      const element = document.createElement("option");
      element.value = option;
      element.textContent = categoryDisplayName(option);
      if (option === value) element.selected = true;
      select.appendChild(element);
    });
    body.append(label, select);

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ps-v2-btn";
    cancel.textContent = t("cancel", "取消");
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "ps-v2-btn ps-v2-btn-primary";
    confirm.textContent = confirmText;
    footer.append(cancel, confirm);

    let settled = false;
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish(null);
      if (event.key === "Enter") finish(select.value || null);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeyDown);
      overlay.remove();
      resolve(result);
    };

    closeButton.addEventListener("click", () => finish(null));
    cancel.addEventListener("click", () => finish(null));
    confirm.addEventListener("click", () => finish(select.value || null));
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) finish(null);
    });
    document.addEventListener("keydown", onKeyDown);
    document.body.appendChild(overlay);
    select.focus();
  });
}

function isWorkflowEntryOpen(category, name) {
  const targetPath = workflowPathOf(category, name).replace(/\\/g, "/");
  const service = app.extensionManager?.workflow;
  return Boolean(
    service?.openWorkflows?.some(
      (workflow) => String(workflow?.path || "").replace(/\\/g, "/") === targetPath
    )
  );
}

function workflowEntryLocked(category, name, action) {
  if (!isWorkflowEntryOpen(category, name)) return false;
  state.message = t(
    "workflowLocked",
    "工作流「{name}」已打开，请先关闭标签页再{action}",
    { name, action }
  );
  renderPanel();
  return true;
}

async function renameWorkflowEntry(category, name) {
  if (workflowEntryLocked(category, name, t("rename", "重命名"))) return;
  const newName = await openTextInputDialog({
    id: "psct-rename-workflow-dialog",
    title: t("renameWorkflow", "重命名工作流"),
    label: t("newName", "新名称"),
    value: name,
    source: t("currentPath", "当前：{category} / {name}", { category, name }),
    confirmText: t("rename", "重命名"),
    validate: (value) =>
      validateEntryName(value, {
        original: name,
        existingNames: (state.categories.find((item) => item.name === category)?.workflows || []).map(
          (workflow) => workflow.name
        ),
      }),
  });
  if (!newName) return;
  await runAction(async () => {
    await request("/move", {
      method: "POST",
      body: JSON.stringify({
        from: { category, name },
        to: { category, name: newName },
      }),
    });
    await syncFrontendWorkflows();
  }, t("workflowRenamed", "已重命名工作流为「{name}」", { name: newName }));
}

async function deleteWorkflowEntry(category, name) {
  if (workflowEntryLocked(category, name, t("delete", "删除"))) return;
  const confirmed = await openConfirmDialog({
    id: "psct-delete-workflow-dialog",
    title: t("deleteWorkflow", "删除工作流"),
    message: t("deleteWorkflowConfirm", "确定删除这个工作流吗？"),
    item: `${category} / ${name}`,
    confirmText: t("delete", "删除"),
    danger: true,
  });
  if (!confirmed) return;
  await runAction(async () => {
    await request(
      `/file?category=${encodeURIComponent(category)}&name=${encodeURIComponent(name)}`,
      { method: "DELETE" }
    );
    await syncFrontendWorkflows();
  }, t("workflowDeleted", "已删除工作流「{name}」", { name }));
}

async function moveWorkflowEntry(category, name) {
  if (workflowEntryLocked(category, name, t("move", "移动"))) return;
  const options = (state.categories || [])
    .map((item) => item.name)
    .filter((item) => item !== category);
  if (!options.length) {
    state.message = t("noOtherGroups", "没有其它分组可移动");
    renderPanel();
    return;
  }
  const targetCategory = await openChoiceDialog({
    id: "psct-move-workflow-dialog",
    title: t("moveWorkflow", "移动工作流"),
    label: t("targetGroup", "目标分组"),
    options,
    source: t("currentPath", "当前：{category} / {name}", { category, name }),
    confirmText: t("move", "移动"),
  });
  if (!targetCategory || targetCategory === category) return;
  await runAction(async () => {
    await request("/move", {
      method: "POST",
      body: JSON.stringify({
        from: { category, name },
        to: { category: targetCategory, name },
      }),
    });
    await syncFrontendWorkflows();
  }, t("workflowMoved", "已移动到「{group}」", { group: categoryDisplayName(targetCategory) }));
}

async function openCopyWorkflowDialog(category, name) {
  const categoryData = state.categories.find((item) => item.name === category);
  if (!categoryData) return;
  const newName = await openTextInputDialog({
    id: "psct-copy-workflow-dialog",
    title: t("copyWorkflow", "复制工作流"),
    label: t("newName", "新名称"),
    value: name,
    source: t("sourcePath", "源：{category} / {name}", { category, name }),
    confirmText: t("copy", "复制"),
    validate: (value) =>
      validateEntryName(value, {
        existingNames: (categoryData.workflows || []).map((workflow) => workflow.name),
      }),
  });
  if (!newName) return;
  await runAction(async () => {
    await request("/copy", {
      method: "POST",
      body: JSON.stringify({ category, name, newName }),
    });
    await syncFrontendWorkflows();
  }, t("workflowCopied", "已复制工作流"));
}

/** 按插入位置重排工作流（drop 时用） */
function applyWorkflowDrop(fromName, insertIndex, names) {
  if (!fromName) return;
  const from = names.indexOf(fromName);
  if (from < 0) return;
  let insertAt = insertIndex === null || insertIndex === undefined ? names.length : insertIndex;
  const order = names.slice();
  order.splice(from, 1);
  if (from < insertAt) insertAt -= 1;
  order.splice(Math.max(0, Math.min(insertAt, order.length)), 0, fromName);
  reorderWorkflows(order);
}

/** 一次性提交完整的工作流顺序（拖拽用） */
async function reorderWorkflows(names) {
  if (!names.length) return;
  state.saveResult = null;
  await runAction(
    () =>
      request("/order", {
        method: "POST",
        body: JSON.stringify({
          kind: "reorder_workflows",
          category: state.category,
          order: names,
        }),
      }),
    t("workflowOrderSaved", "已调整工作流顺序")
  );
}

/** 一次性提交完整的分组顺序（拖拽用） */
async function reorderCategories(order) {
  if (!order.length) return;
  state.saveResult = null;
  await runAction(
    () =>
      request("/order", {
        method: "POST",
        body: JSON.stringify({ kind: "reorder_categories", order }),
      }),
    t("categoryOrderSaved", "已调整分组顺序")
  );
}

function closeCategoryOrderDialog() {
  const overlay = document.getElementById("psct-category-order-dialog");
  if (!overlay) return;
  overlay.__psctCleanup?.();
  overlay.remove();
}

/** 分组排序弹窗：拖动排序，松开后一次性保存完整顺序 */
function openCategoryOrderDialog() {
  closeCategoryOrderDialog();

  let order = state.categories
    .filter((category) => category.name !== "默认")
    .map((category) => category.name);
  if (!order.length) return;
  const hasDefault = state.categories.some((category) => category.name === "默认");
  let dragIndex = null;

  const overlay = document.createElement("div");
  overlay.id = "psct-category-order-dialog";
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;";

  const panel = document.createElement("div");
  panel.style.cssText =
    "width:380px;max-width:92vw;max-height:70vh;background:#252525;color:#ddd;" +
    "border:1px solid #444;border-radius:8px;box-shadow:0 14px 36px rgba(0,0,0,.55);" +
    "display:flex;flex-direction:column;overflow:hidden;font-size:12px;";

  const header = document.createElement("div");
  header.style.cssText =
    "display:flex;align-items:center;justify-content:space-between;padding:10px 12px;" +
    "border-bottom:1px solid #3a3a3a;font-weight:bold;font-size:13px;";
  const headerTitle = document.createElement("span");
  headerTitle.textContent = t("categoryDragOrder", "拖拽调整分组顺序");
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "×";
  closeButton.title = t("close", "关闭");
  closeButton.style.cssText =
    "background:transparent;border:none;color:#bbb;font-size:18px;line-height:1;cursor:pointer;padding:0 4px;";
  closeButton.addEventListener("click", closeCategoryOrderDialog);
  header.appendChild(headerTitle);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const body = document.createElement("div");
  body.style.cssText = "padding:10px 12px;overflow-y:auto;";
  const hint = document.createElement("div");
  hint.textContent = t("categoryOrderHint", "按住拖动调整顺序，松开即保存；“默认”固定第一。");
  hint.style.cssText = "margin:0 0 8px;font-size:11px;color:#aaa;";
  body.appendChild(hint);

  const list = document.createElement("div");
  body.appendChild(list);

  const addRow = (name, fixed, index) => {
    const row = document.createElement("div");
    row.textContent = fixed ? t("fixedLabel", "{name}（固定）", { name: categoryDisplayName(name) }) : categoryDisplayName(name);
    row.draggable = !fixed;
    row.style.cssText =
      "display:flex;align-items:center;padding:7px 8px;margin:2px 0;border-radius:4px;" +
      "background:rgba(255,255,255,.06);" +
      (fixed ? "opacity:.55;" : "cursor:grab;");
    if (fixed) {
      list.appendChild(row);
      return;
    }
    row.addEventListener("dragstart", (event) => {
      dragIndex = index;
      row.style.opacity = ".45";
      event.dataTransfer?.setData("text/plain", name);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    });
    row.addEventListener("dragend", () => {
      dragIndex = null;
      row.style.opacity = "1";
    });
    row.addEventListener("dragover", (event) => {
      if (dragIndex === null) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    });
    row.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (dragIndex === null || dragIndex === index) return;
      const moved = order.splice(dragIndex, 1)[0];
      order.splice(index, 0, moved);
      dragIndex = null;
      renderRows();
      reorderCategories([...(hasDefault ? ["默认"] : []), ...order]);
    });
    list.appendChild(row);
  };

  const renderRows = () => {
    list.innerHTML = "";
    if (hasDefault) addRow("默认", true, -1);
    order.forEach((name, index) => addRow(name, false, index));
  };
  renderRows();
  panel.appendChild(body);
  overlay.appendChild(panel);
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) closeCategoryOrderDialog();
  });
  const onKeyDown = (event) => {
    if (event.key === "Escape") closeCategoryOrderDialog();
  };
  document.addEventListener("keydown", onKeyDown);
  overlay.__psctCleanup = () => document.removeEventListener("keydown", onKeyDown);
  document.body.appendChild(overlay);
}

/** 画布上所有节点的 id → 名称（标题优先，兜底类型），用于后端报错时显示节点名 */
function collectNodeNames() {
  const names = {};
  for (const node of app.graph?._nodes || []) {
    const id = String(node?.id ?? "");
    if (!id) continue;
    const title = String(node?.title || "").trim();
    const type = String(node?.type || node?.comfyClass || "").trim();
    if (title || type) names[id] = { title, type };
  }
  return names;
}

function exportedWidgetLabel(widget) {
  const current = String(widget?.label || widget?.name || "").trim();
  if (!frontendLocale().startsWith("zh") || !paramNameTranslations) return current;
  if (!current || /[\u4e00-\u9fff]/.test(current)) return current;
  const translated = paramNameTranslations.get(String(widget?.name || "").toLowerCase());
  return translated || current;
}

/** 中文环境导出时，用 DD-Translation 的参数索引补齐仍是英文的控件名 */
async function ensureParamNameTranslations() {
  if (!frontendLocale().startsWith("zh") || paramNameTranslations) return;
  if (!paramNameTranslationsPromise) {
    paramNameTranslationsPromise = (async () => {
      try {
        const locale = frontendLocale().includes("tw") ? "zh-TW" : "zh";
        const data = await request(`/param-translations?locale=${encodeURIComponent(locale)}`);
        const map = new Map();
        for (const [key, name] of Object.entries(data?.translations || {})) {
          if (name && /[\u4e00-\u9fff]/.test(String(name))) {
            map.set(String(key).toLowerCase(), String(name));
          }
        }
        paramNameTranslations = map;
      } catch (error) {
        paramNameTranslations = null;
      } finally {
        paramNameTranslationsPromise = null;
      }
    })();
  }
  await paramNameTranslationsPromise;
}

/** 组装导出用的 meta（手动导出与自动同步共用） */
function buildExportMeta(name, prompt) {
  const { params: collected } = collectParams();
  const promptIds = new Set(Object.keys(prompt || {}));
  // 被禁用/绕过、不会进入 API 的节点：直接丢弃，不导出到 API / meta.params
  const params = collected.filter((row) => promptIds.has(String(row.nodeId)));
  state.ignoredExposedNodes = 0;
  state.exposedNodeCount = params.length;
  // 图片/输出节点只在真正参与执行的节点里找
  const ordered = executionOrder().filter((node) => promptIds.has(String(node.id)));
  return {
    schema: 2,
    pluginMinVersion: "2.0.0",
    workflow: {
      displayName: name.trim(),
      order: 0,
      tip: String(state.workflowDescription || "").trim(),
    },
    imageNode: findImageNode(ordered),
    outputNode: findOutputNode(ordered),
    images: collectImages(ordered),
    titles: collectCleanTitles(prompt),
    nodeNames: collectNodeNames(),
    params,
  };
}

/* ---------------------------------------------------- 前端保存时自动同步 .psapi */

let saveHookApi = null;
let autoSyncTimer = null;

/** 把前端保存路径解析成 {category, name}；不在本插件目录下返回 null */
function parseWorkflowPath(path) {
  const text = String(path || "").replace(/\\/g, "/");
  if (!text.startsWith(WORKFLOW_ROOT_PREFIX) || !text.endsWith(".json")) return null;
  if (text.includes(".bak-")) return null;
  const relative = text.slice(WORKFLOW_ROOT_PREFIX.length);
  const slash = relative.indexOf("/");
  if (slash <= 0) return null;
  const category = relative.slice(0, slash).trim();
  const name = relative.slice(slash + 1).replace(/\.json$/, "").trim();
  return category && name ? { category, name } : null;
}

/** 取前端 api 模块：优先官方扩展入口，其次 window.comfyAPI */
async function resolveApiModule() {
  try {
    const module = await import("../../scripts/api.js");
    if (module?.api) return module.api;
  } catch (error) {
    /* 老前端或测试环境可能没有这个模块 */
  }
  return globalThis.comfyAPI?.api?.api || null;
}

/** 包装 api.storeUserData：保存成功后触发同步，绝不影响保存本身 */
async function installSaveHook() {
  const api = await resolveApiModule();
  if (!api || typeof api.storeUserData !== "function") {
    panelLog("warn", "自动同步不可用（前端缺少 api.storeUserData）");
    return false;
  }
  if (api.__psv2SaveHooked) {
    saveHookApi = api;
        return true;
  }
  const original = api.storeUserData.bind(api);
  api.storeUserData = async function (path, data, options) {
    const result = await original(path, data, options);
    try {
      scheduleAutoSync(path, data);
    } catch (error) {
      console.warn("[PSCT] 自动同步调度失败", error);
    }
    return result;
  };
  api.__psv2SaveHooked = true;
  saveHookApi = api;
  panelLog("info", "自动同步已就绪（已接管前端保存）");
  return true;
}

/** 防抖：同一路径 500ms 内只同步一次 */
function scheduleAutoSync(path, data) {
  // 清理过期记录（20 秒）
  const now = Date.now();
  for (const [item, at] of Object.entries(state.recentlyDeleted)) {
    if (now - at > 20000) delete state.recentlyDeleted[item];
  }
  if (state.recentlyDeleted[path]) {
    panelLog("info", "跳过刚删除工作流的自动同步", { path });
    return;
  }
  const parsed = parseWorkflowPath(path);
  if (!parsed) return;
  panelLog("info", "保存命中插件目录，准备同步", { category: parsed.category, name: parsed.name });
  clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(() => {
    performAutoExport(parsed, path, data)
      .then((ok) => {
        if (ok === false) showManualUpdate(parsed, t("autoUpdateSkipped", "自动更新被跳过或没有完成"));
      })
      .catch((error) => {
        const message = String(error?.message || error);
        panelLog("error", "自动同步 .psapi 失败", {
          category: parsed.category,
          name: parsed.name,
          error: message,
        });
        showManualUpdate(parsed, message);
      });
  }, 500);
}

/** 只更新 .psapi（writeUi:false），不覆盖前端刚保存的 .json */
async function performAutoExport(parsed, sourcePath, savedData) {
  const service = app.extensionManager?.workflow;
  const active = service?.activeWorkflow;

  // 临时工作流（Unsaved Workflow）不参与自动同步：它没有真实文件，
  // 内容却可能是别的画布，写进去就会覆盖已有工作流
  if (active?.isTemporary) {
    panelLog("warn", "跳过自动同步：当前是未保存的临时工作流", { saved: sourcePath });
    return false;
  }

  // 保存的可能不是当前画布（切换/关闭标签时的保存）：内容对不上就不能写
  const currentPath = activeWorkflowPath();
  if (sourcePath && currentPath !== sourcePath) {
    panelLog("warn", "跳过自动同步：保存的文件不是当前打开的工作流", {
      saved: sourcePath,
      active: currentPath || "(未保存)",
    });
    return false;
  }

  // 再比对一次：保存到磁盘的 JSON 与当前画布的节点集合必须一致
  try {
    if (savedData && Array.isArray(savedData.nodes)) {
      const savedIds = savedData.nodes.map((node) => String(node?.id)).sort().join(",");
      const currentIds = (app.graph?._nodes || []).map((node) => String(node?.id)).sort().join(",");
      if (savedIds && currentIds && savedIds !== currentIds) {
        panelLog("warn", "跳过自动同步：保存内容与当前画布不一致", {
          saved: sourcePath,
          savedNodes: savedData.nodes.length,
          currentNodes: (app.graph?._nodes || []).length,
        });
        return false;
      }
    }
  } catch (error) {
    /* 比对失败不阻塞，但记一条 */
    panelLog("warn", "自动同步内容比对失败", { error: String(error?.message || error) });
  }

  await ensureClassSpecs();
  const issues = await collectIssues();
  if (parsed?.category) {
    const warnings = workflowReadinessWarnings();
    if (warnings.length && !(await openWorkflowReadinessDialog(warnings))) return false;
  }
  const noOutputText = t("noOutput", "最终节点必须是“预览图像”");
  const blockingIssues = issues.filter((issue) => issue !== noOutputText);
  if (blockingIssues.length) {
    throw new Error(blockingIssues[0]);
  }
  await ensureParamNameTranslations();
  const promptResult = await app.graphToPrompt();
  const meta = buildExportMeta(parsed.name, promptResult.output);
  await request("/export", {
    method: "POST",
    body: JSON.stringify({
      category: parsed.category,
      name: parsed.name,
      overwrite: true,
      writeUi: false,
      update: true,
      workflow: app.graph.serialize(),
      prompt: promptResult.output,
      meta,
    }),
  });
  state.forceActions = false;
  await refreshWorkflowTreeOnly();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await refreshWorkflowTreeOnly();
  markSaveResult("success", `已更新「${parsed.name}」到 Photoshop 插件端`);
  panelLog("info", "自动同步 .psapi 成功", { category: parsed.category, name: parsed.name });
  return true;
}

function showManualUpdate(parsed, error) {
  state.forceActions = true;
  state.activeTab = "workflow";
  state.message = t("autoUpdateFailed", "自动更新「{name}」失败：{error}。请在下方手动更新。", { name: parsed.name, error });
  try {
    openPsctPanel();
  } catch (error) {
    /* ignore */
  }
  markSaveResult("error", t("autoUpdateFailedShort", "自动更新失败：{error}。请在面板中手动更新", { error }));
  renderPanel();
}

/** 工作流被重命名/移动后，跟着移动 .psapi（前端已经处理了 .json） */
async function followRename(oldPath, newPath) {
  const from = parseWorkflowPath(oldPath);
  const to = parseWorkflowPath(newPath);
  if (!from) return; // 旧文件不在插件目录，无需跟随
  if (!to) {
    panelLog("info", "工作流移出插件目录，旧 .psapi 保留", { from: oldPath, to: newPath });
    return;
  }
  if (from.category === to.category && from.name === to.name) return;
  await request("/move", {
    method: "POST",
    body: JSON.stringify({
      from: { category: from.category, name: from.name },
      to: { category: to.category, name: to.name },
      overwrite: true,
      files: ["api"],
    }),
  });
  state.message = `已跟随重命名：${to.name}`;
  panelLog("info", "跟随重命名移动 .psapi", {
    from: `${from.category}/${from.name}`,
    to: `${to.category}/${to.name}`,
  });
  refresh(false);
}

/** 包装前端改名方法，拿到旧/新路径 */
async function installRenameHook() {
  const service = app.extensionManager?.workflow;
  if (!service || typeof service.renameWorkflow !== "function") {
    panelLog("warn", "前端没有 renameWorkflow，重命名不会跟随");
    return false;
  }
  if (service.__psctRenameHooked) return true;
  const original = service.renameWorkflow.bind(service);
  service.renameWorkflow = async function (workflow, newPath) {
    const oldPath = String(workflow?.path || "");
    const result = await original(workflow, newPath);
    try {
      const nextPath = String(workflow?.path || newPath || "");
      await followRename(oldPath, nextPath);
    } catch (error) {
      panelLog("error", "跟随重命名失败", { oldPath, error: String(error?.message || error) });
    }
    return result;
  };
  service.__psctRenameHooked = true;
  panelLog("info", "重命名跟随已就绪");
  return true;
}

/** 测试按钮：检查 hook + 当前工作流路径，并立刻同步一次 */
function hasLegacyFileName(name) {
  const value = String(name || "").trim();
  return (
    /^#\s*\d*\s*/.test(value) ||
    /^\d{2}(?=\D)/.test(value) ||
    /^api[_\s-]/i.test(value) ||
    /\[[^\]]*\]/.test(value)
  );
}

/** 更新已有插件工作流前的完整性提示 */
function workflowReadinessWarnings() {
  const ordered = executionOrder();
  const warnings = [];
  if (!findImageNode(ordered)) {
    warnings.push(
      t(
        "hintMain",
        "没有起点加载图像节点：文生图可忽略；要在 PS 里框选生成，请在开放参数弹窗中把图像节点设为“起点”"
      )
    );
  }
  if (!collectParams().params.length) {
    warnings.push(t("hintParams", "建议开放随机种子参数（例如标题 #01 随机种子 [seed]），方便抽卡"));
  }
  if (!findOutputNode(ordered)) {
    warnings.push(t("noOutput", "最终节点必须是“预览图像”"));
  }
  return warnings;
}

function openWorkflowReadinessDialog(warnings) {
  return new Promise((resolve) => {
    const { overlay, body, footer, close } = createDialogFrame({
      id: "psct-workflow-readiness-dialog",
      title: t("readinessTitle", "更新前检查"),
    });
    const intro = document.createElement("div");
    intro.className = "ps-v2-muted";
    intro.style.lineHeight = "1.6";
    intro.textContent = t("readinessIntro", "当前工作流存在以下情况：");
    body.appendChild(intro);
    const list = document.createElement("ul");
    list.style.cssText = "margin:6px 0 4px 18px;padding:0;line-height:1.7;";
    for (const warning of warnings) {
      const item = document.createElement("li");
      item.textContent = warning;
      list.appendChild(item);
    }
    body.appendChild(list);

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ps-v2-btn";
    cancel.textContent = t("readinessCancel", "返回修改");
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "ps-v2-btn ps-v2-btn-primary";
    confirm.textContent = t("readinessContinue", "仍然更新");
    footer.append(cancel, confirm);

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeyDown);
      overlay.remove();
      resolve(result);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish(false);
    };
    close.addEventListener("click", () => finish(false));
    cancel.addEventListener("click", () => finish(false));
    confirm.addEventListener("click", () => finish(true));
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) finish(false);
    });
    document.addEventListener("keydown", onKeyDown);
    document.body.appendChild(overlay);
    confirm.focus();
  });
}

async function promptSaveWorkflowName({ info, name, category }) {
  const currentName = String(info?.title || name || "").trim();
  const defaultName = info?.path ? cleanLegacyWorkflowName(currentName) || currentName : "";
  const categoryData = state.categories.find((item) => item.name === category);
  const existingNames = (categoryData?.workflows || [])
    .map((workflow) => workflow.name)
    .filter((item) => !info?.inPlugin || item !== currentName);
  return openTextInputDialog({
    id: "psct-save-workflow-dialog",
    title: t("saveWorkflow", "保存工作流"),
    label: t("fileName", "文件名"),
    value: defaultName,
    source: info?.path
      ? t("currentFileName", "当前文件名：{name}", { name: currentName })
      : t("noFileName", "当前工作流还没有文件名"),
    confirmText: t("save", "保存"),
    validate: (value) =>
      validateEntryName(value, {
        existingNames: info?.inPlugin ? existingNames : [],
      }),
  });
}

async function renameActiveWorkflowFile(info, name, category) {
  const store = app.extensionManager?.workflow;
  const active = store?.activeWorkflow;
  const currentName = info?.parsed?.name || info?.title || "";
  if (!store || !active || currentName === name) return;
  if (typeof store.renameWorkflow !== "function") {
    throw new Error(t("frontendNoRename", "当前前端不支持重命名工作流"));
  }
  await store.renameWorkflow(active, workflowPathOf(category, name));
  await syncFrontendWorkflows();
}

async function saveWorkflow(draftName, draftCategory) {
  const category = (draftCategory || state.category || "").trim();
  const initialInfo = currentWorkflowInfo();
  let name = (draftName || activeWorkflowName() || initialInfo.title || "").trim();

  const issues = await refreshIssues();
  const noOutputText = t("noOutput", "最终节点必须是“预览图像”");
  const blockingIssues = issues.filter((issue) => issue !== noOutputText);
  if (blockingIssues.length || (issues.length && !initialInfo.inPlugin)) {
    const reason = (blockingIssues.length ? blockingIssues : issues)[0];
    state.message = t("cannotExportPending", "⚠ 暂时不能导出，请先处理：{issues}", {
      issues: (blockingIssues.length ? blockingIssues : issues).join(t("listSeparator", "；")),
    });
    markSaveResult("error", t("notSaved", "未保存：{reason}", { reason }));
    renderPanel();
    return;
  }

  state.category = category;
  const needsNamePrompt = !initialInfo.path || hasLegacyFileName(name);
  if (needsNamePrompt) {
    const selectedName = await promptSaveWorkflowName({ info: initialInfo, name, category });
    if (!selectedName) return;
    name = selectedName;
  }
  if (!name) {
    state.message = t("pleaseEnterWorkflowName", "请填写工作流名称");
    markSaveResult("error", t("notSaved", "未保存：{reason}", { reason: t("noWorkflowName", "没有工作流名称") }));
    renderPanel();
    return;
  }

  let currentInfo = currentWorkflowInfo();
  try {
    if (
      currentInfo.inPlugin &&
      currentInfo.parsed &&
      currentInfo.parsed.name !== name &&
      hasLegacyFileName(currentInfo.parsed.name)
    ) {
      await renameActiveWorkflowFile(currentInfo, name, category);
      currentInfo = currentWorkflowInfo();
    }
  } catch (error) {
    state.message = t("renameBeforeSaveFailed", "保存前重命名工作流失败：{error}", { error: error.message || error });
    markSaveResult("error", t("notSaved", "未保存：{reason}", { reason: error.message || error }));
    renderPanel();
    return;
  }

  const openSavedAfterExport = !currentInfo.inPlugin;
  const existed = Boolean(
    currentInfo.inPlugin &&
      currentInfo.parsed &&
      currentInfo.parsed.category === category &&
      currentInfo.parsed.name === name
  );
  if (currentInfo.inPlugin) {
    const warnings = workflowReadinessWarnings();
    if (warnings.length && !(await openWorkflowReadinessDialog(warnings))) return;
  }
  const outcome = await runAction(async () => {
    await ensureClassSpecs();
    await ensureParamNameTranslations();
    const promptResult = await app.graphToPrompt();
    const meta = buildExportMeta(name, promptResult.output);
    const result = await request("/export", {
      method: "POST",
      body: JSON.stringify({
        category,
        name,
        overwrite: true,
        update: existed,
        workflow: app.graph.serialize(),
        prompt: promptResult.output,
        meta,
      }),
    });
    await syncFrontendWorkflows();
    return result;
  }, existed ? t("updated", "已更新") : t("saved", "已保存"));
  const exposedNote = state.exposedNodeCount
    ? t("exposedNote", "（开放参数节点 {count} 个）", { count: state.exposedNodeCount })
    : "";
  const ignoredNote = state.ignoredExposedNodes
    ? t("ignoredNote", "（已忽略 {count} 个未参与执行的开放参数节点）", { count: state.ignoredExposedNodes })
    : "";
  if (outcome.ok) {
    state.forceActions = false;
    if (openSavedAfterExport) {
      const opened = await openPluginWorkflow(category, name);
      markSaveResult(
        opened ? "success" : "error",
        opened
          ? (existed
              ? t("updatedToPluginOpened", "已更新「{name}」到 Photoshop 插件端，并打开新版工作流", { name })
              : t("savedToPluginOpened", "已保存「{name}」到 Photoshop 插件端，并打开新版工作流", { name })) + exposedNote + ignoredNote
          : t("savedToPluginOpenFailed", "已保存「{name}」到 Photoshop 插件端，但自动打开新版失败，请手动打开", { name }) + exposedNote + ignoredNote
      );
      return;
    }
  }
  markSaveResult(
    outcome.ok ? "success" : "error",
    outcome.ok
      ? (existed
          ? t("updatedToPlugin", "已更新「{name}」到 Photoshop 插件端", { name })
          : t("savedToPlugin", "已保存「{name}」到 Photoshop 插件端", { name })) + exposedNote + ignoredNote
      : t("saveFailed", "保存失败：{error}", { error: outcome.error })
  );
}

async function collectIssues() {
  await ensureClassSpecs();
  const ordered = executionOrder();
  const { params, warnings } = collectParams();
  const issues = [];
  const hints = [...warnings];

  // 唯一的硬性条件：最终输出节点必须是“预览图像”或 SaveImageWebsocket
  const output = findOutputNode(ordered);
  const outputNode = output ? graphNodeById(output.nodeId) : null;
  if (!output) {
    issues.push(t("noOutput", "最终节点必须是“预览图像”"));
  }

  const mainNodes = nodeList().filter((node) => isMainNode(node));
  if (mainNodes.length > 1) {
    issues.push(t("multiMain", "只能有一个起点节点，请取消多余的起点标记"));
  }
  if (mainNodes.length === 1 && outputNode) {
    const main = mainNodes[0];
    const mainType = String(main.comfyClass || main.type || "");
    if (mainType !== "LoadImage") {
      issues.push(t("mainNotLoadImage", "起点节点必须是“加载图像”节点"));
    } else if (!isNodeUpstreamOf(main.id, outputNode)) {
      issues.push(
        t(
          "mainNotUpstream",
          "起点节点「{name}」没有连接到输出链路，PS 选区不会参与执行",
          { name: main.title || main.id }
        )
      );
    }
  }

  // 旧标题 main 提示
  for (const image of collectImages(nodeList())) {
    if (!image.isMain && String(image.title || "").trim().toLowerCase() === "main") {
      hints.push(
        t(
          "hintOldMain",
          "「{name}」是旧标题 main，V2 已不生效；请重新设为“起点”或改成普通名称",
          { name: image.title }
        )
      );
    }
  }

  // 以下是建议，不阻止保存
  if (!findImageNode(ordered)) {
    hints.push(
      t(
        "hintMain",
        "没有起点加载图像节点：文生图可忽略；要在 PS 里框选生成，请在开放参数弹窗中把图像节点设为“起点”"
      )
    );
  }
  if (!params.length) {
    hints.push(t("hintParams", "建议开放随机种子参数（例如标题 #01 随机种子 [seed]），方便抽卡"));
  }
  for (const node of params) {
    if (!node.items.length) hints.push(`${node.displayTitle}：${t("unmatched", "找不到同名参数")}`);
  }

  state.issues = issues;
  state.hints = hints;
  return issues;
}

async function refreshIssues() {
  try {
    return await collectIssues();
  } catch (error) {
    state.issues = [];
    return [];
  }
}

async function runAction(action, successMessage) {
  if (state.busy) return { ok: false, error: t("processing", "正在处理中") };
  state.busy = true;
  let outcome = { ok: true, error: "" };
  try {
    await action();
    state.message = successMessage;
  } catch (error) {
    outcome = { ok: false, error: error.message || String(error) };
    state.message = t("failed", "失败：{error}", { error: outcome.error });
  } finally {
    state.busy = false;
    await refresh(false);
  }
  return outcome;
}

/* ------------------------------------------------------------ 注册面板 */

let container = null;

function renderPanel() {
  installPsctBadgeCursor();
  refreshTerminalNode();
  applyAllPsctWidgetColors();
  if (container) render(container);
}

function buildPanel(element) {
  if (container === element && state.panelBuilt && element.childElementCount) return;
  injectStyle();
  installPsctBadgeCursor();
  syncAllPsctBadges();
  container = element;
  state.panelBuilt = true;
  refresh(true);
  startWorkflowWatch();
}

/** 每秒看一眼当前打开的工作流，切换/改名时刷新面板与问题列表 */
function startWorkflowWatch() {
  stopWorkflowWatch();
  workflowWatchTimer = setInterval(() => {
    const signature = graphSignature();
    if (signature === state.watchedSignature) return;
    state.watchedSignature = signature;
    state.exportCategory = "";
    state.scrollActivePending = true;
    state.forceActions = false;
    state.descriptionEditing = false;
    refreshIssues().finally(() => loadParamOrder().finally(() => renderPanel()));
  }, 1000);
}

function stopWorkflowWatch() {
  if (workflowWatchTimer) {
    clearInterval(workflowWatchTimer);
    workflowWatchTimer = null;
  }
}

/* ------------------------------------------------ 悬浮工具条：一键开放参数 */

/** 当前画布选中的节点（只保留带 widget 的普通节点） */
function selectedExposableNodes() {
  const canvas = app.canvas;
  const items = canvas?.selectedItems
    ? Array.from(canvas.selectedItems)
    : Object.values(canvas?.selected_nodes || {});
  return items.filter(
    (item) =>
      item &&
      item.id != null &&
      Array.isArray(item.widgets) &&
      item.widgets.length > 0
  );
}

/** 已开放参数的 widget 名称显示蓝色（只改名称，值保持原色） */
function markPsctWidgetBlue(widget, exposed) {
  if (!widget) return;
  if (exposed) {
    // 子图投影对象可能被重新创建/属性被宿主清除，每次都重新定义
    try {
      Object.defineProperty(widget, "secondary_text_color", {
        configurable: true,
        get: () => "#4ea1ff",
      });
      Object.defineProperty(widget, "text_color", {
        configurable: true,
        get: () => "#4ea1ff",
      });
      widget.__psctBlueName = true;
    } catch (error) {
      /* ignore */
    }
  } else if (!exposed && widget.__psctBlueName) {
    try {
      delete widget.secondary_text_color;
      delete widget.text_color;
    } catch (error) {
      /* ignore */
    }
    widget.__psctBlueName = false;
  }
}

const psctPatchedWidgetProtos = new WeakSet();

function installPsctWidgetDrawColorHook() {
  for (const node of nodeList()) {
    for (const widget of nodeWidgetObjects(node)) {
      let proto = Object.getPrototypeOf(widget);
      while (proto && proto !== Object.prototype) {
        if (typeof proto.drawTruncatingText === "function") {
          if (!psctPatchedWidgetProtos.has(proto)) {
            const original = proto.drawTruncatingText;
            proto.drawTruncatingText = function (options) {
              const owner = this?._node || this?.node;
              const exposed =
                owner?.isSubgraphNode?.() &&
                isExposedNode(owner) &&
                (() => {
                  const names = new Set(
                    filteredWidgetNames(owner).map((name) => String(name).toLowerCase())
                  );
                  return (
                    names.has(String(this.name || "").toLowerCase()) ||
                    names.has(String(this.label || "").toLowerCase())
                  );
                })();
              if (!exposed) return original.call(this, options);
              const previousSecondary = Object.getOwnPropertyDescriptor(this, "secondary_text_color");
              const previousValue = Object.getOwnPropertyDescriptor(this, "text_color");
              try {
                Object.defineProperty(this, "secondary_text_color", {
                  configurable: true,
                  get: () => "#4ea1ff",
                });
                Object.defineProperty(this, "text_color", {
                  configurable: true,
                  get: () => "#4ea1ff",
                });
              } catch (error) {
                return original.call(this, options);
              }
              try {
                return original.call(this, options);
              } finally {
                try {
                  if (previousSecondary) Object.defineProperty(this, "secondary_text_color", previousSecondary);
                  else delete this.secondary_text_color;
                  if (previousValue) Object.defineProperty(this, "text_color", previousValue);
                  else delete this.text_color;
                } catch (error) {
                  /* ignore */
                }
              }
            };
            psctPatchedWidgetProtos.add(proto);
          }
          break;
        }
        proto = Object.getPrototypeOf(proto);
      }
    }
  }
}

function installPsctSubgraphDrawColor() {
  installPsctWidgetDrawColorHook();
}

function applyPsctWidgetColors(node) {
  const widgets = nodeWidgetObjects(node);
  if (!widgets.length) return;
  const names = new Set(
    filteredWidgetNames(node).map((name) => String(name).toLowerCase())
  );
  installPsctSubgraphDrawColor(node);
  for (const widget of widgets) {
    if (!widget) continue;
    const exposed =
      names.has(String(widget.name || "").toLowerCase()) ||
      names.has(String(widget.label || "").toLowerCase());
    markPsctWidgetBlue(widget, exposed);
    if (!exposed || !node.isSubgraphNode?.()) continue;
    // 子图提升控件是投影对象，实际绘制使用内部节点的具体控件；同步染色。
    const target = resolveSubgraphParamTarget(node, widget);
    if (!target || target.nodeId === String(node.id)) continue;
    const innerId = String(target.nodeId).split(":").pop();
    const inner = node.subgraph?.getNodeById?.(innerId);
    const innerWidget = (inner?.widgets || []).find(
      (entry) => String(entry?.name || "").toLowerCase() === String(target.key || "").toLowerCase()
    );
    markPsctWidgetBlue(innerWidget, true);
  }
  syncPsctBadges(node);
  schedulePsctWidgetLabelStyles();
}

function graphStructureSignature() {
  const graph = app.graph;
  const nodeCount = graph?._nodes?.length || graph?.nodes?.length || 0;
  const linkCount = graph?.links?.size ?? graph?.links?.length ?? 0;
  return `${nodeCount}:${linkCount}:${graph?._version ?? graph?.version ?? ""}`;
}

function refreshTerminalNode() {
  state.terminalSignature = graphStructureSignature();
  state.terminalNodeId = "";
  try {
    const output = findOutputNode(executionOrder());
    const node = output
      ? nodeList().find((item) => String(item.id) === String(output.nodeId))
      : null;
    const type = String(node?.comfyClass || node?.type || "");
    const hasMain = nodeList().some((item) => isMainNode(item));
    if (
      output &&
      type === "PreviewImage" &&
      (collectParams().params.length > 0 || hasMain)
    ) {
      state.terminalNodeId = String(output.nodeId);
    }
  } catch (error) {
    state.terminalNodeId = "";
  }
  syncAllPsctBadges();
}

function isTerminalNode(node) {
  return Boolean(state.terminalNodeId) && String(node?.id) === state.terminalNodeId;
}

function psctBadgeEntry(node) {
  const terminal = isTerminalNode(node);
  const main = isMainNode(node);
  if (!main && !terminal && !isExposedNode(node)) return null;
  const role = main ? t("roleStart", "起点") : terminal ? t("roleEnd", "终点") : "";
  const isLoadImageNode = String(node.comfyClass || node.type || "") === "LoadImage";
  const defaultIgnore =
    !main &&
    !terminal &&
    !isLoadImageNode &&
    node?.properties?.psct?.defaultIgnore === true;
  const clickable = !terminal;
  const options = {
    text: role ? `PSCT·${role}` : "PSCT",
    fgColor: role ? "#2f8f46" : defaultIgnore ? "#ff4fd8" : "#4ea1ff",
    bgColor: role
      ? "rgba(24,46,28,.95)"
      : defaultIgnore
        ? "rgba(62,17,48,.95)"
        : "rgba(18,34,52,.95)",
    ...(clickable
      ? {
          "data-psct-badge": "true",
          onClick: (event) => {
            event?.stopPropagation?.();
            try {
              app.canvas?.selectNode?.(node, false);
            } catch (error) {
              /* ignore */
            }
            openExposeDialog([node]);
          },
        }
      : {}),
  };
  const Badge = globalThis.LGraphBadge;
  const badge = Badge ? new Badge(options) : { ...options, boundingRect: [0, 0, 0, 0] };
  badge.__psctBadge = true;
  if (clickable) badge["data-psct-badge"] = "true";
  return badge;
}

function installPsctBadgeAccessor(node) {
  if (node.__psctBadgeAccessor) return;
  const initial = Array.isArray(node.badges) ? node.badges : [];
  let base = initial.filter((badge) => !badge?.__psctBadge);
  let cachedKey = "";
  let cachedEntry = null;
  Object.defineProperty(node, "badges", {
    configurable: true,
    get() {
      const psct = node.properties?.psct || {};
      const params = Array.isArray(psct.params) ? psct.params.join("\u0001") : "";
      const key = `${Boolean(psct.main)}|${Boolean(psct.exposed)}|${Boolean(psct.defaultIgnore)}|${params}|${isTerminalNode(node)}`;
      if (key !== cachedKey) {
        cachedKey = key;
        cachedEntry = psctBadgeEntry(node);
      }
      const others = base.filter((badge) => !badge?.__psctBadge);
      return cachedEntry ? [...others, cachedEntry] : others;
    },
    set(value) {
      base = Array.isArray(value) ? value.filter((badge) => !badge?.__psctBadge) : [];
    },
  });
  node.__psctBadgeAccessor = true;
}

function syncPsctBadges(node) {
  if (!node) return;
  installPsctBadgeAccessor(node);
  try {
    node.setDirtyCanvas?.(true, true);
    app.canvas?.setDirty?.(true, true);
  } catch (error) {
    /* ignore */
  }
}

function psctBadgeAtScreen(event) {
  const canvas = app.canvas;
  const element = canvas?.canvas;
  if (!element) return null;
  const bounds = element.getBoundingClientRect();
  const scale = canvas.ds?.scale || 1;
  const offset = canvas.ds?.offset || [0, 0];
  const graphX = (event.clientX - bounds.left) / scale - offset[0];
  const graphY = (event.clientY - bounds.top) / scale - offset[1];
  for (const node of nodeList()) {
    for (const badge of Array.isArray(node.badges) ? node.badges : []) {
      if (!badge?.__psctBadge || typeof badge.onClick !== "function") continue;
      const rect = badge.boundingRect;
      if (!Array.isArray(rect) || rect.length < 4) continue;
      const left = node.pos[0] + rect[0];
      const top = node.pos[1] + rect[1];
      if (
        graphX >= left &&
        graphX <= left + rect[2] &&
        graphY >= top &&
        graphY <= top + rect[3]
      ) {
        return badge;
      }
    }
  }
  return null;
}

function installPsctBadgeCursor() {
  const element = app.canvas?.canvas;
  if (!element || element.__psctCursorBound) return;
  element.__psctCursorBound = true;
  let previousCursor = "";
  const restore = () => {
    if (!element.__psctPointerCursor) return;
    element.style.removeProperty("cursor");
    element.style.cursor = previousCursor;
    element.__psctPointerCursor = false;
  };
  const update = (event) => {
    if (psctBadgeAtScreen(event)) {
      if (!element.__psctPointerCursor) {
        previousCursor = element.style.cursor;
        element.style.setProperty("cursor", "pointer", "important");
        element.__psctPointerCursor = true;
      }
    } else {
      restore();
    }
  };
  element.addEventListener("pointermove", update);
  element.addEventListener("mousemove", update);
  element.addEventListener("pointerleave", restore);
  element.addEventListener("mouseleave", restore);
}

function syncAllPsctBadges() {
  for (const node of nodeList()) syncPsctBadges(node);
}

function isExposedNode(node) {
  return Boolean(node?.properties?.psct?.exposed || node?.properties?.psct?.main);
}

function plainNodeTitle(title, fallback) {
  return String(title || "").trim() || fallback || t("parameter", "参数");
}

/** 打开 PSCT 侧边栏 tab（悬浮面板里的“打开 PSCT 面板”链接用） */
function openPsctPanel() {
  const id = "ps-comfy-tiheaven-v2";
  const store = app.extensionManager?.sidebarTab;
  if (store?.activeSidebarTabId === id) return;
  if (typeof store?.toggleSidebarTab === "function") {
    store.toggleSidebarTab(id);
    return;
  }
  app.extensionManager?.command?.execute(`Workspace.ToggleSidebarTab.${id}`);
}

/** 节点上可暴露的 widget（去掉 control_after_generate 与不参与序列化的控件） */
function nodeWidgetObjects(node) {
  const widgets = [];
  const seen = new Set();
  const push = (widget) => {
    if (!widget || !widget.name || seen.has(widget)) return;
    seen.add(widget);
    widgets.push(widget);
  };
  for (const widget of node?.widgets || []) push(widget);
  // 子图提升控件可能是 input 上的投影对象；保留所有对象用于染色，
  // 列表展示时再按控件名去重。
  for (const input of node?.inputs || []) {
    push(input?.widget);
    push(input?._widget);
  }
  return widgets;
}

function dedupeWidgetsByName(widgets) {
  const result = [];
  const seenNames = new Set();
  for (const widget of widgets || []) {
    if (!widget?.name) continue;
    const name = String(widget.name).toLowerCase();
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    result.push(widget);
  }
  return result;
}

function widgetEntries(node) {
  return dedupeWidgetsByName(nodeWidgetObjects(node))
    .filter(
      (widget) =>
        widget &&
        widget.name &&
        !(widget.options && widget.options.serialize === false) &&
        String(widget.name).toLowerCase() !== "control_after_generate"
    )
    .map((widget) => ({
      name: String(widget.name),
      label: String(widget.label || widget.name),
    }));
}

/** 当前标题里方括号过滤到的 widget；未暴露返回空，无方括号返回全部 */
function filteredWidgetNames(node) {
  const entries = widgetEntries(node);
  const filters = exposedParamNames(node);
  if (filters === undefined) return [];
  if (filters === null) return entries.map((entry) => entry.name);
  const wanted = filters.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
  return entries
    .filter(
      (entry) =>
        wanted.includes(entry.name.toLowerCase()) || wanted.includes(entry.label.toLowerCase())
    )
    .map((entry) => entry.name);
}

/** 当前前端语言（zh / en ...） */
function frontendLocale() {
  try {
    const setting = app?.ui?.settings?.getSettingValue?.("Comfy.Locale");
    const stored = globalThis.localStorage?.getItem("Comfy.Locale");
    return String(setting || stored || "").toLowerCase();
  } catch (error) {
    return "";
  }
}

/** 常见节点的中文名兜底（ComfyUI 自带翻译没有暴露给扩展） */
const ZH_NODE_TITLES = {
  LoadImage: "加载图像",
  PreviewImage: "预览图像",
  SaveImage: "保存图像",
  KSampler: "K采样器",
  CLIPTextEncode: "CLIP文本编码器",
};

/** 取消开放后恢复的节点名：有自定义标题用自定义，否则按前端语言取中文或英文 */
function restoredNodeTitle(node) {
  const raw = String(node.title || "").trim();
  const base = raw.trim();
  if (base && base !== String(node.type || "")) return base;
  const type = String(node.type || "");
  if (frontendLocale().startsWith("zh")) {
    if (ZH_NODE_TITLES[type]) return ZH_NODE_TITLES[type];
    const registered = globalThis.LiteGraph?.registered_node_types?.[type];
    const registeredTitle = String(registered?.title || "");
    if (/[\u4e00-\u9fff]/.test(registeredTitle)) return registeredTitle;
  }
  return type || base || t("node", "节点");
}

const PSCT_WIDGET_LABEL_STYLE_ID = "psct-widget-label-colors";
let psctWidgetLabelStylePending = false;

function cssAttributeValue(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\a ");
}

function updatePsctWidgetLabelStyles() {
  let style = document.getElementById(PSCT_WIDGET_LABEL_STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = PSCT_WIDGET_LABEL_STYLE_ID;
    document.head.appendChild(style);
  }
  const rules = [];
  for (const node of nodeList()) {
    if (!isExposedNode(node) || isMainNode(node)) continue;
    const names = new Set(filteredWidgetNames(node).map((name) => String(name).toLowerCase()));
    for (const widget of nodeWidgetObjects(node)) {
      if (!widget?.name) continue;
      const exposed =
        names.has(String(widget.name).toLowerCase()) ||
        names.has(String(widget.label || "").toLowerCase());
      if (!exposed) continue;
      const targets = [{ nodeId: String(node.id), name: widget.name }];
      if (node.isSubgraphNode?.()) {
        const target = resolveSubgraphParamTarget(node, widget);
        if (target?.nodeId && target.nodeId !== String(node.id)) {
          targets.push({ nodeId: target.nodeId, name: target.key });
        }
      }
      for (const target of targets) {
        rules.push(
          `[data-node-id="${cssAttributeValue(target.nodeId)}"] ` +
            `[data-widget-name="${cssAttributeValue(target.name)}"] ` +
            `[data-testid="widget-layout-field-label"] { color: #4ea1ff !important; }`
        );
      }
    }
  }
  style.textContent = rules.join("\n");
  paintPsctDomLabels();
}

function cssEscape(value) {
  if (globalThis.CSS?.escape) return CSS.escape(String(value));
  return String(value).replace(/["\\]/g, "\\$&");
}

/** 部分前端版本的 label 是 DOM；CSS 不生效时直接写内联色 */
function paintPsctDomLabels() {
  try {
    for (const element of document.querySelectorAll("[data-psct-blue-label]")) {
      element.style.removeProperty("color");
      element.removeAttribute("data-psct-blue-label");
    }
    for (const node of nodeList()) {
      if (!isExposedNode(node) || isMainNode(node)) continue;
      const names = new Set(
        filteredWidgetNames(node).map((name) => String(name).toLowerCase())
      );
      for (const widget of nodeWidgetObjects(node)) {
        if (!widget?.name) continue;
        const exposed =
          names.has(String(widget.name).toLowerCase()) ||
          names.has(String(widget.label || "").toLowerCase());
        if (!exposed) continue;
        const targets = [{ nodeId: String(node.id), name: widget.name }];
        if (node.isSubgraphNode?.()) {
          const target = resolveSubgraphParamTarget(node, widget);
          if (target?.nodeId && target.nodeId !== String(node.id)) {
            targets.push({ nodeId: target.nodeId, name: target.key });
          }
        }
        for (const target of targets) {
          const selector =
            `[data-node-id="${cssEscape(target.nodeId)}"] ` +
            `[data-widget-name="${cssEscape(target.name)}"] ` +
            `[data-testid="widget-layout-field-label"]`;
          for (const label of document.querySelectorAll(selector)) {
            label.style.setProperty("color", "#4ea1ff", "important");
            label.setAttribute("data-psct-blue-label", "1");
          }
        }
      }
    }
  } catch (error) {
    /* DOM 版 label 不存在时忽略 */
  }
}

function schedulePsctWidgetLabelStyles() {
  if (psctWidgetLabelStylePending) return;
  psctWidgetLabelStylePending = true;
  const run = () => {
    psctWidgetLabelStylePending = false;
    try {
      updatePsctWidgetLabelStyles();
    } catch (error) {
      /* ignore */
    }
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else setTimeout(run, 0);
}

function applyAllPsctWidgetColors() {
  try {
    for (const item of nodeList()) applyPsctWidgetColors(item);
  } catch (error) {
    /* ignore */
  }
}

function markGraphChanged() {
  refreshTerminalNode();
  try {
    for (const item of nodeList()) applyPsctWidgetColors(item);
  } catch (error) {
    /* ignore */
  }
  try {
    app.graph?.setDirtyCanvas?.(true, true);
  } catch (error) {
    /* ignore */
  }
  try {
    app.extensionManager?.workflow?.activeWorkflow?.changeTracker?.checkState?.();
  } catch (error) {
    /* ignore */
  }
  try {
    refreshIssues().finally(() => renderPanel());
  } catch (error) {
    /* ignore */
  }
}

/** 弹窗里节点标题的展示文案：main 不加“未开放”后缀 */
/** 弹窗标题只显示节点名；参数列表已经单独列出，不再显示 [a,b,c] */
function exposeDialogTitle(node) {
  return describeExposeNodeTitle(node);
}

function describeExposeNodeTitle(node) {
  const title = String(node.title || node.type || "");
  if (isExposedNode(node)) return plainNodeTitle(title, node.type);
  return `${restoredNodeTitle(node)}${t("exposeNotExposed", "（未开放）")}`;
}

function closeExposeDialog() {
  const overlay = document.getElementById("psct-expose-dialog");
  if (!overlay) return;
  overlay.__psctCleanup?.();
  overlay.remove();
}

/** 复选框 → properties.psct；节点标题保持普通名称，不写 # / [参数] */
function applyExposedFilter(node, checkedNames, defaultIgnore = false) {
  if (!node.properties) node.properties = {};
  if (checkedNames.length === 0) {
    delete node.properties.psct;
    node.title = restoredNodeTitle(node);
    return;
  }
  node.properties.psct = {
    exposed: true,
    params: checkedNames.map((name) => String(name)),
    defaultIgnore: Boolean(defaultIgnore),
    version: 1,
  };
  node.title = plainNodeTitle(node.title, node.type);
}

function openExposeDialog(nodes) {
  closeExposeDialog();
  if (!nodes.length) return;

  const overlay = document.createElement("div");
  overlay.id = "psct-expose-dialog";
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;";

  const panel = document.createElement("div");
  panel.style.cssText =
    "width:min(380px,92vw);min-width:min(300px,92vw);max-height:75vh;background:rgba(37,37,37,0.9);color:#ddd;" +
    "border:1px solid #444;border-radius:8px;box-shadow:0 14px 36px rgba(0,0,0,.55);" +
    "display:flex;flex-direction:column;overflow:hidden;font-size:12px;";

  const header = document.createElement("div");
  header.style.cssText =
    "display:flex;align-items:center;justify-content:space-between;padding:10px 12px;" +
    "border-bottom:1px solid #3a3a3a;font-weight:bold;font-size:13px;cursor:move;user-select:none;";
  const headerLeft = document.createElement("span");
  headerLeft.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;";
  const headerIcon = document.createElement("i");
  headerIcon.className = "psct-icon";
  headerIcon.style.cssText = "width:16px;height:16px;";
  const headerTitle = document.createElement("span");
  headerTitle.textContent = t("exposeTitle", "设置开放参数至Photoshop插件端(PSCT)");
  headerTitle.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  headerLeft.appendChild(headerIcon);
  headerLeft.appendChild(headerTitle);
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "×";
  closeButton.title = t("close", "关闭");
  closeButton.style.cssText =
    "background:transparent;border:none;color:#bbb;font-size:18px;line-height:1;cursor:pointer;padding:0 4px;";
  closeButton.addEventListener("click", closeExposeDialog);
  header.appendChild(headerLeft);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const body = document.createElement("div");
  body.style.cssText = "padding:10px 12px;overflow-y:auto;";

  for (const node of nodes) {
    const section = document.createElement("div");
    section.style.cssText = "margin-bottom:14px;";

    const nodeTitle = document.createElement("div");
    nodeTitle.textContent = exposeDialogTitle(node);
    nodeTitle.title = describeExposeNodeTitle(node);
    nodeTitle.style.cssText =
      "font-weight:bold;color:#fff;margin:0 0 6px;padding:4px 6px;border-radius:4px;" +
      "background:transparent;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    section.appendChild(nodeTitle);

    const isLoadImage = String(node.comfyClass || node.type || "") === "LoadImage";
    const isMainNow = isMainNode(node);
    const isTerminalNow = isTerminalNode(node);
    const paramInputs = [];
    const paramRows = [];
    const checked = new Set(filteredWidgetNames(node));
    let defaultIgnoreInput = null;
    const setParamsDisabled = (disabled) => {
      for (const input of paramInputs) input.disabled = disabled;
      for (const row of paramRows) row.style.opacity = disabled ? "0.5" : "1";
      if (defaultIgnoreInput) {
        defaultIgnoreInput.disabled = disabled || isTerminalNow;
      }
    };

    const defaultIgnoreRow = document.createElement("label");
    defaultIgnoreRow.style.cssText =
      "display:flex;align-items:center;gap:6px;padding:4px 6px;margin:0 0 6px;" +
      "background:rgba(255,255,255,.06);border-radius:4px;user-select:none;" +
      "cursor:pointer;font-size:12px;";
    defaultIgnoreInput = document.createElement("input");
    defaultIgnoreInput.type = "checkbox";
    defaultIgnoreInput.checked = node?.properties?.psct?.defaultIgnore === true;
    defaultIgnoreInput.disabled = isMainNow || isTerminalNow;
    defaultIgnoreInput.style.cssText = "margin:0;";
    const defaultIgnoreLabel = document.createElement("span");
    defaultIgnoreLabel.textContent = t(
      "exposeDefaultIgnore",
      "在 Photoshop 端默认忽略此节点"
    );
    defaultIgnoreInput.addEventListener("change", () => {
      applyExposedFilter(node, [...checked], defaultIgnoreInput.checked);
      markGraphChanged();
    });
    defaultIgnoreRow.appendChild(defaultIgnoreInput);
    defaultIgnoreRow.appendChild(defaultIgnoreLabel);
    section.appendChild(defaultIgnoreRow);
    if (isLoadImage) {
      defaultIgnoreRow.remove();
      defaultIgnoreInput = null;
    }

    if (isLoadImage) {
      const mainRow = document.createElement("label");
      mainRow.style.cssText =
        "display:flex;align-items:center;gap:6px;padding:4px 6px;margin:0 0 6px;cursor:pointer;" +
        "background:rgba(255,255,255,.06);border-radius:4px;user-select:none;";
      const mainInput = document.createElement("input");
      mainInput.type = "checkbox";
      mainInput.checked = isMainNow;
      mainInput.style.cssText = "margin:0;";
      const mainLabel = document.createElement("span");
      mainLabel.textContent = t("exposeMain", "设为 起点（Photoshop把选区图像传输到此节点）");
      mainLabel.style.cssText = "font-size:12px;";
      mainInput.addEventListener("change", () => {
        if (mainInput.checked) {
          // 同一工作流只允许一个起点
          for (const other of nodeList()) {
            if (other === node || !isMainNode(other)) continue;
            if (other.__psctPrevPsct) other.properties.psct = other.__psctPrevPsct;
            else {
              delete other.properties.psct.main;
              if (!other.properties.psct.exposed) delete other.properties.psct;
            }
            other.__psctPrevPsct = null;
            other.__psctPrevCaptured = false;
          }
          if (!node.__psctPrevCaptured) {
            node.__psctPrevPsct = node.properties?.psct
              ? JSON.parse(JSON.stringify(node.properties.psct))
              : null;
            node.__psctPrevCaptured = true;
          }
          if (!node.properties) node.properties = {};
          node.properties.psct = { main: true, exposed: false, params: [], version: 1 };
        } else {
          if (node.__psctPrevCaptured) {
            if (node.__psctPrevPsct) node.properties.psct = node.__psctPrevPsct;
            else delete node.properties.psct;
            node.__psctPrevPsct = null;
            node.__psctPrevCaptured = false;
          } else {
            if (!node.properties) node.properties = {};
            delete node.properties.psct.main;
            if (!node.properties.psct.exposed) delete node.properties.psct;
          }
          const restored = new Set(filteredWidgetNames(node));
          widgetEntries(node).forEach((entry, index) => {
            if (paramInputs[index]) paramInputs[index].checked = restored.has(entry.name);
          });
        }
        setParamsDisabled(mainInput.checked);
        if (defaultIgnoreInput) {
          defaultIgnoreInput.checked =
            node?.properties?.psct?.defaultIgnore === true;
        }
        nodeTitle.textContent = exposeDialogTitle(node);
        nodeTitle.title = describeExposeNodeTitle(node);
        markGraphChanged();
      });
      mainRow.appendChild(mainInput);
      mainRow.appendChild(mainLabel);
      section.appendChild(mainRow);
    }

    for (const entry of widgetEntries(node)) {
      const row = document.createElement("label");
      row.style.cssText =
        "display:flex;align-items:center;gap:6px;padding:3px 2px;cursor:pointer;user-select:none;";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked.has(entry.name);
      input.style.cssText = "margin:0;";
      const label = document.createElement("span");
      const entryLabel = String(entry.label || "").trim();
      const entryName = String(entry.name || "").trim();
      const duplicate = !entryLabel || entryLabel === entryName;
      label.textContent = duplicate
        ? entryName || entryLabel
        : frontendLocale().startsWith("en")
          ? entryLabel
          : `${entryLabel}/${entryName}`;
      label.style.cssText = "font-size:12px;";
      input.addEventListener("change", () => {
        if (input.checked) checked.add(entry.name);
        else checked.delete(entry.name);
        applyExposedFilter(node, [...checked], defaultIgnoreInput?.checked === true);
        nodeTitle.textContent = exposeDialogTitle(node);
        nodeTitle.title = describeExposeNodeTitle(node);
        markGraphChanged();
      });
      if (isMainNow) input.disabled = true;
      paramInputs.push(input);
      paramRows.push(row);
      row.appendChild(input);
      row.appendChild(label);
      section.appendChild(row);
    }
    if (isMainNow) setParamsDisabled(true);
    body.appendChild(section);
  }

  const hint = document.createElement("div");
  hint.style.cssText = "margin-top:4px;padding:8px 2px 2px;font-size:11px;color:#aaa;";
  hint.append(t("exposeHintPrefix", "若需调整节点参数顺序，请"));
  const link = document.createElement("a");
  link.href = "#";
  link.textContent = t("exposeOpenPanel", "打开PSCT面板");
  link.style.cssText = "color:#4ea1ff;text-decoration:underline;";
  link.addEventListener("click", (event) => {
    event.preventDefault();
    closeExposeDialog();
    state.activeTab = "workflow";
    renderPanel();
    openPsctPanel();
  });
  hint.append(link, t("exposeHintSuffix", "。"));
  body.appendChild(hint);

  panel.appendChild(body);
  overlay.appendChild(panel);
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) closeExposeDialog();
  });

  const onKeyDown = (event) => {
    if (event.key === "Escape") closeExposeDialog();
  };
  document.addEventListener("keydown", onKeyDown);

  // 拖动标题栏移动面板
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let baseX = 0;
  let baseY = 0;
  header.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.target === closeButton) return;
    dragging = true;
    startX = event.clientX;
    startY = event.clientY;
    const match = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(panel.style.transform || "");
    baseX = match ? Number(match[1]) : 0;
    baseY = match ? Number(match[2]) : 0;
    event.preventDefault();
  });
  const onMouseMove = (event) => {
    if (!dragging) return;
    panel.style.transform = `translate(${baseX + event.clientX - startX}px, ${
      baseY + event.clientY - startY
    }px)`;
  };
  const onMouseUp = () => {
    dragging = false;
  };
  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("mouseup", onMouseUp);

  overlay.__psctCleanup = () => {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
  };

  document.body.appendChild(overlay);
}

/** 工具条按钮：始终打开复选面板 */
function toggleExposedSelection() {
  const nodes = selectedExposableNodes();
  if (!nodes.length) return false;
  openExposeDialog(nodes);
  return true;
}

app.registerExtension({
  name: "ps-comfy-tiheaven.v2.panel",
  commands: [
    {
      id: "psct.toggleExpose",
      label: t("preview", "开放参数"),
      icon: "psct-icon",
      function: () => toggleExposedSelection(),
    },
  ],
  nodeCreated(node) {
    applyPsctWidgetColors(node);
    refreshTerminalNode();
    setTimeout(() => {
      applyPsctWidgetColors(node);
      refreshTerminalNode();
    }, 50);
  },
  loadedGraphNode(node) {
    applyPsctWidgetColors(node);
    refreshTerminalNode();
    setTimeout(() => {
      applyPsctWidgetColors(node);
      refreshTerminalNode();
    }, 50);
  },
  getSelectionToolboxCommands(item) {
    if (!item || !Array.isArray(item.widgets) || item.widgets.length === 0) return [];
    return ["psct.toggleExpose"];
  },
  async setup() {
    // 侧边栏 tooltip 在注册时就会定型，先加载语言包，避免英文界面上出现中文提示
    if (!state.info) {
      try {
        state.info = await request("/info");
        await loadLocale(state.info);
      } catch (error) {
        /* 服务不可用时保留内置兜底文案 */
      }
    }
    refreshTerminalNode();
    syncAllPsctBadges();
    installPsctBadgeCursor();
    setTimeout(installPsctBadgeCursor, 1000);
    try {
      for (const item of nodeList()) applyPsctWidgetColors(item);
    } catch (error) {
      /* ignore */
    }

    // 提前注入样式：侧边栏图标需要用 mask 跟随主题色
    try {
      injectStyle();
    } catch (error) {
      /* ignore */
    }
    // 先挂接前端保存事件（失败不影响面板注册）
    try {
      await installSaveHook();
    } catch (error) {
      console.warn("[PSCT] 初始化自动同步失败", error);
        }
    try {
      await installRenameHook();
    } catch (error) {
      console.warn("[PSCT] 初始化重命名跟随失败", error);
    }
    const sidebar = app.extensionManager;
    if (sidebar?.registerSidebarTab) {
      sidebar.registerSidebarTab({
        id: "ps-comfy-tiheaven-v2",
        icon: "psct-sidebar-icon",
        title: "PSCT",
        tooltip: t("tooltip", "把当前工作流导出给 Photoshop 插件使用"),
        type: "custom",
        render: buildPanel,
        destroy: () => {
          container = null;
          state.panelBuilt = false;
          stopWorkflowWatch();
        },
      });
      return;
    }
    // 老前端没有侧边栏 API：退化到菜单命令
    console.warn("[PSCT] 当前前端不支持 registerSidebarTab，已跳过面板注册");
  },
});
