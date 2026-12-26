const { describe, it, mock, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverContext } = require("../../spec/helpers/server-context");
const childProcess = require("child_process");
const { EventEmitter, once } = require("node:events");
const fs = require("fs");
const path = require("path");
let main = require("../../lib/main");
const { dependencies } = require("../../package.json");
const {
  bundledPluginProbeLocation,
  bundledTsdk,
  installServer,
  resolveServer: resolveServerWithContext,
} = require("../../lib/server");
const resolveServer = (configuredPath, tsdk, managedServer = null) =>
  resolveServerWithContext(
    serverContext({ rootPath: specDirectory, managedServer }),
    configuredPath,
    tsdk,
  );

let { TsServerBridge } = require("../../lib/tsserver-bridge");
const { endLocation, requestFile } = require("../../lib/tsserver-bridge");

const FEATURES = [
  "diagnostics",
  "autocomplete",
  "hover",
  "definition",
  "references",
  "symbols",
  "format",
  "rename",
  "codeActions",
  "inlayHints",
  "semanticTokens",
];

const registerAdapter = (overrides = {}) => {
  let adapter;
  const service = {
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
    ...overrides,
  };
  const disposable = main.consumeIde(service);
  return { adapter, disposable, service };
};

describe("ide-vue server resolution", () => {
  it("uses the configured executable and TypeScript SDK with stdio", async () => {
    const launch = await resolveServer(process.execPath, bundledTsdk());
    assert.ok(
      ((actual) =>
        actual != null &&
        isDeepStrictEqual(actual.command, process.execPath) &&
        isDeepStrictEqual(actual.args, ["--stdio", `--tsdk=${bundledTsdk()}`]) &&
        isDeepStrictEqual(actual.pluginProbeLocation, bundledPluginProbeLocation()))(launch),
    );
  });

  it("launches the exact bundled server through Electron's Node runtime", async () => {
    const tsdk = bundledTsdk();
    const launch = await resolveServer("", tsdk);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args.slice(1), ["--stdio", `--tsdk=${tsdk}`]);
    assert.equal(path.basename(launch.args[0]), "vue-language-server.js");
    assert.equal(fs.existsSync(launch.args[0]), true);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(launch.pluginProbeLocation, bundledPluginProbeLocation());
    assert.equal(
      require("@vue/language-server/package.json").version,
      dependencies["@vue/language-server"],
    );
    assert.equal(
      require("@vue/typescript-plugin/package.json").version,
      dependencies["@vue/typescript-plugin"],
    );
    assert.equal(
      require("typescript-native-bridge/package.json").version,
      dependencies["typescript-native-bridge"],
    );
  });

  it("installs a matched Vue generation and the native TypeScript 7 bridge", async () => {
    const api = {
      setServerInstallationStatus: mock.fn(),
      npmInstallPackage: mock.fn(async () => {}),
      npmPackageInstalledVersion: mock.fn(() => "3.3.13"),
    };
    const signal = new AbortController().signal;
    const result = await installServer({
      storagePath: specDirectory,
      version: "3.3.13",
      api,
      signal,
    });
    assert.deepEqual(
      api.npmInstallPackage.mock.calls.map((call) => call.arguments),
      [
        [
          "typescript-native-bridge",
          dependencies["typescript-native-bridge"],
          specDirectory,
          { signal },
        ],
        ["@vue/typescript-plugin", "3.3.13", specDirectory, { signal }],
        ["@vue/language-server", "3.3.13", specDirectory, { signal }],
      ],
    );
    assert.equal(result.version, "3.3.13");
  });

  it("rejects missing custom executables and TypeScript SDKs", async () => {
    await assert.rejects(resolveServer("", path.join(specDirectory, "missing")));
    await assert.rejects(resolveServer(path.join(specDirectory, "missing-server"), bundledTsdk()));
  });

  it("keeps configured servers independent of a broken managed toolchain", async () => {
    const managed = {
      directory: path.join(specDirectory, "missing-managed"),
      modulePath: path.join(specDirectory, "missing-managed", "server.js"),
      version: "9.9.9",
    };
    const launch = await resolveServer(process.execPath, "", managed);
    assert.equal(launch.tsdk, bundledTsdk());
    assert.equal(launch.pluginProbeLocation, bundledPluginProbeLocation());
    assert.equal(launch.version, undefined);
  });

  it("rejects an incomplete managed compiler instead of mixing generations", async () => {
    const managed = {
      directory: path.join(specDirectory, "missing-managed"),
      modulePath: require.resolve("@vue/language-server/bin/vue-language-server.js"),
      version: "9.9.9",
    };
    await assert.rejects(resolveServer("", "", managed), { message: /TypeScript SDK/ });
  });
});

