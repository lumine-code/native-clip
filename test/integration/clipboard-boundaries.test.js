const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

describe("Native Clip clipboard and provider boundaries", () => {
  let main, clipboard, directory, leases;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    clipboard = require("@lumine-code/clipboard-files");
    t.mock.method(clipboard, "readFilePaths", async () => []);
    t.mock.method(clipboard, "readDropEffect", async () => 2);
    t.mock.method(clipboard, "writeFilePaths", async () => {});
    t.mock.method(clipboard, "clear", async () => {});
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "native-clip-owned-boundary-"));
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("native-clip");
    await lumine.fileWatchClient.settlePendingTeardown();
    const target = path.resolve(directory);
    if (
      path.dirname(target) !== path.resolve(os.tmpdir()) ||
      !path.basename(target).startsWith("native-clip-owned-boundary-")
    )
      throw Error("Unsafe native-clip fixture cleanup");
    await fs.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  for (const outcome of ["skip", "failure", "success"]) {
    it(`keeps only pending cut files after partial ${outcome}`, async (t) => {
      const source = path.join(directory, "source");
      const destination = path.join(directory, "destination");
      await fs.mkdir(source);
      await fs.mkdir(destination);
      const first = path.join(source, "first.txt");
      const second = path.join(source, "second.txt");
      await fs.writeFile(first, "First bytes");
      await fs.writeFile(second, "Second bytes");
      clipboard.readFilePaths.mock.mockImplementation(async () => [first, second]);
      if (outcome === "skip") {
        await fs.writeFile(path.join(destination, "second.txt"), "Retained bytes");
        t.mock.method(main, "promptConflict", async () => ({ choice: "skip", all: false }));
      }
      if (outcome === "failure") {
        const move = main.moveEntry.bind(main);
        t.mock.method(main, "moveEntry", (src, dst, overwrite) =>
          src === second ? Promise.reject(new Error("Owned failure")) : move(src, dst, overwrite),
        );
      }
      await main.provideNativeClip().pasteInto([destination]);
      assert.equal(await fs.readFile(path.join(destination, "first.txt"), "utf8"), "First bytes");
      assert.equal(await fs.stat(first).catch(() => null), null);
      if (outcome === "success") {
        assert.ok(clipboard.clear.mock.callCount() > 0);
        assert.equal(clipboard.writeFilePaths.mock.callCount(), 0);
      } else {
        assert.equal(await fs.readFile(second, "utf8"), "Second bytes");
        assert.equal(clipboard.clear.mock.callCount(), 0);
        assert.deepEqual(globalThis.callArgs(clipboard.writeFilePaths), [[[second], 2]]);
      }
    });
  }
  it("keeps the current copy source after a failed tree provider update", async (t) => {
    const source = path.join(directory, "selected");
    leases.push(main.consumeTreeViewSelection({ selectedPaths: () => [source] }));
    const failure = new Error("Cannot refresh clipboard commands");
    const refresh = t.mock.method(lumine.commands, "invalidateAvailability", () => {
      throw failure;
    });
    try {
      assert.throws(
        () => main.consumeTreeViewSelection({ selectedPaths: () => [directory] }),
        (error) => error === failure,
      );
    } finally {
      refresh.mock.restore();
    }
    await main.treeCopy();
    assert.deepEqual(globalThis.callArgs(clipboard.writeFilePaths), [[[source], 1]]);
  });

  it("disposes a busy handle returned after its service withdrew during creation", async (t) => {
    const handle = { add: t.mock.fn(), remove: t.mock.fn(), dispose: t.mock.fn() };
    const registration = main.consumeBusySignal({
      create() {
        registration.dispose();
        return handle;
      },
    });
    leases.push(registration);
    const operation = t.mock.fn(async () => "done");
    assert.equal(await main.withBusy("copy", operation), "done");
    assert.equal(operation.mock.callCount(), 1);
    assert.equal(handle.dispose.mock.callCount(), 1);
    assert.equal(handle.add.mock.callCount(), 0);
    assert.equal(handle.remove.mock.callCount(), 0);
  });

  it("isolates old tree and progress registrations from the next activation", async (t) => {
    const oldTree = main.consumeTreeViewSelection({});
    const oldSignal = main.consumeBusySignal({});
    await lumine.packages.deactivatePackage("native-clip");
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
    const tree = { selectedPaths: () => [directory] };
    const handle = { add: t.mock.fn(), remove: t.mock.fn(), dispose: t.mock.fn() };
    leases.push(
      main.consumeTreeViewSelection(tree),
      main.consumeBusySignal({ create: () => handle }),
    );
    oldTree.dispose();
    oldSignal.dispose();
    assert.equal(main.treeView, tree);
    await main.withBusy("current", async () => {});
    assert.deepEqual(globalThis.callArgs(handle.add), [["current"]]);
    assert.equal(handle.dispose.mock.callCount(), 0);
  });

  for (const contract of ["tree-view.selection", "busy-signal"]) {
    function offer(label) {
      const provider = {
        add: mock.fn(),
        remove: mock.fn(),
        dispose: mock.fn(),
      };
      const api =
        contract === "tree-view.selection"
          ? {
              selectedPaths: mock.fn(() => [path.join(directory, label)]),
            }
          : { create: mock.fn(() => provider) };
      const lease = lumine.packages.serviceHub.provide(contract, "1.0.0", api);
      leases.push(lease);
      return { api, provider, lease };
    }
    async function act() {
      if (contract === "tree-view.selection") await main.treeCopy();
      else await main.withBusy("owned operation", async () => {});
    }
    for (const withdrawing of ["older", "newer"]) {
      it(`uses the remaining ${contract} edge after ${withdrawing} withdraws`, async () => {
        const older = offer("older");
        const newer = offer("newer");
        if (contract === "busy-signal") await act();
        const removed = withdrawing === "older" ? older : newer;
        const remaining = withdrawing === "older" ? newer : older;
        removed.lease.dispose();
        await act();
        if (contract === "tree-view.selection") {
          assert.ok(remaining.api.selectedPaths.mock.callCount() > 0);
          assert.equal(removed.api.selectedPaths.mock.callCount(), 0);
        } else {
          assert.ok(remaining.api.create.mock.callCount() > 0);
          globalThis.assertCalledWith(remaining.provider.add, "owned operation");
          if (withdrawing === "older") assert.equal(newer.provider.dispose.mock.callCount(), 0);
          else assert.equal(newer.provider.dispose.mock.callCount(), 1);
        }
      });
    }
    it(`uses the latest ${contract} edge for an ordinary action`, async () => {
      const older = offer("older");
      const newer = offer("newer");
      await act();
      const method = contract === "tree-view.selection" ? "selectedPaths" : "create";
      assert.equal(newer.api[method].mock.callCount(), 1);
      assert.equal(older.api[method].mock.callCount(), 0);
    });
  }
});
