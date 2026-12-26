const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");
let main = require("../../lib/main");
const { dependencies } = require("../../package.json");
const {
  LiveLspClient,
  fileUri,
  position,
  positionParams,
  replaceOnce,
} = require("../../spec/helpers/live-lsp-client");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

const itemsOf = (completion) => completion?.items || completion || [];
const pathOf = (value) => path.normalize(fileURLToPath(value)).toLowerCase();

describe("ide-vue bundled server", () => {
  let adapter, client, disposable, rootPath, source, uri;

  beforeEach(
    async () => {
      main = (await lumine.packages.activatePackage("ide-vue")).mainModule;
      ({ adapter, disposable } = registerAdapter());
      rootPath = path.join(specDirectory, "fixtures", "drive");
      const filePath = path.join(rootPath, "App.vue");
      source = fs.readFileSync(filePath, "utf8");
      uri = fileUri(filePath);
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 60000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      await lumine.packages.deactivatePackage("ide-vue");
    },
    { timeout: 60000 },
  );

  it(
    "advertises the complete Vue protocol surface without unsupported claims",
    { timeout: 60000 },
    async () => {
      const { capabilities, serverInfo } = await client.start();
      assert.deepEqual(serverInfo, {
        name: "@vue/language-server",
        version: dependencies["@vue/language-server"],
      });
      assert.equal(capabilities.textDocumentSync, 2);
      assert.deepEqual(capabilities.diagnosticProvider, {
        interFileDependencies: false,
        workspaceDiagnostics: false,
      });
      assert.equal(capabilities.completionProvider.resolveProvider, true);
      assert.ok(
        ["<", ":", "@", ".", "/"].every((expected) =>
          capabilities.completionProvider.triggerCharacters.includes(expected),
        ),
      );
      assert.equal(capabilities.hoverProvider, true);
      assert.equal(capabilities.definitionProvider, true);
      assert.equal(capabilities.referencesProvider, true);
      assert.equal(capabilities.documentHighlightProvider, true);
      assert.equal(capabilities.documentSymbolProvider, true);
      assert.equal(capabilities.documentFormattingProvider, true);
      assert.equal(capabilities.documentRangeFormattingProvider, true);
      assert.deepEqual(capabilities.documentOnTypeFormattingProvider, {
        firstTriggerCharacter: ";",
        moreTriggerCharacter: ["}", "\n"],
      });
      assert.deepEqual(capabilities.renameProvider, { prepareProvider: true });
      assert.deepEqual(capabilities.codeActionProvider, {
        codeActionKinds: ["refactor"],
        resolveProvider: true,
      });
      assert.deepEqual(capabilities.inlayHintProvider, {});
      assert.equal(capabilities.semanticTokensProvider.full, true);
      assert.equal(capabilities.semanticTokensProvider.range, true);
      assert.ok(capabilities.semanticTokensProvider.legend.tokenTypes.includes("component"));
      assert.equal(capabilities.selectionRangeProvider, true);
      assert.equal(capabilities.foldingRangeProvider, true);
      assert.equal(capabilities.linkedEditingRangeProvider, true);
      assert.deepEqual(capabilities.documentLinkProvider, {});
      assert.equal(capabilities.colorProvider, true);
      assert.equal(capabilities.signatureHelpProvider, undefined);
      assert.equal(capabilities.callHierarchyProvider, undefined);
      assert.equal(capabilities.typeHierarchyProvider, undefined);
      assert.equal(capabilities.codeLensProvider, undefined);
    },
  );

  it(
    "uses the custom tsserver bridge for project and component completion",
    { timeout: 60000 },
    async () => {
      await client.start();
      client.open(uri, "vue", source);

      const tags = itemsOf(
        await client.request("textDocument/completion", {
          textDocument: { uri },
          position: position(15, 5),
          context: { triggerKind: 1 },
        }),
      );
      assert.ok(
        ["ChildCard", "Transition", "component"].every((expected) =>
          tags.map(({ label }) => label).includes(expected),
        ),
      );
      const component = tags.find(({ label }) => label === "ChildCard");
      const resolved = await client.request("completionItem/resolve", component);
      assert.equal(resolved.label, "ChildCard");
      assert.equal(resolved.data, undefined);

      const props = itemsOf(
        await client.request("textDocument/completion", {
          textDocument: { uri },
          position: position(15, 15),
          context: { triggerKind: 1 },
        }),
      );
      assert.ok(props.map(({ label }) => label).includes(":count"));
      await client.waitFor(
        () =>
          client
            .messages("tsserver/request")
            .some(({ params }) => JSON.stringify(params).includes("_vue:getComponentNames")),
        "component-name bridge request",
      );
      const customTraffic = JSON.stringify(client.messages("tsserver/request"));
      assert.ok(customTraffic.includes("_vue:projectInfo"));
      assert.ok(customTraffic.includes("_vue:getComponentNames"));
      assert.equal(client.stderr, "");
    },
  );

  it(
    "serves pull diagnostics, hover, structure, hints and semantic tokens",
    { timeout: 60000 },
    async () => {
      lumine.config.set("ide-vue.vue.inlayHints.missingProps", true);
      await client.start();
      client.open(uri, "vue", source);

      const diagnostic = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(diagnostic.kind, "full");
      assert.equal(diagnostic.items.length, 1);
      assert.equal(diagnostic.items[0].code, "css-propertyvalueexpected");
      assert.equal(diagnostic.items[0].source, "css");
      assert.equal(diagnostic.items[0].severity, 1);
      assert.deepEqual(diagnostic.items[0].range.start, position(23, 17));

      const hover = await client.request("textDocument/hover", positionParams(uri, 22, 27));
      assert.ok(JSON.stringify(hover.contents).includes("color"));

      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.deepEqual(
        symbols.map(({ name }) => name),
        ["template", "script setup", "style scoped"],
      );
      assert.ok(symbols[0].children.map(({ name }) => name).includes("main"));
      assert.ok(
        ["count", "doubled", "increment", "label"].every((expected) =>
          symbols[1].children.map(({ name }) => name).includes(expected),
        ),
      );
      assert.deepEqual(
        symbols[2].children.map(({ name }) => name),
        [".active", ".broken"],
      );

      const hints = await client.request("textDocument/inlayHint", {
        textDocument: { uri },
        range: { start: position(0, 0), end: position(24, 0) },
      });
      assert.equal(
        hints.some(({ label }) => JSON.stringify(label).includes("count")),
        true,
      );

      const semantic = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.ok(semantic.data.length > 50);
      assert.equal(semantic.data.length % 5, 0);
      const semanticRange = await client.request("textDocument/semanticTokens/range", {
        textDocument: { uri },
        range: { start: position(13, 0), end: position(19, 0) },
      });
      assert.ok(semanticRange.data.length > 0);
    },
  );

  it("navigates and edits CSS bindings embedded in the SFC", { timeout: 60000 }, async () => {
    await client.start();
    client.open(uri, "vue", source);

    const definition = await client.request("textDocument/definition", positionParams(uri, 22, 37));
    assert.ok(definition.length > 0);
    // CSS returns the richer LocationLink spelling while several other Vue
    // providers use plain Location values; ide accepts both forms.
    assert.equal(
      pathOf(definition[0].targetUri || definition[0].uri),
      path.join(rootPath, "App.vue").toLowerCase(),
    );
    assert.deepEqual(
      (definition[0].targetSelectionRange || definition[0].range).start,
      position(22, 8),
    );

    const references = await client.request("textDocument/references", {
      ...positionParams(uri, 22, 10),
      context: { includeDeclaration: true },
    });
    assert.ok(references.length >= 2);
    assert.equal(
      references.every(({ uri: value }) => pathOf(value) === pathOf(uri)),
      true,
    );

    const highlights = await client.request(
      "textDocument/documentHighlight",
      positionParams(uri, 4, 7),
    );
    assert.ok(highlights.length >= 3);
    assert.ok(highlights.map(({ kind }) => kind).includes(3));

    const prepared = await client.request(
      "textDocument/prepareRename",
      positionParams(uri, 22, 10),
    );
    assert.notEqual(prepared, null);
    const rename = await client.request("textDocument/rename", {
      ...positionParams(uri, 22, 10),
      newName: "--selected",
    });
    const renameEdits = rename.documentChanges
      ? rename.documentChanges.flatMap(({ edits = [] }) => edits)
      : Object.values(rename.changes || {}).flat();
    assert.ok(renameEdits.length >= 2);
    assert.equal(
      renameEdits.every(({ newText }) => newText.includes("selected")),
      true,
    );

    const links = await client.request("textDocument/documentLink", {
      textDocument: { uri },
    });
    assert.equal(
      links.some(({ target }) => target.includes("#L23")),
      true,
    );
  });

  it(
    "formats, refactors and serves the remaining structural features",
    { timeout: 60000 },
    async () => {
      await client.start();
      client.open(uri, "vue", source);

      const fixed = replaceOnce(source, ".broken { color: ; }\n");
      client.change(uri, fixed);
      const formatting = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.ok(formatting.length > 0);
      assert.equal(
        formatting.some(({ newText }) => newText.includes("#ff0000")),
        true,
      );
      const rangeFormatting = await client.request("textDocument/rangeFormatting", {
        textDocument: { uri },
        range: { start: position(21, 0), end: position(23, 0) },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.ok(rangeFormatting.length > 0);

      const action = (
        await client.request("textDocument/codeAction", {
          textDocument: { uri },
          range: { start: position(15, 4), end: position(15, 61) },
          context: { diagnostics: [], only: ["refactor"] },
        })
      ).find(({ title }) => title.includes("Extract"));
      assert.equal(action.kind, "refactor.move.newFile.dumb");
      const resolved = await client.request("codeAction/resolve", action);
      assert.ok(resolved.edit.documentChanges.length >= 2);
      assert.ok(JSON.stringify(resolved.edit).includes("NewComponent.vue"));

      const selections = await client.request("textDocument/selectionRange", {
        textDocument: { uri },
        positions: [position(15, 7)],
      });
      assert.notEqual(selections[0].parent.parent, undefined);
      const folds = await client.request("textDocument/foldingRange", {
        textDocument: { uri },
      });
      assert.ok(folds.length >= 6);
      const linked = await client.request("textDocument/linkedEditingRange", {
        ...positionParams(uri, 14, 4),
      });
      assert.equal(linked.ranges.length, 2);
      const colors = await client.request("textDocument/documentColor", {
        textDocument: { uri },
      });
      assert.equal(colors.length, 1);
      assert.deepEqual(colors[0].color, { red: 1, green: 0, blue: 0, alpha: 1 });
    },
  );

  it(
    "revalidates full-sync changes and applies live configuration",
    { timeout: 60000 },
    async () => {
      await client.start();
      client.open(uri, "vue", source);
      assert.equal(
        (await client.request("textDocument/diagnostic", { textDocument: { uri } })).items.length,
        1,
      );

      const fixed = replaceOnce(source, ".broken { color: ; }\n");
      client.change(uri, fixed, 2);
      assert.deepEqual(
        (await client.request("textDocument/diagnostic", { textDocument: { uri } })).items,
        [],
      );

      lumine.config.set("ide-vue.features.diagnostics", false);
      lumine.config.set("ide-vue.vue.suggest.componentNameCasing", "alwaysKebabCase");
      client.notify("workspace/didChangeConfiguration", {
        settings: adapter.getSettings(),
      });
      assert.equal(adapter.getSettings().typescript.validate.enable, false);
      assert.equal(adapter.getSettings().vue.suggest.componentNameCasing, "alwaysKebabCase");
      client.change(uri, source, 3);
      assert.deepEqual(
        (await client.request("textDocument/diagnostic", { textDocument: { uri } })).items,
        [],
      );
      client.closeDocument(uri);
    },
  );
});
