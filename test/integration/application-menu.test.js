const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Native Clip application menu", () => {
  let main, editor, button, lease;
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
    editor = await lumine.workspace.open();
    button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    button.focus();
  });
  afterEach(async () => {
    lease?.dispose();
    lease = null;
    button.remove();
    editor.destroy();
    await lumine.packages.deactivatePackage("native-clip");
  });
  it("copies selected tree entries from another focused surface without duplicate dispatch", async (t) => {
    lease = main.consumeTreeViewSelection({
      selectedPaths: () => [__filename],
      getSelectionSnapshot: () => ({ count: 1, paths: [__filename] }),
    });
    t.mock.method(main, "copyPaths", async () => {});
    await lumine.commands.dispatch(button, "native-clip:copy");
    assert.deepEqual(
      main.copyPaths.mock.calls.map((call) => call.arguments),
      [[[__filename]]],
    );
  });
  it("declines an empty tree selection silently and leaves the clipboard untouched", async (t) => {
    lease = main.consumeTreeViewSelection({
      selectedPaths: () => [],
      getSelectionSnapshot: () => ({ count: 0, paths: [] }),
    });
    t.mock.method(main, "copyPaths", async () => {});
    t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(lumine.commands.dispatch(button, "native-clip:copy"), null);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
    assert.equal(main.copyPaths.mock.callCount(), 0);
  });
  it("declines a file clipboard command without Tree View silently", async (t) => {
    t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(lumine.commands.dispatch(button, "native-clip:paste"), null);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });
});
