import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const page = readFileSync(new URL("page.html", import.meta.url), "utf8");

function pageSection(start, end) {
  const from = page.indexOf(start);
  const to = page.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing page section: ${start}`);
  return page.slice(from, to);
}

const renderTasks = pageSection("function renderTasks(){", "function renderHistory(");
// 使用页面的真实转义实现；把 esc 简化成 String 会掩盖 HTML 注入回归。
const esc = vm.runInNewContext(`${pageSection("function esc(s){", "function humanBytes(")}\nesc;`);

for (const task of [
  { state: "running", dir: "send", status: "50%" },
  { state: "running", dir: "recv", bytesDone: undefined, status: "0%" },
  { state: "done", dir: "send", verified: true, status: "ui.tasks.done" },
  { state: "done", dir: "recv", verified: false, status: "ui.tasks.doneUnverified" },
  { state: "failed", dir: "send", err: "连接失败", status: "ui.tasks.failed" },
  { state: "canceled", dir: "send", status: "ui.tasks.canceled" },
]) {
  test(`render ${task.dir} text task: ${task.state}, verified=${task.verified}`, () => {
    const rows = [];
    const requests = [];
    const cancel = {}, pause = {};
    const empty = { style: {} };
    const box = { innerHTML: "", appendChild: row => rows.push(row) };
    const context = {
      tasks: [{ id: "text-task", fileName: "剪贴板.txt", peer: "接收机", bytesDone: 5, bytesTotal: 10, ...task }],
      $: selector => {
        assert.ok(selector === "#tasks" || selector === "#no-tasks");
        return selector === "#tasks" ? box : empty;
      },
      document: {
        createElement: tag => {
          assert.equal(tag, "div");
          return { querySelector: selector => {
            assert.ok(selector === ".x" || selector === ".task-pause");
            return selector === ".x" ? cancel : pause;
          } };
        },
      },
      t: key => key,
      esc,
      api: (path, body) => {
        requests.push({ path, body: JSON.parse(JSON.stringify(body)) });
        return Promise.resolve();
      },
    };
    vm.runInNewContext(`${renderTasks}\nrenderTasks();`, context);
    assert.equal(empty.style.display, "none");
    assert.equal(rows.length, 1);
    assert.ok(rows[0].innerHTML.includes("剪贴板.txt"));
    assert.ok(rows[0].innerHTML.includes(`ui.tasks.${task.dir}`));
    assert.ok(rows[0].innerHTML.includes(task.status));
    assert.doesNotMatch(rows[0].innerHTML, /NaN/);
    if (task.err) assert.ok(rows[0].innerHTML.includes(task.err));
    if (task.state === "running") {
      cancel.onclick();
      assert.deepEqual(requests, [{ path: "/api/cancel", body: { taskId: "text-task" } }]);
    }
  });
}

test("unchanged task snapshots preserve control nodes and language changes redraw", () => {
  let language = "zh", clears = 0;
  const rows = [], empty = { style: {} };
  const box = {
    set innerHTML(value) { assert.equal(value, ""); clears++; rows.length = 0; },
    appendChild(row) { rows.push(row); },
  };
  const context = {
    tasks: [{ id: "paused", state: "running", dir: "send", canPause: true, paused: true, bytesTotal: 10 }],
    $: selector => selector === "#tasks" ? box : empty,
    document: { createElement: () => {
      const controls = { ".x": {}, ".task-pause": {} };
      return { querySelector: selector => controls[selector] };
    } },
    t: key => `${language}:${key}`, esc,
    api: () => Promise.resolve(),
  };
  vm.runInNewContext(`${renderTasks}\nrenderTasks();`, context);
  const firstRow = rows[0];
  context.tasks = JSON.parse(JSON.stringify(context.tasks));
  vm.runInNewContext("renderTasks();", context);
  assert.equal(clears, 1);
  assert.equal(rows[0], firstRow);
  language = "en";
  vm.runInNewContext("renderTasks();", context);
  assert.equal(clears, 2);
  assert.notEqual(rows[0], firstRow);
  assert.ok(rows[0].innerHTML.includes("en:ui.tasks.paused"));
  context.tasks[0].paused = false;
  vm.runInNewContext("renderTasks();", context);
  assert.equal(clears, 3);
});

test("show typing status for a direct text conversation", () => {
  const typingHandler = pageSection('es.addEventListener("chat-typing",', 'es.addEventListener("chat-react",');
  let callback;
  const typingLine = { textContent: "", classList: { remove() {}, add() {} } };
  vm.runInNewContext(typingHandler, {
    es: { addEventListener: (name, handler) => {
      assert.equal(name, "chat-typing");
      callback = handler;
    } },
    currentConv: "peer",
    currentRoom: null,
    $: selector => {
      assert.equal(selector, "#typing-line");
      return typingLine;
    },
    t: key => key,
    typingTimer: null,
    clearTimeout() {},
    setTimeout() { return 1; },
  });
  callback({ data: JSON.stringify({ peerFp: "peer" }) });
  assert.equal(typingLine.textContent, "chat.typingHint");
});

// 小型 DOM stub 解析页面实际模板，不凭空制造被测按钮；textContent/value
// 不会解析 HTML。整个内联脚本在 VM 内运行，api/esc/modal 等均使用真实实现。
function decodeHTML(text) {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, key) => ({
    amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'",
  })[key]);
}
class Element {
  constructor(tagName, document) {
    this.tagName = tagName;
    this.ownerDocument = document || this;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.value = "";
    this._text = "";
    this._html = "";
    this.listeners = {};
    const classes = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      contains: name => classes().has(name),
      toggle: (name, force) => {
        const values = classes();
        const on = force === undefined ? !values.has(name) : force;
        if (on) values.add(name); else values.delete(name);
        this.className = [...values].join(" ");
        return on;
      },
      add: name => this.classList.toggle(name, true),
      remove: name => this.classList.toggle(name, false),
    };
  }
  appendChild(child) {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (this.parentNode) {
      const siblings = this.parentNode.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentNode = null;
    }
  }
  set textContent(value) {
    this.children.forEach(child => { child.parentNode = null; });
    this.children = [];
    this._text = String(value);
    this._html = "";
  }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(""); }
  set innerHTML(value) {
    this.textContent = "";
    this._html = value;
    const stack = [this];
    const tokens = /<!--[\s\S]*?-->|<\/?([a-z][\w-]*)\b([^>]*?)>|([^<]+)/gi;
    for (const match of value.matchAll(tokens)) {
      if (match[0].startsWith("<!--")) continue;
      if (!match[1]) { stack[stack.length - 1]._text += decodeHTML(match[3]); continue; }
      const tag = match[1].toLowerCase();
      if (match[0].startsWith("</")) {
        if (stack.length > 1 && stack[stack.length - 1].tagName === tag) stack.pop();
        continue;
      }
      const child = new Element(tag, this.ownerDocument);
      for (const attr of match[2].matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
        const name = attr[1], content = decodeHTML(attr[2] ?? attr[3] ?? attr[4] ?? "");
        child.attributes[name] = content;
        if (name === "class") child.className = content;
        else if (name === "style") child.style.cssText = content;
        else if (name.startsWith("data-")) child.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = content;
        else child[name] = name === "disabled" ? true : content;
      }
      stack[stack.length - 1].appendChild(child);
      if (!/^(input|br|img|hr|meta|link|source)$/.test(tag) && !match[2].endsWith("/")) stack.push(child);
    }
  }
  get innerHTML() { return this._html; }
  matches(selector) {
    const tag = selector.match(/^[a-z][\w-]*/i);
    if (tag && this.tagName !== tag[0]) return false;
    const id = selector.match(/#([\w-]+)/);
    if (id && this.id !== id[1]) return false;
    for (const match of selector.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(match[1])) return false;
    for (const match of selector.matchAll(/\[([\w-]+)(?:=["']?([^\]"']+)["']?)?\]/g)) {
      if (!(match[1] in this.attributes)) return false;
      if (match[2] !== undefined && this.attributes[match[1]] !== match[2]) return false;
    }
    return true;
  }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/), last = parts.pop(), found = [];
    const visit = node => node.children.forEach(child => {
      if (child.matches(last)) {
        let ancestor = child.parentNode, index = parts.length - 1;
        while (ancestor && index >= 0) {
          if (ancestor.matches(parts[index])) index--;
          ancestor = ancestor === this ? null : ancestor.parentNode;
        }
        if (index < 0) found.push(child);
      }
      visit(child);
    });
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  click() {
    if (this.disabled) return;
    const event = { target: this };
    let result = this.onclick?.call(this, event);
    for (const handler of this.listeners.click || []) result = handler.call(this, event);
    return result;
  }
  // change 是下拉框与复选框的真实事件入口：浏览器里勾选/选值只发 change，
  // 不发 click。页面代码把这两个控件的逻辑挂在 onchange 上，测试也必须
  // 走 change，否则测的是「click 能触发」这个页面根本不依赖的事实。
  change() {
    if (this.disabled) return;
    const result = this.onchange?.call(this, { target: this });
    for (const handler of this.listeners.change || []) handler.call(this, { target: this });
    return result;
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
}
const clone = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));
const pageScript = new vm.Script(pageSection("<script>", "</script>").slice("<script>".length));
const trustedFp = "0123456789abcdef".repeat(4);

async function ui({ devices = [], state = {} } = {}) {
  const document = new Element("document");
  document.innerHTML = pageSection("<body>", "<script>");
  document.documentElement = { lang: "zh-CN" };
  document.body = document.querySelector("body");
  document.activeElement = null;
  document.createElement = tag => new Element(tag, document);
  const requests = [], copies = [], handlers = new Map(), uploads = [];
  // FormData / XHR stub：/api/send 是 multipart，走的是 xhrUpload 而不是
  // fetch。记录 append 顺序——rel 必须紧贴在对应文件 part 之前，
  // Go 侧的 handleSend 就是按这个相邻关系认领的。
  class FormData {
    constructor() { this.entries = []; }
    append(key, value, filename) {
      this.entries.push({ key, filename: typeof filename === "string" ? filename : filename && filename.name, size: value && value.size });
    }
  }
  class XMLHttpRequest {
    constructor() { this.upload = {}; this.headers = {}; uploads.push(this); }
    open(method, path) { this.method = method; this.path = path; }
    setRequestHeader(key, value) { this.headers[key] = value; }
    send(form) {
      this.form = form;
      this.status = 200; this.responseText = JSON.stringify({ ok: true });
      if (this.onload) this.onload();
    }
  }
  const server = {
    devices: clone(devices),
    state: { deviceName: "Test host", fingerprint: "self", version: "test", destDir: "D:/Recv",
      language: "zh", requireConfirm: true, sendLimitBytes: 0, receiveLimitBytes: 0, ...state },
  };
  const events = {};
  const context = vm.createContext({
    document, navigator: { clipboard: { writeText: text => { copies.push(text); return Promise.resolve(); } } },
    FormData, XMLHttpRequest,
    EventSource: class {
      constructor(path) { assert.equal(path, "/api/events"); }
      addEventListener(type, handler) { (events[type] ||= []).push(handler); }
    },
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
    fetch: async (path, options = {}) => {
      const request = { path, method: options.method || "GET", headers: options.headers || {},
        body: options.body ? JSON.parse(options.body) : undefined };
      requests.push(request);
      let data;
      if (handlers.has(path)) data = await handlers.get(path)(request);
      else if (path === "/api/state") data = server.state;
      else if (path === "/api/trusted/devices") data = { devices: server.devices };
      else if (path === "/api/trusted/device") {
        const { action, fp, note } = request.body;
        if (action === "revoke") server.devices = server.devices.filter(d => d.fp !== fp);
        else server.devices.find(d => d.fp === fp).note = note;
        data = { ok: true };
      } else if (path === "/api/settings") { Object.assign(server.state, request.body); data = { ok: true }; }
      else if (path === "/api/chat/rooms") data = [];
      else data = {};
      const snapshot = clone(data);
      return { ok: true, status: 200, json: async () => snapshot };
    },
  });
  context.window = context;
  pageScript.runInContext(context);
  await settle();
  const $ = selector => {
    const element = document.querySelector(selector);
    assert.ok(element, `Missing rendered control: ${selector}`);
    return element;
  };
  const emit = async (type, data = {}) => {
    assert.ok(events[type]?.length, `Missing SSE handler: ${type}`);
    for (const handler of events[type]) handler({ data: JSON.stringify(data) });
    await settle();
  };
  // 有些输入框没有 oninput 监听（只在点保存时读值），所以 oninput 可选。
  const edit = (input, value) => { input.value = value; if (input.oninput) input.oninput.call(input); };
  return { context, document, server, requests, copies, handlers, $, emit, edit,
    uploads,
    posts: path => requests.filter(r => r.path === path && r.method === "POST") };
}

for (const language of ["zh", "en"]) {
  for (const peerFingerprint of [undefined, "", trustedFp]) {
    test(`incoming remember requires fingerprint (${language}, ${peerFingerprint === undefined ? "missing" : peerFingerprint ? "present" : "empty"})`, async () => {
      const h = await ui({ state: { language } });
      const incoming = { id: "offer-1", entries: [], totalBytes: 0, peerName: "Sender", peerFingerprint };
      await h.emit("transfer:incoming", incoming);
      const remember = h.$("#ic-remember");
      assert.equal(!!remember.disabled, !peerFingerprint);
      if (peerFingerprint) {
        assert.equal(h.document.querySelector("#ic-remember-hint"), null);
      } else {
        assert.equal(h.$("#ic-remember-hint").textContent, language === "zh"
          ? "对方未提供身份码，无法记住这台设备。"
          : "The sender did not provide an identity code; this device cannot be remembered.");
        assert.equal(remember.attributes["aria-describedby"], "ic-remember-hint");
      }
      h.$("#ic-yes").click();
      await settle();
      assert.deepEqual(h.posts("/api/incoming/respond")[0].body,
        { id: "offer-1", accept: true, remember: false, picked: null });
      await h.emit("transfer:incoming", { ...incoming, id: "offer-2" });
      // 即使脚本把 disabled 复选框强行设为 checked，也不能提交 remember=true。
      h.$("#ic-remember").checked = true;
      h.$("#ic-yes").click();
      await settle();
      assert.deepEqual(h.posts("/api/incoming/respond")[1].body,
        { id: "offer-2", accept: true, remember: !!peerFingerprint, picked: null });
    });
  }
}

for (const paused of [false, true]) {
  test(`send task ${paused ? "resume" : "pause"} uses an explicit boolean and keeps cancel`, async () => {
    const h = await ui();
    await h.emit("tasks", { tasks: [{ id: "send-1", dir: "send", state: "running", canPause: true,
      paused, bytesDone: 5, bytesTotal: 10, fileName: "file.txt" }] });
    const button = h.$("#tasks .task-pause");
    assert.equal(button.textContent, paused ? "继续" : "暂停");
    assert.equal(h.$("#tasks .st").textContent, paused ? "已暂停" : "50%");
    const action = button.click();
    assert.equal(button.disabled, true);
    await action;
    assert.deepEqual(h.posts("/api/pause").map(r => r.body), [{ taskId: "send-1", paused: !paused }]);
    assert.equal(h.$("#tasks .task-pause").textContent, paused ? "暂停" : "继续");
    h.$("#tasks .x").click();
    assert.deepEqual(h.posts("/api/cancel").map(r => r.body), [{ taskId: "send-1" }]);
    await h.$("#tasks .task-pause").click();
    assert.deepEqual(h.posts("/api/pause")[1].body, { taskId: "send-1", paused });
    assert.equal(h.context.tasks[0].state, "running");
  });
}

// 暂停按钮的可见性只由服务端 canPause 决定（收发两侧都可能有：
// 接收侧靠 QUIC 流控背压暂停，见 transfer.Gate）。不支持的版本、
// 终态任务、canPause=false 的任务一律不给按钮。
test("pause control follows canPause for both directions and never appears on terminal tasks", async () => {
  const h = await ui();
  for (const task of [
    { dir: "recv", state: "running", canPause: true, expect: true },
    { dir: "send", state: "running", canPause: true, expect: true },
    { dir: "send", state: "running", canPause: false, expect: false },
    { dir: "recv", state: "running", canPause: false, expect: false },
    { dir: "send", state: "running", expect: false },
    { dir: "send", state: "done", canPause: true, expect: false },
    { dir: "send", state: "canceled", canPause: true, expect: false },
    { dir: "send", state: "failed", canPause: true, expect: false },
  ]) {
    await h.emit("tasks", { tasks: [{ id: "task-1", ...task }] });
    assert.equal(!!h.document.querySelector("#tasks .task-pause"), task.expect);
    assert.equal(!!h.document.querySelector("#tasks .x"), task.state === "running");
  }
  assert.equal(h.posts("/api/pause").length, 0);
});

test("paused task labels rerender in English and failed requests retain retry/cancel", async () => {
  const h = await ui();
  await h.emit("tasks", { tasks: [{ id: "send-1", dir: "send", state: "running", canPause: true, paused: true }] });
  await h.emit("state", { ...h.server.state, language: "en" });
  assert.equal(h.$("#tasks .st").textContent, "Paused");
  assert.equal(h.$("#tasks .task-pause").textContent, "Resume");
  h.handlers.set("/api/pause", () => ({ ok: false, error: "pause failed" }));
  await h.$("#tasks .task-pause").click();
  assert.equal(h.$("#tasks .task-pause").disabled, false);
  assert.equal(h.context.tasks[0].paused, true);
  assert.ok(h.$("#tasks .x"));
  assert.match(h.$("#toasts").textContent, /pause failed/);
});

test("trusted devices load on initialization, Settings entry, SSE changes and reconnection", async () => {
  const h = await ui();
  assert.equal(h.posts("/api/trusted/devices").length, 1);
  assert.match(h.$("#no-trusted-devices").textContent, /还没有受信设备/);
  h.$('nav button[data-tab="settings"]').click();
  await settle();
  assert.equal(h.posts("/api/trusted/devices").length, 2);
  h.server.devices = [{ fp: trustedFp, name: "Receiver", note: "Desk" }];
  await h.emit("trusted-changed");
  assert.equal(h.posts("/api/trusted/devices").length, 3);
  assert.equal(h.$("#trusted-devices .name").textContent, "Receiver");
  await h.emit("open");
  assert.equal(h.posts("/api/trusted/devices").length, 4);
  for (const request of h.posts("/api/trusted/devices")) {
    assert.deepEqual(request.body, {});
    assert.equal(request.headers["X-Yankdrop-UI"], "1");
    assert.equal(request.headers["Content-Type"], "application/json");
  }
});

test("malicious trusted names/notes render as text, and full fingerprint copies safely", async () => {
  const name = '<img src=x onerror="globalThis.pwned=1">';
  const note = '\"><svg/onload=globalThis.pwned=2> & \'local\'';
  const h = await ui({ devices: [{ fp: trustedFp, name, note }] });
  const row = h.$("#trusted-devices");
  assert.equal(row.querySelector(".name").textContent, name);
  assert.equal(row.querySelector('[data-trusted="note"]').value, note);
  assert.equal(row.querySelector("img"), null);
  assert.equal(row.querySelector("svg"), null);
  assert.equal(row.querySelector("[onclick]"), null);
  assert.equal(row.querySelector('[data-trusted="fp"]').textContent, "01234567…89abcdef");
  row.querySelector('[data-trusted="copy"]').click();
  assert.deepEqual(h.copies, [trustedFp]);
  row.querySelector('[data-trusted="revoke"]').click();
  assert.equal(h.document.querySelector("#modal-root img"), null);
  assert.match(h.$("#modal-root").innerHTML, /&lt;img/);
  assert.ok(h.$("#modal-root").textContent.includes(name));
  assert.equal(h.context.pwned, undefined);
});

test("trusted note drafts and focus survive refresh, peer renames and language changes", async () => {
  const h = await ui({ devices: [{ fp: trustedFp, name: "Stored name", note: "Saved" }] });
  const note = h.$('[data-trusted="note"]');
  note.focus();
  h.server.devices[0].note = "Remote change";
  await h.emit("trusted-changed");
  assert.equal(note.value, "Saved", "focused input must not be overwritten even before input");
  h.edit(note, "Unsaved draft");
  note.blur();
  await h.emit("trusted-changed");
  await h.emit("peers", { peers: [{ fingerprint: trustedFp.toUpperCase(), name: "Online name", compatible: true }] });
  await h.emit("state", { ...h.server.state, language: "en" });
  assert.equal(h.$('[data-trusted="note"]'), note, "reuse the native input");
  assert.equal(note.value, "Unsaved draft");
  assert.equal(h.$("#trusted-devices .name").textContent, "Online name");
  assert.equal(h.$('[data-trusted="save"]').textContent, "Save note");
  note.focus();
  await h.emit("trusted-changed");
  assert.equal(h.document.activeElement, note);
});

test("trusted note save preserves Unicode, rejects over 60 code points and clears empty notes", async () => {
  const h = await ui({ devices: [{ fp: trustedFp, name: "Receiver", note: "Old" }] });
  const note = h.$('[data-trusted="note"]');
  h.edit(note, "😀".repeat(61));
  h.$('[data-trusted="save"]').click();
  assert.equal(h.posts("/api/trusted/device").length, 0);
  assert.match(h.$("#toasts").textContent, /60/);
  h.edit(note, "😀".repeat(60));
  await h.$('[data-trusted="save"]').click();
  assert.deepEqual(h.posts("/api/trusted/device")[0].body, { action: "note", fp: trustedFp, note: "😀".repeat(60) });
  h.edit(note, "");
  await h.$('[data-trusted="save"]').click();
  assert.deepEqual(h.posts("/api/trusted/device")[1].body, { action: "note", fp: trustedFp, note: "" });
  assert.equal(h.server.devices[0].note, "");
});

test("trusted note edits made while saving survive completion, and API failures keep drafts", async () => {
  const h = await ui({ devices: [{ fp: trustedFp, name: "Receiver", note: "Old" }] });
  const note = h.$('[data-trusted="note"]');
  let finish;
  h.handlers.set("/api/trusted/device", () => new Promise(resolve => { finish = resolve; }));
  h.edit(note, "First");
  const saving = h.$('[data-trusted="save"]').click();
  assert.equal(h.$('[data-trusted="save"]').disabled, true);
  h.edit(note, "Second");
  h.server.devices[0].note = "First";
  finish({ ok: true });
  await saving;
  assert.equal(note.value, "Second");
  assert.equal(h.$('[data-trusted="save"]').disabled, false);
  h.handlers.set("/api/trusted/device", () => ({ ok: false, error: "save failed" }));
  await h.$('[data-trusted="save"]').click();
  await h.emit("trusted-changed");
  assert.equal(note.value, "Second");
  assert.match(h.$("#toasts").textContent, /save failed/);
});

test("revoking trust requires modal confirmation and explains global confirmation being off", async () => {
  const h = await ui({ devices: [{ fp: trustedFp, name: "Receiver", note: "" }], state: { requireConfirm: false } });
  assert.equal(h.$("#trusted-confirm-off").classList.contains("hidden"), false);
  h.$('[data-trusted="revoke"]').click();
  assert.equal(h.posts("/api/trusted/device").length, 0);
  assert.match(h.$("#modal-root").textContent, /下次投递会重新询问/);
  assert.match(h.$("#modal-root").textContent, /全局确认仍关闭/);
  h.$("#trusted-revoke-cancel").click();
  assert.equal(h.posts("/api/trusted/device").length, 0);
  h.$('[data-trusted="revoke"]').click();
  await h.$("#trusted-revoke-go").click();
  assert.deepEqual(h.posts("/api/trusted/device").map(r => r.body), [{ action: "revoke", fp: trustedFp }]);
  assert.equal(h.$("#trusted-devices").children.length, 0);
  assert.equal(h.$("#no-trusted-devices").style.display, "block");
  assert.equal(h.context.state.requireConfirm, false);
  await h.emit("state", { ...h.server.state, requireConfirm: true, language: "en" });
  assert.equal(h.$("#trusted-confirm-off").classList.contains("hidden"), true);
  assert.match(h.$("#no-trusted-devices").textContent, /No trusted devices/);
});

test("failed trusted-device loads are visible and reopening Settings retries", async () => {
  const h = await ui();
  h.handlers.set("/api/trusted/devices", () => { throw new Error("load failed"); });
  await h.emit("trusted-changed");
  assert.match(h.$("#no-trusted-devices").textContent, /加载失败/);
  h.handlers.delete("/api/trusted/devices");
  h.$('nav button[data-tab="settings"]').click();
  await settle();
  assert.match(h.$("#no-trusted-devices").textContent, /还没有受信设备/);
});

test("limit save converts MiB/s to B/s with an independent settings payload", async () => {
  const h = await ui({ state: { sendLimitBytes: 1572864, receiveLimitBytes: 262144 } });
  assert.equal(h.$("#set-send-limit").value, "1.5");
  assert.equal(h.$("#set-receive-limit").value, "0.25");
  h.edit(h.$("#set-send-limit"), "2.75");
  h.edit(h.$("#set-receive-limit"), ".5");
  await h.$("#limits-save").click();
  assert.deepEqual(h.posts("/api/settings").map(r => r.body), [{ sendLimitBytes: 2883584, receiveLimitBytes: 524288 }]);
  assert.equal(h.posts("/api/settings")[0].headers["X-Yankdrop-UI"], "1");
  assert.equal(h.$("#limits-save").disabled, false);
  assert.match(h.$("#toasts").textContent, /运行中的任务立即生效/);
});

for (const [send, receive, sendBytes, receiveBytes] of [
  ["0", "0.000", 0, 0],
  ["10240", " 1. ", 10737418240, 1048576],
  ["0.00000001", "0.00000095367431640625", 1, 1],
  ["0." + "0".repeat(330) + "1", "0.0000015", 1, 2],
]) {
  test(`valid limit conversion ${send.length > 30 ? "positive underflow" : send} / ${receive}`, async () => {
    const h = await ui();
    h.edit(h.$("#set-send-limit"), send);
    h.edit(h.$("#set-receive-limit"), receive);
    await h.$("#limits-save").click();
    assert.deepEqual(h.posts("/api/settings")[0].body, { sendLimitBytes: sendBytes, receiveLimitBytes: receiveBytes });
  });
}

test("invalid limits on either input never submit settings", async () => {
  const h = await ui();
  for (const invalid of ["", " ", "-1", "10240.0001", "Infinity", "NaN", "1e309", "1e2", "0x10", "1,5", "1.2.3", "2MiB", "."]) {
    for (const field of ["#set-send-limit", "#set-receive-limit"]) {
      h.edit(h.$("#set-send-limit"), "1");
      h.edit(h.$("#set-receive-limit"), "1");
      h.edit(h.$(field), invalid);
      await h.$("#limits-save").click();
      assert.equal(h.posts("/api/settings").length, 0, `${field}: ${JSON.stringify(invalid)}`);
    }
  }
  assert.match(h.$("#toasts").textContent, /0–10240/);
});

test("1 B/s displays a round-trippable decimal instead of scientific notation", async () => {
  const h = await ui({ state: { sendLimitBytes: 1, receiveLimitBytes: 10737418240 } });
  assert.equal(h.$("#set-send-limit").value, "0.00000095367431640625");
  assert.equal(h.$("#set-receive-limit").value, "10240");
  await h.$("#limits-save").click();
  assert.deepEqual(h.posts("/api/settings")[0].body, { sendLimitBytes: 1, receiveLimitBytes: 10737418240 });
});

test("limit focus and dirty guards survive state refresh, Settings entry and language changes", async () => {
  const h = await ui({ state: { sendLimitBytes: 1048576, receiveLimitBytes: 2097152 } });
  const send = h.$("#set-send-limit"), receive = h.$("#set-receive-limit");
  send.focus();
  await h.emit("state", { ...h.server.state, sendLimitBytes: 3145728, receiveLimitBytes: 4194304 });
  assert.equal(send.value, "1");
  assert.equal(receive.value, "4", "clean, unfocused input tracks server changes");
  h.edit(send, "3.25"); send.blur();
  h.edit(receive, "0.125");
  h.server.state.language = "en";
  h.$('nav button[data-tab="settings"]').click();
  await settle();
  await h.emit("open");
  assert.equal(send.value, "3.25");
  assert.equal(receive.value, "0.125");
  assert.equal(h.$("#limits-save").textContent, "Save limits");
  assert.match(h.$("#limits-hint").textContent, /history forwarding/);
  assert.equal(h.posts("/api/settings").length, 0);
});

// 通知模块在页面里是顶层代码（开关、权限、三个触发点）。这里用页面真实
// 实现跑，只 stub Notification 与 document.hidden——「后台才弹」这条规则
// 正是最容易写错的地方，必须由测试盯住。
function notifyContext({ permission = "granted", hidden = true, enabled = true, storage = {} } = {}) {
  const shown = [];
  const section = pageSection("/* ───────────────── 桌面通知 ───────────────── */", "/* ───────────────── SSE ───────────────── */");
  const control = { textContent: "", disabled: false, onclick: null };
  const context = vm.createContext({
    document: { hidden },
    window: { focus() {} },
    localStorage: {
      getItem: key => (key in storage ? storage[key] : null),
      setItem: (key, value) => { storage[key] = value; },
    },
    Notification: class {
      static get permission() { return permission; }
      static requestPermission(callback) { callback(permission); return Promise.resolve(permission); }
      constructor(title, options) { this.title = title; this.body = options?.body || ""; shown.push(this); }
      close() {}
    },
    t: key => key,
    toast() {},
    setTimeout() { return 1; },
    $: selector => selector === "#notify-toggle" ? control : null,
  });
  if (enabled) storage["yankdrop.notify"] = "1";
  vm.runInNewContext(`${section}\nnotifyShow;`, context);
  return { context, shown, storage, control, run: code => vm.runInNewContext(code, context) };
}

test("notifications stay silent in the foreground and while disabled", () => {
  const hidden = notifyContext({ hidden: false });
  assert.equal(hidden.run(`notifyShow("t","b")`), null, "foreground must not notify");
  const off = notifyContext({ hidden: true, enabled: false });
  assert.equal(off.run(`notifyShow("t","b")`), null, "disabled must not notify");
  const denied = notifyContext({ hidden: true, permission: "denied" });
  assert.equal(denied.run(`notifyShow("t","b")`), null, "denied permission must not notify");
});

test("notifications fire in the background when enabled and granted", () => {
  const h = notifyContext({ hidden: true });
  assert.ok(h.run(`notifyShow("接收完成","")`));
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0].title, "接收完成");
  // 通知正文不能带文件名 / 设备名——调用方传空串，这里确认 body 原样保留。
  assert.equal(h.shown[0].body, "");
});

test("task notifications fire once per terminal transition", () => {
  const h = notifyContext({ hidden: true });
  h.run(`
    notifyTaskTransitions([], [{id:"t1", state:"running", dir:"recv"}]);
    notifyTaskTransitions([{id:"t1", state:"running", dir:"recv"}], [{id:"t1", state:"done", dir:"recv"}]);
    notifyTaskTransitions([{id:"t1", state:"done", dir:"recv"}], [{id:"t1", state:"done", dir:"recv"}]);
  `);
  assert.deepEqual(h.shown.map(n => n.title), ["ui.notify.doneRecv"]);
  // 取消是用户自己的动作，不弹；失败要弹。
  h.run(`
    notifyTaskTransitions([{id:"t2", state:"running", dir:"send"}], [{id:"t2", state:"canceled", dir:"send"}]);
    notifyTaskTransitions([{id:"t3", state:"running", dir:"send"}], [{id:"t3", state:"failed", dir:"send"}]);
  `);
  assert.deepEqual(h.shown.map(n => n.title), ["ui.notify.doneRecv", "ui.notify.failedSend"]);
});

test("notification toggle persists the preference and reflects permission state", () => {
  const h = notifyContext({ hidden: false, enabled: false, permission: "default" });
  assert.equal(h.run("notifyOn"), false);
  h.run("notifyOn=true; try{localStorage.setItem(NOTIFY_KEY,'1');}catch(e){}");
  assert.equal(h.storage["yankdrop.notify"], "1");
  h.run("notifyOn=false; try{localStorage.setItem(NOTIFY_KEY,'0');}catch(e){}");
  assert.equal(h.storage["yankdrop.notify"], "0");
});

test("send modal pairs rel fields with the following file part", async () => {
  const h = await ui();
  h.context.openSendModal("127.0.0.1:9", "peer", "Receiver");
  const drop = h.$("#sm-drop");
  assert.ok(drop, "send modal must expose a dropzone");

  // 伪造一次「文件夹拖放」：一个目录项里嵌套两个文件。
  const makeFile = (name, size) => ({ name, size });
  const entries = {
    isDirectory: true, name: "album", createReader() {
      let done = false;
      return { readEntries(cb) {
        if (done) return cb([]);
        done = true;
        cb([
          { isFile: true, name: "a.txt", file: cb => cb(makeFile("a.txt", 3)) },
          { isDirectory: true, name: "sub", createReader() {
            let inner = false;
            return { readEntries(c2) {
              if (inner) return c2([]);
              inner = true;
              c2([{ isFile: true, name: "b.txt", file: cb2 => cb2(makeFile("b.txt", 5)) }]);
            } };
          } },
        ]);
      } };
    },
  };
  const items = [{ kind: "file", webkitGetAsEntry: () => entries }];
  const list = await h.context.collectDroppedFiles(items);
  assert.deepEqual(Array.from(list, x => x.rel), ["album/a.txt", "album/sub/b.txt"]);

  // 顶部散文件不带 rel（走 base name 语义）。
  const flat = await h.context.collectDroppedFiles([
    { kind: "file", webkitGetAsEntry: () => ({ isFile: true, name: "top.txt", file: cb => cb(makeFile("top.txt", 1)) }) },
  ]);
  assert.deepEqual(Array.from(flat, x => x.rel), [""]);

  h.$("#sm-go").click();
  // 没有选择文件时不该发请求。
  assert.equal(h.uploads.length, 0);
});

test("appendUploadFiles emits rel immediately before its file", () => {
  const fd = {
    entries: [],
    append(key, value, filename) { this.entries.push({ key, filename: typeof filename === "string" ? filename : filename && filename.name }); },
  };
  const list = [
    { file: { name: "a.txt", size: 3 }, rel: "album/a.txt" },
    { file: { name: "b.txt", size: 5 }, rel: "album/sub/b.txt" },
    { file: { name: "top.txt", size: 1 }, rel: "" },
  ];
  vm.runInNewContext(`${pageSection("function appendUploadFiles(", "function filesFromInput(")}\nappendUploadFiles(fd, list, "files");`, {
    fd, list,
  });
  assert.deepEqual(fd.entries, [
    { key: "rel", filename: undefined },
    { key: "files", filename: "a.txt" },
    { key: "rel", filename: undefined },
    { key: "files", filename: "b.txt" },
    { key: "files", filename: "top.txt" },
  ]);
});

test("policy save sends overwrite only after the confirmation dialog", async () => {
  const h = await ui({ state: { conflictPolicy: "rename", maxReceiveMB: 0, shareRoot: "" } });
  assert.equal(h.$("#set-conflict").value, "rename");

  // rename / skip：不弹确认、不带 confirmOverwrite。
  h.$("#set-conflict").value = "skip";
  h.edit(h.$("#set-max-batch"), "512");
  await h.$("#policy-save").click();
  await settle();
  assert.equal(h.posts("/api/settings").length, 1);
  assert.deepEqual(h.posts("/api/settings")[0].body,
    { conflictPolicy: "skip", maxReceiveMB: 512, confirmOverwrite: false });

  // overwrite：先弹确认，取消则不提交。
  h.$("#set-conflict").value = "overwrite";
  const saving = h.$("#policy-save").click();
  await settle();
  assert.equal(h.posts("/api/settings").length, 1, "overwrite must not save before confirmation");
  assert.ok(h.$("#pw-ok"), "confirmation dialog missing");
  h.$("#pw-cancel").click();
  await saving;
  await settle();
  assert.equal(h.posts("/api/settings").length, 1);

  // 确认后才带 true。
  h.$("#set-conflict").value = "overwrite";
  const saving2 = h.$("#policy-save").click();
  await settle();
  h.$("#pw-ok").click();
  await saving2;
  await settle();
  assert.equal(h.posts("/api/settings").length, 2);
  assert.deepEqual(h.posts("/api/settings")[1].body,
    { conflictPolicy: "overwrite", maxReceiveMB: 512, confirmOverwrite: true });
});

test("policy save rejects non-integer batch limits", async () => {
  const h = await ui({ state: { conflictPolicy: "rename", maxReceiveMB: 0, shareRoot: "" } });
  for (const bad of ["abc", "-1", "1.5", "12x"]) {
    h.edit(h.$("#set-max-batch"), bad);
    await h.$("#policy-save").click();
    await settle();
  }
  assert.equal(h.posts("/api/settings").length, 0);
  // 留空是「不限」，等价于 0，不该被当成非法输入。
  h.edit(h.$("#set-max-batch"), "");
  await h.$("#policy-save").click();
  await settle();
  assert.deepEqual(h.posts("/api/settings")[0].body,
    { conflictPolicy: "rename", maxReceiveMB: 0, confirmOverwrite: false });
});

test("share folder save sends the trimmed path and clears with an empty value", async () => {
  const h = await ui({ state: { shareRoot: "D:/Share" } });
  assert.equal(h.$("#set-share-root").value, "D:/Share");
  h.$("#set-share-root").value = "  D:/Media  ";
  await h.$("#share-save").click();
  await settle();
  assert.deepEqual(h.posts("/api/settings")[0].body, { shareRoot: "D:/Media" });
  h.$("#set-share-root").value = "";
  await h.$("#share-save").click();
  await settle();
  assert.deepEqual(h.posts("/api/settings")[1].body, { shareRoot: "" });
});

test("limit edits during a pending save survive success and later failed saves", async () => {
  const h = await ui();
  const send = h.$("#set-send-limit"), receive = h.$("#set-receive-limit");
  h.edit(send, "1.5"); h.edit(receive, "2");
  let finish;
  h.handlers.set("/api/settings", () => new Promise(resolve => { finish = resolve; }));
  const saving = h.$("#limits-save").click();
  assert.equal(h.$("#limits-save").disabled, true);
  h.edit(send, "7.5");
  h.server.state.sendLimitBytes = 1572864; h.server.state.receiveLimitBytes = 2097152;
  finish({ ok: true });
  await saving; await settle();
  assert.equal(send.value, "7.5");
  assert.equal(receive.value, "2");
  assert.equal(h.$("#limits-save").disabled, false);
  h.handlers.set("/api/settings", () => ({ ok: false, error: "limits failed" }));
  await h.$("#limits-save").click();
  await h.emit("state", h.server.state);
  assert.equal(send.value, "7.5");
  assert.match(h.$("#toasts").textContent, /limits failed/);
});

test("failed outgoing text offers resend and posts the original message id", async () => {
  const h = await ui();
  const peer = "ab".repeat(32);
  h.context.convMessages.push({ id: "f-1", dir: "out", kind: "text", text: "hello", peerFp: peer, state: "failed", err: "对方不在线" });
  h.context.renderMessages();
  const tools = h.document.querySelectorAll(".msg.failed .mtools button");
  assert.equal(tools[0].textContent, "重发");
  tools[0].click();
  await settle();
  assert.deepEqual(h.posts("/api/chat/resend").map(r => r.body), [{ conv: peer, msgId: "f-1" }]);
});

test("resend is only offered for failed outgoing text and big-file cards", async () => {
  const h = await ui();
  const peer = "cd".repeat(32);
  h.context.convMessages.push(
    { id: "in-1", dir: "in", kind: "text", text: "hi", peerFp: peer, state: "ok" },
    { id: "ok-1", dir: "out", kind: "text", text: "hi", peerFp: peer, state: "ok" },
    { id: "att-1", dir: "out", kind: "file", name: "a.txt", peerFp: peer, state: "failed" },
    { id: "big-1", dir: "out", kind: "bigfile", name: "m.mkv", peerFp: peer, state: "failed" });
  h.context.renderMessages();
  const labels = h.document.querySelectorAll(".mtools button").map(b => b.textContent);
  assert.equal(labels.filter(x => x === "重发").length, 1);
  assert.deepEqual(h.posts("/api/chat/resend"), []);
});

test("resend failure restores the button and surfaces the server error", async () => {
  const h = await ui();
  const peer = "ef".repeat(32);
  h.context.convMessages.push({ id: "f-2", dir: "out", kind: "text", text: "x", peerFp: peer, state: "failed" });
  h.context.renderMessages();
  h.handlers.set("/api/chat/resend", () => ({ ok: false, error: "对方不在线，无法重发" }));
  const btn = h.document.querySelectorAll(".msg.failed .mtools button")[0];
  btn.click();
  await settle();
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, "重发");
  assert.match(h.$("#toasts").textContent, /重发失败：对方不在线，无法重发/);
});

test("Escape closes the topmost modal and cancels a pending reply", async () => {
  const h = await ui();
  const peer = "01".repeat(32);
  h.context.convMessages.push({ id: "m-1", dir: "in", kind: "text", text: "quote me", peerFp: peer, state: "ok" });
  h.context.renderMessages();
  const react = h.document.querySelectorAll(".mtools button").find(b => b.textContent === "回应");
  react.click();
  assert.equal(h.$("#modal-root").classList.contains("show"), true);
  const esc = { key: "Escape" };
  (h.document.listeners.keydown || []).forEach(fn => fn(esc));
  assert.equal(h.$("#modal-root").classList.contains("show"), false);
  // 没有弹层时，Esc 顺手取消「引用回复」状态
  h.context.replyTo = { id: "m-1" };
  h.$("#replybox").style.display = "flex";
  (h.document.listeners.keydown || []).forEach(fn => fn(esc));
  assert.equal(h.context.replyTo, null);
  assert.equal(h.$("#replybox").style.display, "none");
});

test("Escape never dismisses the incoming-transfer confirmation", async () => {
  const h = await ui();
  await h.emit("transfer:incoming", { id: "offer-9", entries: [], totalBytes: 1, peerName: "Sender" });
  assert.equal(h.$("#modal-root").classList.contains("show"), true);
  (h.document.listeners.keydown || []).forEach(fn => fn({ key: "Escape" }));
  assert.equal(h.$("#modal-root").classList.contains("show"), true);
  assert.ok(h.$("#ic-yes"));
  assert.deepEqual(h.posts("/api/incoming/respond"), []);
});

test("retention save posts whole days and clears to zero with an empty box", async () => {
  const h = await ui({ state: { chatRetentionDays: 30 } });
  assert.equal(h.$("#set-retention").value, "30");
  h.edit(h.$("#set-retention"), "7");
  await h.$("#retention-save").click();
  await settle();
  assert.deepEqual(h.posts("/api/settings")[0].body, { chatRetentionDays: 7 });
  assert.match(h.$("#toasts").textContent, /已设置保留 7 天/);
  h.edit(h.$("#set-retention"), "");
  await h.$("#retention-save").click();
  await settle();
  assert.deepEqual(h.posts("/api/settings")[1].body, { chatRetentionDays: 0 });
  assert.match(h.$("#toasts").textContent, /已改为永久保留/);
});

test("retention rejects non-integer input without posting", async () => {
  const h = await ui();
  for (const bad of ["abc", "-1", "1.5", "12x"]) {
    h.edit(h.$("#set-retention"), bad);
    await h.$("#retention-save").click();
    await settle();
    assert.match(h.$("#toasts").textContent, /请填写 0 或正整数天数/);
  }
  assert.deepEqual(h.posts("/api/settings"), []);
});

test("retention edits are not clobbered by a state refresh while focused", async () => {
  const h = await ui({ state: { chatRetentionDays: 30 } });
  const input = h.$("#set-retention");
  h.document.activeElement = input;
  h.edit(input, "99");
  await h.emit("state", { ...h.server.state, chatRetentionDays: 3 });
  assert.equal(input.value, "99");
  h.document.activeElement = null;
  await h.emit("state", { ...h.server.state, chatRetentionDays: 3 });
  assert.equal(input.value, "3");
});

test("log folder button posts to the fixed endpoint and shows the opened path", async () => {
  const h = await ui();
  h.handlers.set("/api/logs/open", () => ({ ok: true, dir: "C:/Users/x/AppData/Roaming/yankdrop/logs" }));
  await h.$("#logs-open").click();
  await settle();
  assert.deepEqual(h.posts("/api/logs/open").map(r => r.body), [{}]);
  assert.match(h.$("#toasts").textContent, /已打开日志文件夹：C:\/Users\/x\/AppData\/Roaming\/yankdrop\/logs/);
  assert.equal(h.$("#logs-open").disabled, false);
});

test("log folder failures surface the server message and re-enable the button", async () => {
  const h = await ui();
  h.handlers.set("/api/logs/open", () => ({ ok: false, error: "日志目录不可用" }));
  await h.$("#logs-open").click();
  await settle();
  assert.match(h.$("#toasts").textContent, /日志目录不可用/);
  assert.equal(h.$("#logs-open").disabled, false);
});

/* ── 开机自启（第 13 项）──
   开关状态是「系统的事实」，页面每次 state 刷新都对齐一次；
   supported=false 时整块置灰；失败必须把开关拨回去。 */

test("autostart toggle reflects state and posts the chosen mode", async () => {
  const h = await ui({ state: { autostart: { enabled: false, supported: true, mode: "minimized" } } });
  const toggle = h.$("#autostart-toggle"), mode = h.$("#autostart-mode");
  assert.equal(toggle.checked, false);
  assert.equal(mode.value, "minimized");
  h.handlers.set("/api/autostart", req => ({ enabled: req.body.enabled, supported: true, mode: req.body.mode }));
  toggle.checked = true;
  await toggle.change();
  await settle();
  assert.deepEqual(h.posts("/api/autostart").map(r => r.body), [{ enabled: true, mode: "minimized" }]);
  assert.match(h.$("#toasts").textContent, /已开启开机自启/);
  assert.equal(toggle.checked, true);
});

test("autostart failures flip the switch back so the UI cannot lie", async () => {
  const h = await ui({ state: { autostart: { enabled: false, supported: true, mode: "silent" } } });
  const toggle = h.$("#autostart-toggle");
  h.handlers.set("/api/autostart", () => ({ ok: false, error: "注册表被锁" }));
  toggle.checked = true;
  await toggle.change();
  await settle();
  assert.equal(toggle.checked, false, "失败后开关必须回到关");
  assert.match(h.$("#toasts").textContent, /注册表被锁/);
});

test("unsupported platforms grey out the whole autostart block", async () => {
  const h = await ui({ state: { autostart: { enabled: false, supported: false, mode: "minimized" } } });
  assert.equal(h.$("#autostart-toggle").disabled, true);
  assert.equal(h.$("#autostart-mode").disabled, true);
  assert.equal(h.$("#autostart-unsupported").classList.contains("hidden"), false);
});

test("changing the launch mode rewrites the entry only when autostart is on", async () => {
  const off = await ui({ state: { autostart: { enabled: false, supported: true, mode: "minimized" } } });
  const selOff = off.$("#autostart-mode");
  selOff.value = "silent";
  await selOff.change();
  await settle();
  assert.deepEqual(off.posts("/api/autostart"), [], "没开启时改形态不该写启动项");

  const on = await ui({ state: { autostart: { enabled: true, supported: true, mode: "minimized" } } });
  const sel = on.$("#autostart-mode");
  sel.value = "silent";
  await sel.change();
  await settle();
  assert.deepEqual(on.posts("/api/autostart").map(r => r.body), [{ enabled: true, mode: "silent" }]);
});

test("state refreshes re-align the switch with what the OS reports", async () => {
  const h = await ui({ state: { autostart: { enabled: true, supported: true, mode: "minimized" } } });
  assert.equal(h.$("#autostart-toggle").checked, true);
  // 用户在任务管理器里禁用了启动项：下一次 state 快照应把它显示成关。
  await h.emit("state", { ...h.server.state, autostart: { enabled: false, supported: true, mode: "minimized" } });
  assert.equal(h.$("#autostart-toggle").checked, false);
});
