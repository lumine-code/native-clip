const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Native Clip command availability", () => {
  let main, lease;
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
  });
  afterEach(async () => {
    lease?.dispose();
    await lumine.packages.deactivatePackage("native-clip");
    lease = null;
  });
  it("uses a passive tree snapshot without reading clipboard or initializing the tree", (t) => {
    let count = 0;
    const service = {
      getSelectionSnapshot: () => ({ count }),
      selectedPaths: t.mock.fn(),
    };
    lease = main.consumeTreeViewSelection(service);
    t.mock.method(main, "getFilepaths", () => {});
    const target = lumine.workspace.getElement();
    for (const command of ["native-clip:cut", "native-clip:copy", "native-clip:paste"])
      assert.equal(lumine.commands.canDispatch(target, command), false);
    count = 1;
    assert.equal(lumine.commands.canDispatch(target, "native-clip:paste"), true);
    assert.equal(service.selectedPaths.mock.callCount(), 0);
    assert.equal(main.getFilepaths.mock.callCount(), 0);
  });
});
