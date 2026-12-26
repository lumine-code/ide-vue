const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { guardCompletionDocumentation } = require("../../lib/native-documentation");

describe("native Vue completion documentation", () => {
  const serviceFor = (symbol) => ({
    getCompletionsAtPosition: () => ({ entries: [{ symbol }] }),
  });

  it("preserves symbol identity and successful documentation", () => {
    const documentation = [{ kind: "text", text: "Original docs." }];
    const tags = [{ name: "deprecated", text: "Use another prop." }];
    const symbol = {
      getDocumentationComment: () => documentation,
      getJsDocTags: () => tags,
    };
    const service = serviceFor(symbol);
    guardCompletionDocumentation(service);
    assert.equal(service.getCompletionsAtPosition().entries[0].symbol, symbol);
    assert.equal(symbol.getDocumentationComment(), documentation);
    assert.equal(symbol.getJsDocTags(), tags);
  });

  it("uses the current native checker for released-snapshot documentation and tags", () => {
    const expired = () => {
      throw new Error("api: client error: snapshot 1 not found");
    };
    const symbol = { getDocumentationComment: expired, getJsDocTags: expired };
    const service = serviceFor(symbol);
    guardCompletionDocumentation(service);
    service.getCompletionsAtPosition();
    const tags = [{ name: "deprecated", text: "Use another prop." }];
    const checker = {
      getDocumentationCommentOfSymbol: mock.fn(() => "Current docs."),
      getJsDocTagsOfSymbol: mock.fn(() => tags),
    };
    assert.deepEqual(symbol.getDocumentationComment(checker), [
      { kind: "text", text: "Current docs." },
    ]);
    assert.equal(symbol.getJsDocTags(checker), tags);
    assert.deepEqual(
      checker.getDocumentationCommentOfSymbol.mock.calls.map((call) => call.arguments),
      [[symbol]],
    );
    assert.deepEqual(
      checker.getJsDocTagsOfSymbol.mock.calls.map((call) => call.arguments),
      [[symbol]],
    );
  });

  it("propagates unrelated failures and an unavailable current checker", () => {
    const error = new Error("Native transport closed.");
    const symbol = {
      getDocumentationComment() {
        throw error;
      },
    };
    const service = serviceFor(symbol);
    guardCompletionDocumentation(service);
    service.getCompletionsAtPosition();
    assert.throws(
      () => symbol.getDocumentationComment({ getDocumentationCommentOfSymbol() {} }),
      error,
    );
    const expired = new Error("api: client error: snapshot 2 not found");
    const stale = {
      getDocumentationComment() {
        throw expired;
      },
    };
    const other = serviceFor(stale);
    guardCompletionDocumentation(other);
    other.getCompletionsAtPosition();
    assert.throws(() => stale.getDocumentationComment({}), expired);
  });
});
