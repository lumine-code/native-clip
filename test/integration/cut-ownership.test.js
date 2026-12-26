const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Native Clip cut ownership", () => {
  const directory = path.resolve("cut-ownership");
  const first = path.join(directory, "first");
  const second = path.join(directory, "second");
  let main, files, effect;

  beforeEach(async (t) => {
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
    files = [first, second];
    effect = 2;
    t.mock.method(main, "getFilepaths", () => files);
    t.mock.method(main, "getDropEffect", () => effect);
    t.mock.method(main, "setFilepaths", async () => {});
    t.mock.method(main, "clearClipboard", async () => {});
    // Pasting in place takes the duplicate-name branch without filesystem IO.
    t.mock.method(main, "findName", (file) => file + ".copy");
    t.mock.method(main, "moveEntry", async () => {});
  });

  afterEach(() => lumine.packages.deactivatePackage("native-clip"));

  it("does not mistake an earlier copy selection for a new cut", async () => {
    const responses = [[first], [second]];
    main.getFilepaths.mock.mockImplementation(() => responses.shift());
    await main.pasteInto([directory]);
    assert.equal(main.moveEntry.mock.callCount(), 0);
    assert.equal(main.clearClipboard.mock.callCount(), 0);
    assert.equal(main.setFilepaths.mock.callCount(), 0);
  });

  for (const change of ["files", "intent", "partial failure"]) {
    it(`preserves a newer clipboard after a move with changed ${change}`, async () => {
      main.moveEntry.mock.mockImplementation(async (source) => {
        if (source !== second) return;
        if (change === "intent") effect = 1;
        else files = [path.join(directory, "replacement")];
        if (change === "partial failure") throw new Error("move failed");
      });
      await main.pasteInto([directory]);
      assert.equal(main.moveEntry.mock.callCount(), 2);
      assert.equal(main.clearClipboard.mock.callCount(), 0);
      assert.equal(main.setFilepaths.mock.callCount(), 0);
    });
  }

  it("clears the original cut after completing its moves", async () => {
    await main.pasteInto([directory]);
    assert.equal(main.moveEntry.mock.callCount(), 2);
    assert.equal(main.clearClipboard.mock.callCount(), 1);
    assert.equal(main.setFilepaths.mock.callCount(), 0);
  });
});
