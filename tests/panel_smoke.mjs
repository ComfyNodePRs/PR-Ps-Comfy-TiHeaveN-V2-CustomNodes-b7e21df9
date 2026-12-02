/**
 * 面板冒烟测试：用最小 DOM 桩在 Node 里跑一遍 web/panel.js 的注册与渲染路径。
 * 重点覆盖：控件类型必须来自节点定义（object_info），而不是靠 value 猜。
 *
 * 用法：node tests/panel_smoke.mjs
 */

import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const nodeRoot = dirname(here);

/* ------------------------------- 最小 DOM 桩 ------------------------------- */

class StubElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.style = {};
    this.attributes = {};
    this.className = "";
    this._text = "";
    this.listeners = {};
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  }

  set innerHTML(value) {
    if (value === "") this.children = [];
  }

  get innerHTML() {
    return "";
  }

  set textContent(value) {
    this._text = value;
  }

  get textContent() {
    return this._text;
  }

  collectText() {
    const own = this._text || "";
    return own + this.children.map((child) => (child.collectText ? child.collectText() : child.textContent || "")).join(" ");
  }
}

globalThis.document = {
  createElement: (tag) => new StubElement(tag),
  createTextNode: (text) => ({ textContent: String(text) }),
  head: {
    appendChild: (node) => {
      if (node && typeof node.textContent === "string" && node.textContent.length > 0) {
        globalThis.__styleText = node.textContent;
      }
    },
  },
  getElementById: () => null,
};
globalThis.localStorage = { getItem: () => null };

/* ----------------------------- 伪造后端接口 ----------------------------- */

const OBJECT_INFO = {
  GH_ColorRestore: { strength: ["FLOAT", { default: 1, min: 0, max: 2, step: 0.01 }] },
  GrowMaskWithBlur: { blur_radius: ["FLOAT", { default: 8, min: 0, max: 100, step: 0.1 }] },
  KSampler: {
    seed: ["INT", { default: 0, min: 0, max: 100, step: 1, control_after_generate: true }],
    steps: ["INT", { default: 20, min: 1, max: 100, step: 1 }],
  },
};

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.startsWith("/object_info/")) {
    const name = decodeURIComponent(target.slice("/object_info/".length));
    const required = OBJECT_INFO[name];
    if (!required) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, json: async () => ({ [name]: { input: { required } } }) };
  }
  if (target.endsWith("/info")) {
    return { ok: true, json: async () => ({ ok: true, api: 2, schema: 2, node: "2.0.0", locales: ["zh_CN"], defaultCategory: "默认" }) };
  }
  if (target.includes("/locales/")) {
    return { ok: true, json: async () => ({ panel: {} }) };
  }
  if (target.endsWith("/log")) {
    return { ok: true, json: async () => ({ ok: true, written: 1 }) };
  }
  if (target.includes("/tree")) {
    const count = Number(globalThis.__smokeWorkflowCount || 0);
    const workflows = Array.from({ length: count }, (_, index) => ({
      name: `工作流 ${index + 1}`,
      displayName: `工作流 ${index + 1}`,
      hasApi: true,
      hasUi: true,
      stale: false,
    }));
    return {
      ok: true,
      json: async () => ({ ok: true, defaultCategory: "默认", categories: [{ name: "默认", workflows }] }),
    };
  }
  throw new Error(`smoke: 未预期的请求 ${target}`);
};

/* ----------------------------- 伪造宿主模块 ----------------------------- */

const root = mkdtempSync(join(tmpdir(), "psv2-panel-"));
mkdirSync(join(root, "scripts"), { recursive: true });
mkdirSync(join(root, "extensions", "psv2"), { recursive: true });

writeFileSync(
  join(root, "scripts", "app.js"),
  `export const app = {
    graph: (globalThis.__extHostGraph = { _nodes: [] }),
    extensionManager: {
      registerSidebarTab: (tab) => { globalThis.__tab = tab; },
    },
    registerExtension: (ext) => { globalThis.__ext = ext; },
    graphToPrompt: async () => ({ output: {} }),
  };
`
);

copyFileSync(join(nodeRoot, "web", "panel.js"), join(root, "extensions", "psv2", "panel.js"));

/* -------------------------------- 断言工具 -------------------------------- */

const failures = [];
function check(condition, message) {
  if (condition) {
    console.log(`  ok   ${message}`);
  } else {
    console.log(`  FAIL ${message}`);
    failures.push(message);
  }
}

/* --------------------------------- 跑 ----------------------------------- */

await import(pathToFileURL(join(root, "extensions", "psv2", "panel.js")).href);

check(Boolean(globalThis.__ext), "注册了 extension");
check(globalThis.__ext?.name === "ps-comfy-tiheaven.v2.panel", "extension 名称正确");

await globalThis.__ext.setup();
check(Boolean(globalThis.__tab), "注册了侧边栏 tab");
check(globalThis.__tab?.id === "ps-comfy-tiheaven-v2", "tab id 正确");

