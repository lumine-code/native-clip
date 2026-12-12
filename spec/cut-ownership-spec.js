const path = require("node:path");

describe("Native Clip cut ownership", () => {
  const directory = path.resolve("cut-ownership");
  const first = path.join(directory, "first");
  const second = path.join(directory, "second");
  let main, files, effect;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
    files = [first, second];
    effect = 2;
    spyOn(main, "getFilepaths").and.callFake(() => files);
    spyOn(main, "getDropEffect").and.callFake(() => effect);
    spyOn(main, "setFilepaths").and.resolveTo();
    spyOn(main, "clearClipboard").and.resolveTo();
    // Pasting in place takes the duplicate-name branch without filesystem IO.
    spyOn(main, "findName").and.callFake((file) => file + ".copy");
    spyOn(main, "moveEntry").and.resolveTo();
  });

  afterEach(() => lumine.packages.deactivatePackage("native-clip"));

  it("does not mistake an earlier copy selection for a new cut", async () => {
    main.getFilepaths.and.returnValues([first], [second]);
    await main.pasteInto([directory]);
    expect(main.moveEntry).not.toHaveBeenCalled();
    expect(main.clearClipboard).not.toHaveBeenCalled();
    expect(main.setFilepaths).not.toHaveBeenCalled();
  });

  for (const change of ["files", "intent", "partial failure"]) {
    it(`preserves a newer clipboard after a move with changed ${change}`, async () => {
      main.moveEntry.and.callFake(async (source) => {
        if (source !== second) return;
        if (change === "intent") effect = 1;
        else files = [path.join(directory, "replacement")];
        if (change === "partial failure") throw new Error("move failed");
      });
      await main.pasteInto([directory]);
      expect(main.moveEntry).toHaveBeenCalledTimes(2);
      expect(main.clearClipboard).not.toHaveBeenCalled();
      expect(main.setFilepaths).not.toHaveBeenCalled();
    });
  }

  it("clears the original cut after completing its moves", async () => {
    await main.pasteInto([directory]);
    expect(main.moveEntry).toHaveBeenCalledTimes(2);
    expect(main.clearClipboard).toHaveBeenCalledTimes(1);
    expect(main.setFilepaths).not.toHaveBeenCalled();
  });
});