describe("ide-vue TypeScript bridge primitives", () => {
  it("computes one-based tsserver end locations for every newline spelling", () => {
    assert.deepEqual(endLocation("one\ntwo"), { line: 2, offset: 4 });
    assert.deepEqual(endLocation("one\r\ntwo\r\n"), { line: 3, offset: 1 });
    assert.deepEqual(endLocation(""), { line: 1, offset: 1 });
  });

  it("finds Vue files in both custom notification argument shapes", () => {
    assert.equal(requestFile({ file: "App.vue" }), "App.vue");
    assert.equal(requestFile(["ChildCard.vue", true]), "ChildCard.vue");
    assert.equal(requestFile({ path: "App.vue" }), null);
    assert.equal(requestFile(), null);
  });

  it("does not read disk or forward a bridge request for a suspended open document", async (t) => {
    const bridge = new TsServerBridge({ textForFile: () => null });
    const read = t.mock.method(fs.promises, "open");
    t.mock.method(bridge, "write", () => {});
    assert.equal(await bridge.request("_vue:getComponentNames", ["suspended.vue"]), null);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(bridge.write.mock.callCount(), 0);
    bridge.ensureOpen("suspended.vue", "previous source");
    bridge.write.mock.resetCalls();
    await bridge.request("_vue:getComponentNames", ["suspended.vue"]);
    assert.deepEqual(
      bridge.write.mock.calls.map((call) => call.arguments),
      [["close", { file: "suspended.vue" }, false]],
    );
    assert.equal(bridge.openFiles.size, 0);
  });

  it("opens, updates and forwards requests through one tsserver process", async () => {
    const rootPath = path.join(specDirectory, "fixtures", "drive");
    const file = path.join(rootPath, "App.vue");
    let text = fs.readFileSync(file, "utf8");
    const bridge = new TsServerBridge({
      rootPath,
      tsdk: bundledTsdk(),
      textForFile: () => text,
    });
    try {
      const project = await bridge.request("_vue:projectInfo", {
        file,
        needFileNameList: false,
      });
      assert.equal(
        path.normalize(project.configFileName),
        path.normalize(path.join(rootPath, "tsconfig.json")),
      );
      assert.equal(project.languageServiceDisabled, false);
      const components = await bridge.request("_vue:getComponentNames", [file]);
      assert.ok(components.includes("ChildCard"));
      const templateStart = text.indexOf("<template>") + "<template>".length;
      const componentStart = text.indexOf("<ChildCard") - templateStart;
      const props = await bridge.request("_vue:getComponentProps", [file, componentStart]);
      assert.ok(
        props.some(
          (item) =>
            item != null &&
            isDeepStrictEqual(item.name, "count") &&
            isDeepStrictEqual(item.description, "Displayed count."),
        ),
      );
      assert.notEqual(props.find(({ name }) => name === "count").optional, true);
      assert.partialDeepStrictEqual(
        props.find(({ name }) => name === "ref_for"),
        { optional: true, boolean: true },
      );
      assert.ok(bridge.stderr.includes("TNB ACTIVE"));
      const diagnostics = await bridge.request("semanticDiagnosticsSync", { file });
      assert.ok(
        [2322, 2345].every((expected) => diagnostics.map(({ code }) => code).includes(expected)),
      );
      text = text.replace("const count = ref(1)", "const count = ref(2)");
      const updated = await bridge.request("_vue:getComponentNames", [file]);
      assert.ok(updated.includes("count"));
      assert.equal(bridge.openFiles.get(file), text);
    } finally {
      const child = bridge.child;
      await bridge.stop();
      assert.equal(child.exitCode, 0);
      assert.equal(child.signalCode, null);
    }
  });

  it("flushes the exit request and closes stdin for a bridge waiting for EOF", async (t) => {
    const child = childProcess.spawn(
      process.execPath,
      [
        "-e",
        `
        let input = "";
        process.stdin.on("data", chunk => input += chunk);
        process.stdin.on("end", () => {
          process.exit(JSON.parse(input).command === "exit" ? 0 : 1);
        });
        process.stderr.write("ready");
      `,
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    await once(child.stderr, "data");
    t.mock.method(childProcess, "spawn", () => child);
    const bridge = new TsServerBridge({ rootPath: specDirectory, tsdk: bundledTsdk() });
    bridge.start();
    await bridge.stop();
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, 0);
  });

  it("coalesces stop, rejects pending requests and kills an unresponsive process", async (t) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: mock.fn(), end: mock.fn() });
    child.kill = mock.fn((signal) => {
      assert.equal(signal, "SIGKILL");
      queueMicrotask(() => child.emit("exit", null, signal));
      return true;
    });
    t.mock.method(childProcess, "spawn", () => child);
    let forceStop;
    const timer = { unref: mock.fn() };
    const timers = {
      setTimeout(callback, delay) {
        assert.equal(delay, process.platform === "win32" ? 2000 : 1000);
        forceStop = callback;
        return timer;
      },
      clearTimeout: mock.fn(),
    };
    const managedProbe = path.join(specDirectory, "managed", "node_modules");
    const bridge = new TsServerBridge({
      rootPath: specDirectory,
      tsdk: bundledTsdk(),
      pluginProbeLocation: managedProbe,
      textForFile: () => undefined,
      timers,
    });
    const pending = bridge.request("_vue:projectInfo", {});
    const rejected = assert.rejects(pending, { message: "Vue tsserver bridge stopped" });

    const first = bridge.stop();
    const second = bridge.stop();

    assert.equal(second, first);
    const spawnArgs = childProcess.spawn.mock.calls.at(-1).arguments[1];
    assert.equal(spawnArgs[spawnArgs.indexOf("--pluginProbeLocations") + 1], managedProbe);
    await rejected;
    assert.equal(child.stdin.end.mock.callCount(), 1);
    assert.equal(JSON.parse(child.stdin.end.mock.calls[0].arguments[0]).command, "exit");
    assert.equal(timer.unref.mock.callCount(), 1);
    forceStop();
    await first;
    assert.equal(child.kill.mock.callCount(), 1);
    assert.deepEqual(
      timers.clearTimeout.mock.calls.map((call) => call.arguments),
      [[timer]],
    );
    await assert.rejects(bridge.request("_vue:projectInfo", {}), {
      message: "Vue tsserver bridge is stopped",
    });
  });

  it("does not report a stopped bridge when the hard kill cannot be sent", async (t) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} });
    child.kill = mock.fn(() => false);
    t.mock.method(childProcess, "spawn", () => child);
    let forceStop;
    const timers = {
      setTimeout(callback) {
        forceStop = callback;
        return {};
      },
      clearTimeout() {},
    };
    const bridge = new TsServerBridge({
      rootPath: specDirectory,
      tsdk: bundledTsdk(),
      textForFile: () => undefined,
      timers,
    });
    bridge.request("_vue:projectInfo", {}).catch(() => {});
    const stopping = bridge.stop();

    forceStop();

    await assert.rejects(stopping, { message: "Unable to kill Vue tsserver bridge" });
    assert.equal(bridge.stopped, false);
    assert.equal(bridge.child, child);
  });
});