const fakeWidget = (name, type, value, options = {}) => ({ name, type, value, options });
globalThis.__extHostGraph._nodes = [
  {
    id: 9,
    type: "CLIPTextEncode",
    comfyClass: "CLIPTextEncode",
    title: "提示词",
    properties: { psct: { exposed: true, params: ["text"], version: 1 } },
    widgets: [fakeWidget("text", "customtext", "", { multiline: true })],
  },
  {
    id: 29,
    type: "GH_ColorRestore",
    comfyClass: "GH_ColorRestore",
    title: "颜色还原",
    properties: { psct: { exposed: true, params: ["strength"], version: 1 } },
    widgets: [fakeWidget("strength", "number", 1, { min: 0, max: 2, step: 0.01, precision: 2 })],
  },
  {
    id: 30,
    type: "GrowMaskWithBlur",
    comfyClass: "GrowMaskWithBlur",
    title: "羽化",
    properties: { psct: { exposed: true, params: ["blur_radius"], version: 1 } },
    widgets: [fakeWidget("blur_radius", "number", 8, { min: 0, max: 100, step: 0.1, precision: 1 })],
  },
  {
    id: 32,
    type: "KSampler",
    comfyClass: "KSampler",
    title: "中文参数",
    properties: { psct: { exposed: true, params: ["种子", "步数"], version: 1 } },
    widgets: [
      { name: "seed", label: "种子", type: "number", value: 7, options: { min: 0, max: 100, step: 1, precision: 0 } },
      { name: "steps", label: "步数", type: "number", value: 20, options: { min: 1, max: 100, step: 1, precision: 0 } },
    ],
  },
  {
    id: 31,
    type: "KSampler",
    comfyClass: "KSampler",
    title: "采样器",
    properties: { psct: { exposed: true, params: ["seed", "steps", "stepz"], version: 1 } },
    widgets: [fakeWidget("seed", "number", 42, { min: 0, max: 100, step: 1, precision: 0 }), fakeWidget("steps", "number", 20, { min: 1, max: 100, step: 1, precision: 0 })],
  },
];

globalThis.__extHostGraph._nodes.push({
  id: 99,
  type: "KSampler",
  comfyClass: "KSampler",
  title: "无号节点",
  properties: { psct: { exposed: true, params: ["psct_only"], version: 1 } },
  widgets: [fakeWidget("psct_only", "number", 3, { min: 0, max: 10, step: 1, precision: 0 })],
});

const container = new StubElement("div");
globalThis.__tab.render(container);
await new Promise((resolve) => setTimeout(resolve, 150));

const text = container.collectText();
check(container.children.length > 0, "render 产生了内容");
check(text.includes("Ps-Comfy-TiHeaveN"), "面板标题出现在 DOM 里");
check(text.includes("提示词"), "预览里出现提示词节点");
check(text.includes("strength"), "预览里出现 strength");
check(text.includes("FLOAT"), "strength/blur_radius 被识别为 FLOAT");
check(text.includes("stepz"), "写错的参数名被提示");
check(!text.includes("参数 种子 找不到同名参数"), "中文参数名“种子”能匹配到 seed");
check(text.includes("种子/seed"), "参数列表显示“中文/英文”");
check(text.includes("无号节点") && text.includes("psct_only"), "properties 存储的参数能被识别")
const badgeNode = globalThis.__extHostGraph._nodes.find((node) => node.id === 9);
check(
  Array.isArray(badgeNode?.badges) &&
    badgeNode.badges.some((badge) => badge?.text === "PSCT"),
  "已开放节点生成原生 PSCT badge"
);;
if (text.includes("INT")) {
  // KSampler 的 seed/steps 本来是 INT，所以 INT 出现是正常的；只要 strength 那一行不是 INT 即可
  check(!/strength\s+INT/.test(text), "strength 没有被误判成 INT");
}

// 自检按钮走一遍（异步，不应抛错）
const buttons = [];
(function walk(node) {
  if (!node || typeof node !== "object") return;
  if (node.listeners?.click) buttons.push(node);
  (node.children || []).forEach(walk);
})(container);

const clickTabByText = (root, label) => {
  let target = null;
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.listeners?.click && node.collectText?.().trim() === label) target = node;
    (node.children || []).forEach(walk);
  })(root);
  target?.listeners.click.forEach((handler) => handler({}));
};

/* --------------------- 场景：分组里工作流很多时要能滚动 --------------------- */

globalThis.__smokeWorkflowCount = 40;
{
  const listContainer = new StubElement("div");
  globalThis.__tab.render(listContainer);
  await new Promise((resolve) => setTimeout(resolve, 200));
  clickTabByText(listContainer, "分组&工作流");
  await new Promise((resolve) => setTimeout(resolve, 100));

  const findClass = (node, className, out = []) => {
    const classes = String(node?.className || "").split(/\s+/);
    if (classes.includes(className)) out.push(node);
    for (const child of node?.children || []) findClass(child, className, out);
    return out;
  };

  const lists = findClass(listContainer, "ps-v2-list");
  const items = findClass(listContainer, "ps-v2-item");
  check(lists.length === 1, "工作流列表容器存在");
  check(items.length === 40, "40 个工作流全部渲染成行");
  const css = String(globalThis.__styleText || "");
  const listRule = css.match(/\.ps-v2-list\s*\{[^}]*\}/);
  check(Boolean(listRule), "注入的样式里包含 .ps-v2-list 规则");
  check(Boolean(listRule) && !/max-height/.test(listRule[0]), "列表不限制最大高度");
  check(Boolean(listRule) && !/overflow-y\s*:\s*auto/.test(listRule[0]), "列表不内嵌纵向滚动");
  check(Boolean(listRule) && !/overflow-x/.test(listRule[0]), "列表不设置横向滚动");
  globalThis.__smokeWorkflowCount = 0;
}

// 停掉侧边栏注册的定时器（工作流监听 / 日志批量上报）
try {
  globalThis.__tab?.destroy?.();
} catch (error) {
  /* ignore */
}

console.log("");
if (failures.length) {
  console.log(`失败 ${failures.length} 项`);
  process.exit(1);
}
console.log("面板冒烟测试全部通过");
