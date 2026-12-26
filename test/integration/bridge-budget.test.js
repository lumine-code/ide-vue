const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Vue bridge document and transport budgets", () => {
  let Budget, TsServerBridge, main, directory;
  beforeEach(() => {
    Budget = require("../../lib/bridge-budget");
    ({ TsServerBridge } = require("../../lib/tsserver-bridge"));
    main = require("../../lib/main");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-vue-budget-"));
    lumine.config.set("ide-vue.maxDocumentSize", 0.0625);
  });
  afterEach(() => {
    lumine.config.unset("ide-vue.maxDocumentSize");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("rejects giant open siblings using metadata before source extraction", () => {
    const editor = {
      getPath: () => "sibling.ts",
      getGrammar: () => ({}),
      getBuffer: () => ({ getLength: () => 600000000 }),
      getText: mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    assert.throws(() => main.textForEditors(new Set([editor])), {
      message: /synchronization budget/,
    });
    assert.equal(editor.getText.mock.callCount(), 0);
  });

  it("retires previously synchronized source after eligibility loss and recovers", async (t) => {
    let source = "before";
    const bridge = new TsServerBridge({ textForFile: () => Budget.assertText(source) });
    t.mock.method(bridge, "write", () => {});
    await bridge.request("query", { file: "sibling.ts" });
    source = "x".repeat(65537);
    await assert.rejects(bridge.request("query", { file: "sibling.ts" }), {
      message: /synchronization budget/,
    });
    assert.equal(bridge.openFiles.size, 0);
    assert.ok(
      bridge.write.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["close", { file: "sibling.ts" }, false]),
      ),
    );
    source = "after";
    await bridge.request("query", { file: "sibling.ts" });
    assert.equal(bridge.openFiles.get("sibling.ts"), "after");
  });

  it("closes and cancels the existing bridge document when an editor grows over budget", async (t) => {
    const { Disposable } = require("lumine");
    const file = path.join(directory, "live.vue");
    fs.writeFileSync(file, "small");
    const editor = await lumine.workspace.open(file);
    const getGrammarResult = { scopeName: "text.html.vue" };
    t.mock.method(editor, "getGrammar", () => getGrammarResult);
    let adapter, bridge;
    const original = TsServerBridge.prototype.ensureOpen;
    t.mock.method(TsServerBridge.prototype, "ensureOpen", function (name, text) {
      bridge = this;
      return original.call(this, name, text);
    });
    t.mock.method(TsServerBridge.prototype, "write", () => {});
    const subscription = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return new Disposable();
      },
    });
    const session = { state: "running", launch: {}, notify() {} };
    try {
      await adapter.handleServerNotification("tsserver/request", [1, "query", { file }], {
        session,
      });
      assert.equal(bridge.openFiles.has(file), true);
      const reject = mock.fn();
      bridge.pending.set(2, { file, reject, timer: setTimeout(() => {}, 1000) });
      editor.setText("x".repeat(65537));
      assert.equal(bridge.openFiles.has(file), false);
      assert.equal(reject.mock.calls.at(-1).arguments[0].name, "AbortError");
      assert.equal(bridge.pending.size, 0);
    } finally {
      subscription.dispose();
      editor.destroy();
    }
  });

  it("releases the bridge source on rename and on the last split closing", async (t) => {
    const { Disposable } = require("lumine");
    const file = path.join(directory, "live.vue");
    const renamed = path.join(directory, "renamed.vue");
    fs.writeFileSync(file, "content");
    const first = await lumine.workspace.open(file);
    const second = first.copy();
    lumine.workspace.getActivePane().splitRight({ items: [second] });
    for (const editor of [first, second])
      t.mock.method(
        editor,
        "getGrammar",
        (
          (value) => () =>
            value
        )({ scopeName: "text.html.vue" }),
      );
    let adapter, bridge;
    const write = t.mock.method(TsServerBridge.prototype, "write", function () {
      bridge = this;
    });
    const subscription = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return new Disposable();
      },
    });
    const session = { state: "running", launch: {}, notify() {} };
    const request = (file) =>
      adapter.handleServerNotification("tsserver/request", [1, "query", { file }], { session });
    try {
      await request(file);
      assert.equal(bridge.openFiles.get(file), "content");
      first.destroy();
      assert.equal(bridge.openFiles.has(file), true);
      second.getBuffer().setPath(renamed);
      assert.ok(
        write.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["close", { file }, false]),
        ),
      );
      assert.equal(bridge.openFiles.has(file), false);
      await request(renamed);
      assert.equal(bridge.openFiles.get(renamed), "content");
      second.destroy();
      assert.ok(
        write.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["close", { file: renamed }, false]),
        ),
      );
      assert.equal(bridge.retainedUnits, 0);
    } finally {
      subscription.dispose();
      first.destroy();
      second.destroy();
    }
  });

  it("decodes bounded disk chunks exactly and rejects sparse oversized input before reading", async (t) => {
    const file = path.join(directory, "source.ts");
    const source = "ą😀".repeat(20000);
    fs.writeFileSync(file, source);
    assert.equal(await Budget.readText(file), source);
    const fd = fs.openSync(file, "w");
    fs.ftruncateSync(fd, 600000000);
    fs.closeSync(fd);
    const original = fs.promises.open;
    const read = mock.fn(() => {
      throw new Error("unexpected read");
    });
    t.mock.method(fs.promises, "open", async (...args) => {
      const handle = await original(...args);
      t.mock.method(handle, "read", read);
      return handle;
    });
    await assert.rejects(Budget.readText(file), { message: /synchronization budget/ });
    assert.equal(read.mock.callCount(), 0);
  });

  it("rejects growth during bounded decoding and closes the descriptor", async (t) => {
    const file = path.join(directory, "growing.ts");
    fs.writeFileSync(file, "x");
    const original = fs.promises.open;
    let close;
    t.mock.method(fs.promises, "open", async (...args) => {
      const handle = await original(...args);
      const read = handle.read.bind(handle);
      let grown = false;
      t.mock.method(handle, "read", async (...readArgs) => {
        if (!grown) {
          grown = true;
          await fs.promises.appendFile(file, "a".repeat(65537));
        }
        return read(...readArgs);
      });
      close = t.mock.method(handle, "close");
      return handle;
    });
    await assert.rejects(Budget.readText(file), { message: /synchronization budget/ });
    assert.notEqual(close.mock.callCount(), 0);
  });

  it("shares concurrent disk reads and closes the source after the last request", async (t) => {
    const file = path.join(directory, "source.ts");
    fs.writeFileSync(file, "source");
    const read = t.mock.method(Budget, "readText");
    const bridge = new TsServerBridge({ textForFile: () => undefined });
    const write = t.mock.method(bridge, "write", async () => "result");
    const results = await Promise.all([
      bridge.request("first", { file }),
      bridge.request("second", { file }),
    ]);
    assert.deepEqual(results, ["result", "result"]);
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual(
      write.mock.calls.map((call) => call.arguments).map(([command]) => command),
      ["open", "first", "second", "close"],
    );
    assert.equal(bridge.openFiles.size, 0);
  });

  it("cannot open a disk snapshot after its bridge source was suspended", async (t) => {
    let finishRead;
    const read = t.mock.method(
      Budget,
      "readText",
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const bridge = new TsServerBridge({ textForFile: () => undefined });
    const write = t.mock.method(bridge, "write", () => {});
    const request = bridge.request("query", { file: "removed.vue" });
    const rejection = assert.rejects(
      request,
      (error) => error != null && isDeepStrictEqual(error.name, "AbortError"),
    );
    await Promise.resolve();
    bridge.suspendFile("removed.vue");
    assert.equal(read.mock.calls.at(-1).arguments[1].aborted, true);
    finishRead("old text");
    await rejection;
    assert.equal(write.mock.callCount(), 0);
  });

  it("preflights dense protocol structures before spawning or recording requests", (t) => {
    const bridge = new TsServerBridge({ textForFile: () => "" });
    t.mock.method(bridge, "start", () => {});
    assert.throws(() => bridge.write("query", new Array(200001).fill(0), true), {
      message: /structure/,
    });
    assert.equal(bridge.start.mock.callCount(), 0);
    assert.equal(bridge.pending.size, 0);
    assert.equal(bridge.sequence, 0);
  });

  it("rejects oversized responses at the header and retires pending state", (t) => {
    const bridge = new TsServerBridge({ textForFile: () => "" });
    bridge.child = { kill: mock.fn() };
    const child = bridge.child;
    const reject = mock.fn();
    bridge.pending.set(1, { reject, timer: setTimeout(() => {}, 1000) });
    t.mock.method(bridge, "write", () => {});
    bridge.ensureOpen("sibling.ts", "prior");
    bridge.receive(Buffer.from(`Content-Length: ${Budget.FRAME_LIMIT + 1}\r\n\r\n`));
    assert.notEqual(reject.mock.callCount(), 0);
    assert.ok(child.kill.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["SIGKILL"])));
    assert.equal(bridge.buffer.length, 0);
    assert.equal(bridge.openFiles.size, 0);
    assert.equal(bridge.pending.size, 0);
  });

  it("rejects runaway headers and accepts complete bounded response chunks", () => {
    const bridge = new TsServerBridge({ textForFile: () => "" });
    const resolve = mock.fn();
    bridge.pending.set(1, { resolve, timer: setTimeout(() => {}, 1000) });
    const body = JSON.stringify({ type: "response", request_seq: 1, success: true, body: "ą😀" });
    const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    for (let offset = 0; offset < frame.length; offset += 7)
      bridge.receive(frame.subarray(offset, offset + 7));
    assert.deepEqual(
      resolve.mock.calls.map((call) => call.arguments),
      [["ą😀"]],
    );
    bridge.receive(Buffer.alloc(8193, 65));
    assert.equal(bridge.buffer.length, 0);
  });

  it("counts dense mixed line endings without allocating line arrays", () => {
    const { endLocation } = require("../../lib/tsserver-bridge");
    assert.deepEqual(endLocation("\r\n\r\n\n\r".repeat(100000) + "tail"), {
      line: 400001,
      offset: 5,
    });
  });
});