describe("ide-vue adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    lumine.config.unset("ide-vue.tsdk");
    main = (await lumine.packages.activatePackage("ide-vue")).mainModule;
    ({ TsServerBridge } = require("../../lib/tsserver-bridge"));
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    lumine.config.unset("ide-vue.tsdk");
    await lumine.packages.deactivatePackage("ide-vue");
  });

  it("registers Vue SFCs as project-scoped stdio sessions", async () => {
    assert.equal(adapter.id, "ide-vue");
    assert.equal(adapter.displayName, "Vue Language Server");
    assert.deepEqual(adapter.grammarScopes, ["text.html.vue"]);
    assert.equal(adapter.languageId, "vue");
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-vue"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-vue.serverPath", "ide-vue.tsdk"]);
    const launch = await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
    assert.equal(launch.tsdk, bundledTsdk());
  });

  it("keeps nested Vue settings and matching TypeScript namespaces in one tree", () => {
    lumine.config.set("ide-vue.vue.format.template.initialIndent", false);
    lumine.config.set("ide-vue.typescript.preferences.quoteStyle", "single");
    const all = adapter.getSettings();
    assert.deepEqual(all.vue.format.template, {
      enabled: true,
      initialIndent: false,
    });
    assert.equal(all.typescript.preferences.quoteStyle, "single");
    assert.deepEqual(all.javascript, all.typescript);
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("maps Vue, embedded-language and TypeScript settings without flattening them", () => {
    lumine.config.set("ide-vue.features.diagnostics", false);
    lumine.config.set("ide-vue.features.autocomplete", false);
    lumine.config.set("ide-vue.features.hover", false);
    lumine.config.set("ide-vue.features.format", false);
    lumine.config.set("ide-vue.vue.suggest.componentNameCasing", "alwaysPascalCase");
    lumine.config.set("ide-vue.vue.inlayHints.missingProps", true);
    lumine.config.set("ide-vue.typescript.inlayHints.parameterNames", "all");
    lumine.config.set("ide-vue.html.autoClosingTags", false);
    const all = adapter.getSettings();
    assert.equal(all.vue.suggest.componentNameCasing, "alwaysPascalCase");
    assert.equal(all.vue.inlayHints.missingProps, true);
    assert.equal(all.typescript.validate.enable, false);
    assert.equal(all.typescript.suggest.enabled, false);
    assert.equal(all.typescript.inlayHints.parameterNames.enabled, "all");
    assert.equal(all.typescript.format.enable, false);
    assert.deepEqual(all.javascript, all.typescript);
    assert.deepEqual(all.html, {
      validate: false,
      format: { enable: false },
      completion: { autoClosingTags: false, autoCreateQuotes: true },
      hover: { documentation: false },
    });
    assert.deepEqual(all.css, { validate: false, format: { enable: false } });
    assert.deepEqual(all.scss, all.css);
    assert.deepEqual(all.less, all.css);
  });

  it("uses the Vue grammar override when server-side feature settings are built", () => {
    lumine.config.set("ide-vue.features.diagnostics", false);
    lumine.config.set("ide-vue.features.diagnostics", true, {
      scopeSelector: ".text.html.vue",
    });
    assert.equal(adapter.getSettings().typescript.validate.enable, true);
    assert.equal(adapter.getSettings().html.validate, true);
    lumine.config.unset("ide-vue.features.diagnostics", {
      scopeSelector: ".text.html.vue",
    });
  });

  it("bridges Volar's nonstandard tsserver request and response notifications", async (t) => {
    let bridgeTsdk;
    t.mock.method(TsServerBridge.prototype, "request", function () {
      bridgeTsdk = this.tsdk;
      return Promise.resolve(["ChildCard"]);
    });
    t.mock.method(TsServerBridge.prototype, "kill", () => {});
    lumine.config.set("ide-vue.tsdk", "C:\\invalid-new-tsdk");
    const session = {
      rootPath: specDirectory,
      launch: { tsdk: bundledTsdk() },
      notify: mock.fn(),
    };
    await adapter.handleServerNotification(
      "tsserver/request",
      [[17, "_vue:getComponentNames", ["App.vue"]]],
      { session },
    );
    assert.deepEqual(
      TsServerBridge.prototype.request.mock.calls.map((call) => call.arguments),
      [["_vue:getComponentNames", ["App.vue"]]],
    );
    assert.equal(bridgeTsdk, session.launch.tsdk);
    assert.deepEqual(
      session.notify.mock.calls.map((call) => call.arguments),
      [["tsserver/response", [17, ["ChildCard"]]]],
    );
    await adapter.handleServerNotification("window/logMessage", {}, { session });
    assert.equal(session.notify.mock.callCount(), 1);
    lumine.config.unset("ide-vue.tsdk");
    disposable.dispose();
    assert.equal(TsServerBridge.prototype.kill.mock.callCount(), 1);
  });

  it("reports one bridge failure while still answering every server request", async (t) => {
    const requestResult = Promise.reject(new Error("bridge exploded"));
    t.mock.method(TsServerBridge.prototype, "request", () => requestResult);
    t.mock.method(lumine.notifications, "addError", () => {});
    const session = {
      rootPath: specDirectory,
      launch: { tsdk: bundledTsdk() },
      notify: mock.fn(),
    };
    await adapter.handleServerNotification("tsserver/request", [1, "first", { file: "App.vue" }], {
      session,
    });
    await adapter.handleServerNotification("tsserver/request", [2, "second", { file: "App.vue" }], {
      session,
    });
    assert.deepEqual(
      session.notify.mock.calls.map((call) => call.arguments),
      [
        ["tsserver/response", [1, null]],
        ["tsserver/response", [2, null]],
      ],
    );
    assert.equal(lumine.notifications.addError.mock.callCount(), 1);
    const options = lumine.notifications.addError.mock.calls[0].arguments[1];
    assert.equal(options.detail, "bridge exploded");
    assert.equal(options.stack.includes("Error: bridge exploded"), true);
  });

  it("stops companion processes with their sessions", async (t) => {
    disposable.dispose();
    let changeSession;
    ({ adapter, disposable } = registerAdapter({
      onDidChangeSession(callback) {
        changeSession = callback;
        return { dispose() {} };
      },
    }));
    const requestResult = Promise.resolve({});
    t.mock.method(TsServerBridge.prototype, "request", () => requestResult);
    const stopResult = Promise.resolve();
    t.mock.method(TsServerBridge.prototype, "stop", () => stopResult);
    const session = {
      adapter,
      rootPath: specDirectory,
      launch: { tsdk: bundledTsdk() },
      notify() {},
    };
    await adapter.handleServerNotification(
      "tsserver/request",
      [1, "_vue:projectInfo", { file: "App.vue" }],
      { session },
    );
    changeSession({ session, state: "stopped" });
    assert.deepEqual(
      TsServerBridge.prototype.stop.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("does not create a companion process for a session that is stopping", async (t) => {
    t.mock.method(TsServerBridge.prototype, "request", () => {});
    const session = {
      rootPath: specDirectory,
      state: "stopping",
      notify: mock.fn(),
    };
    await adapter.handleServerNotification(
      "tsserver/request",
      [1, "_vue:projectInfo", { file: "App.vue" }],
      { session },
    );
    assert.equal(TsServerBridge.prototype.request.mock.callCount(), 0);
    assert.equal(session.notify.mock.callCount(), 0);
  });

  it("does not answer a bridge request after its session starts stopping", async (t) => {
    disposable.dispose();
    let changeSession;
    ({ adapter, disposable } = registerAdapter({
      onDidChangeSession(callback) {
        changeSession = callback;
        return { dispose() {} };
      },
    }));
    let resolveRequest;
    const requestResult = new Promise((resolve) => {
      resolveRequest = resolve;
    });
    t.mock.method(TsServerBridge.prototype, "request", () => requestResult);
    const stopResult = Promise.resolve();
    t.mock.method(TsServerBridge.prototype, "stop", () => stopResult);
    const session = {
      adapter,
      rootPath: specDirectory,
      launch: { tsdk: bundledTsdk() },
      state: "running",
      notify: mock.fn(),
    };
    const handling = adapter.handleServerNotification(
      "tsserver/request",
      [1, "_vue:projectInfo", { file: "App.vue" }],
      { session },
    );
    session.state = "stopping";
    changeSession({ session, state: "stopping" });
    resolveRequest({ configFileName: "tsconfig.json" });
    await handling;
    assert.equal(TsServerBridge.prototype.stop.mock.callCount(), 1);
    assert.equal(session.notify.mock.callCount(), 0);
  });
});

describe("ide-vue feature contracts", () => {
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-vue")).mainModule;
  });

  afterEach(async () => {
    for (const feature of FEATURES) lumine.config.unset(`ide-vue.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-vue");
  });

  it("declares exactly the features served by the adapter", () => {
    assert.deepEqual(Object.keys(definitions), FEATURES);
  });

  for (const feature of FEATURES) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-vue.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-vue package assets", () => {
  const root = path.join(specDirectory, "..");
  const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
  const pkg = require("../../package.json");
  const readme = read("README.md");

  it("uses one canonical short description", () => {
    assert.deepEqual(readme.split(/\r?\n/).slice(0, 3), ["# ide-vue", "", pkg.description]);
    assert.equal(pkg.description, "Vue language-server adapter.");
    assert.ok(pkg.description.length < 80);
  });

  it("publishes under lumine-code with an MIT license", () => {
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/ide-vue");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/ide-vue/issues");
    assert.ok(read("LICENSE").includes("Copyright (c) 2026 lumine-code"));
  });

  it("pins all bridge runtime dependencies exactly", () => {
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
      "@vue/language-server",
      "@vue/typescript-plugin",
      "typescript-native-bridge",
    ]);
    assert.equal(
      pkg.dependencies["@vue/typescript-plugin"],
      pkg.dependencies["@vue/language-server"],
    );
    assert.match(pkg.dependencies["typescript-native-bridge"], /\.tsgo\.7\.0\.2$/);
    for (const version of Object.values(pkg.dependencies))
      assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it("matches Windows paths after the server canonicalizes the drive", () => {
    assert.equal(
      main.pathKey("C:\\Project\\App.vue", "win32"),
      main.pathKey("c:/Project/App.vue", "win32"),
    );
    assert.notEqual(
      main.pathKey("/Project/App.vue", "linux"),
      main.pathKey("/Project/app.vue", "linux"),
    );
  });

  it("declares every setting read by the adapter", () => {
    const lookup = (keyPath) =>
      keyPath
        .split(".")
        .reduce(
          (schema, key) => (schema === pkg.configSchema ? schema : schema?.properties)?.[key],
          pkg.configSchema,
        );
    const used = [...read("lib/main.js").matchAll(/setting\("([A-Za-z.]+)"\)/g)].map(
      (match) => match[1],
    );
    for (const keyPath of new Set(used))
      assert.equal(`${keyPath}: ${Boolean(lookup(keyPath))}`, `${keyPath}: true`);
  });

  it("documents the nonstandard bridge and contains no legacy editor imports", () => {
    assert.ok(readme.includes("tsserver/request"));
    assert.ok(readme.includes("@vue/typescript-plugin"));
    for (const file of ["README.md", "package.json", "lib/main.js"])
      assert.doesNotMatch(read(file), /require\(["']atom["']\)|\bPulsar\b|atom-ide\//);
  });
});

describe("ide-vue shared server resolution", () => {
  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const launch = await resolveWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
    assert.equal(launch.tsdk, bundledTsdk());
    assert.equal(launch.pluginProbeLocation, bundledPluginProbeLocation());
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    await assert.rejects(resolveWithContext(context, ""), {
      message: "The managed installation is corrupt.",
    });
    assert.deepEqual(
      getManagedServer.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
