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
  click() {
    if (this.disabled) return;
    const event = { target: this };
    let result = this.onclick?.call(this, event);
    for (const handler of this.listeners.click || []) result = handler.call(this, event);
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
  const requests = [], copies = [], handlers = new Map();
  const server = {
    devices: clone(devices),
    state: { deviceName: "Test host", fingerprint: "self", version: "test", destDir: "D:/Recv",
      language: "zh", requireConfirm: true, sendLimitBytes: 0, receiveLimitBytes: 0, ...state },
  };
  const events = {};
  const context = vm.createContext({
    document, navigator: { clipboard: { writeText: text => { copies.push(text); return Promise.resolve(); } } },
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
  const edit = (input, value) => { input.value = value; input.oninput.call(input); };
  return { context, document, server, requests, copies, handlers, $, emit, edit,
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

test("receiving, unsupported and terminal tasks never expose pause", async () => {
  const h = await ui();
  for (const task of [
    { dir: "recv", state: "running", canPause: true },
    { dir: "send", state: "running", canPause: false },
    { dir: "send", state: "running" },
    { dir: "send", state: "done", canPause: true },
    { dir: "send", state: "canceled", canPause: true },
    { dir: "send", state: "failed", canPause: true },
  ]) {
    await h.emit("tasks", { tasks: [{ id: "task-1", ...task }] });
    assert.equal(h.document.querySelector("#tasks .task-pause"), null);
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
