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

for (const task of [
  { state: "running", dir: "send", status: "50%" },
  { state: "done", dir: "send", verified: true, status: "ui.tasks.done" },
  { state: "done", dir: "recv", verified: false, status: "ui.tasks.doneUnverified" },
  { state: "failed", dir: "send", err: "连接失败", status: "ui.tasks.failed" },
  { state: "canceled", dir: "send", status: "ui.tasks.canceled" },
]) {
  test(`render ${task.dir} text task: ${task.state}, verified=${task.verified}`, () => {
    const rows = [];
    const requests = [];
    const cancel = {};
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
            assert.equal(selector, ".x");
            return cancel;
          } };
        },
      },
      t: key => key,
      esc: value => String(value),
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
    if (task.err) assert.ok(rows[0].innerHTML.includes(task.err));
    if (task.state === "running") {
      cancel.onclick();
      assert.deepEqual(requests, [{ path: "/api/cancel", body: { taskId: "text-task" } }]);
    }
  });
}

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
