const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("native-clip initialization cleanup", () => {
  let pack;

  beforeEach(async () => {
    if (lumine.packages.getLoadedPackage("native-clip"))
      await lumine.packages.unloadPackage("native-clip", { serialize: false });
    pack = lumine.packages.loadPackage("native-clip");
    pack.initializeForExternalUse("initialization cleanup spec");
    assert.equal(pack.mainActivationStarted, false);
  });

  afterEach(async () => {
    if (lumine.packages.getLoadedPackage("native-clip"))
      await lumine.packages.unloadPackage("native-clip", { serialize: false });
  });

  it("deactivates before activation and can activate afterwards", async () => {
    const scope = pack.lifecycleContext.subscriptions;
    await assert.doesNotReject(pack.deactivate());
    assert.equal(scope.disposed, true);
    const active = await lumine.packages.activatePackage("native-clip");
    assert.equal(active.mainActivated, true);
    assert.equal(active.lifecycleContext.subscriptions.disposed, false);
  });

  it("unloads an initialized main before activation", async () => {
    const scope = pack.lifecycleContext.subscriptions;
    await assert.doesNotReject(lumine.packages.unloadPackage("native-clip", { serialize: false }));
    assert.equal(scope.disposed, true);
    assert.equal(lumine.packages.getLoadedPackage("native-clip"), undefined);
  });
});
