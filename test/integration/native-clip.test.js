const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("native-clip", () => {
  let mainModule;

  beforeEach(async () => {
    mainModule = (await lumine.packages.activatePackage("native-clip")).mainModule;
  });

  afterEach(() => lumine.packages.deactivatePackage("native-clip"));

  describe("getCopyName", () => {
    it("returns the original path for index 0", () => {
      const dst = path.join("C:", "tmp", "file.txt");
      assert.equal(mainModule.getCopyName(dst, 0), dst);
    });

    it("appends the copy suffix for later indices", () => {
      const dst = path.join("C:", "tmp", "file.txt");
      assert.equal(mainModule.getCopyName(dst, 1), path.join("C:", "tmp", "file - Copy.txt"));
      assert.equal(mainModule.getCopyName(dst, 3), path.join("C:", "tmp", "file - Copy (3).txt"));
    });
  });

  describe("findName", () => {
    let dir;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-clip-"));
    });

    afterEach(() => {
      // Retries because Windows keeps a directory non-empty until the last handle on a
      // child closes, and `force` swallows only ENOENT.
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    it("returns the path unchanged when nothing exists", async () => {
      const dst = path.join(dir, "a.txt");
      assert.equal(await mainModule.findName(dst), dst);
    });

    it("skips over existing copies", async () => {
      const dst = path.join(dir, "a.txt");
      fs.writeFileSync(dst, "x");
      fs.writeFileSync(path.join(dir, "a - Copy.txt"), "x");
      assert.equal(await mainModule.findName(dst), path.join(dir, "a - Copy (2).txt"));
    });
  });

  describe("treePaste", () => {
    let dir, srcDir, dstDir, fakePaths, fakeEffect, cleared;

    beforeEach((t) => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-clip-"));
      srcDir = path.join(dir, "src");
      dstDir = path.join(dir, "dst");
      fs.mkdirSync(srcDir);
      fs.mkdirSync(dstDir);
      fs.writeFileSync(path.join(srcDir, "file.txt"), "content");

      fakePaths = [path.join(srcDir, "file.txt")];
      fakeEffect = 1; // DROP_EFFECT_COPY
      cleared = false;
      mainModule.treeView = { selectedPaths: () => [dstDir] };
      t.mock.method(mainModule, "getFilepaths", () => fakePaths);
      t.mock.method(mainModule, "getDropEffect", () => fakeEffect);
      t.mock.method(mainModule, "clearClipboard", () => {
        cleared = true;
      });
      // Answered per test; the default skips so an unexpected conflict can
      // never hang the suite on a real notification.
      t.mock.method(mainModule, "promptConflict", async () => ({ choice: "skip", all: false }));
      t.mock.method(lumine.notifications, "addSuccess");
    });

    afterEach(() => {
      mainModule.treeView = null;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    it("copies clipboard files into the selected directory", async () => {
      await mainModule.treePaste();
      assert.equal(fs.readFileSync(path.join(dstDir, "file.txt"), "utf8"), "content");
      assert.equal(fs.existsSync(path.join(srcDir, "file.txt")), true);
      assert.equal(mainModule.promptConflict.mock.callCount(), 0);
      assert.equal(cleared, false);
      assert.ok(lumine.notifications.addSuccess.mock.callCount() > 0);
    });

    it("replaces on collision when the prompt says so", async () => {
      fs.writeFileSync(path.join(dstDir, "file.txt"), "old");
      mainModule.promptConflict.mock.mockImplementation(async () => ({
        choice: "replace",
        all: false,
      }));
      await mainModule.treePaste();
      assert.equal(mainModule.promptConflict.mock.callCount(), 1);
      assert.equal(fs.readFileSync(path.join(dstDir, "file.txt"), "utf8"), "content");
    });

    it("keeps both on collision when the prompt says so", async () => {
      fs.writeFileSync(path.join(dstDir, "file.txt"), "old");
      mainModule.promptConflict.mock.mockImplementation(async () => ({
        choice: "keep-both",
        all: false,
      }));
      await mainModule.treePaste();
      assert.equal(fs.readFileSync(path.join(dstDir, "file.txt"), "utf8"), "old");
      assert.equal(fs.readFileSync(path.join(dstDir, "file - Copy.txt"), "utf8"), "content");
    });

    it("skips on collision when the prompt is dismissed", async () => {
      fs.writeFileSync(path.join(dstDir, "file.txt"), "old");
      await mainModule.treePaste();
      assert.equal(fs.readFileSync(path.join(dstDir, "file.txt"), "utf8"), "old");
      assert.equal(fs.existsSync(path.join(dstDir, "file - Copy.txt")), false);
    });

    for (const identities of [
      [9570149209407355n, 9570149209407357n],
      [0n, 0n],
    ]) {
      it(`asks about distinct files when ${identities[0] === 0n ? "file IDs are unavailable" : "file IDs round to the same number"}`, async (t) => {
        const source = path.join(srcDir, "file.txt");
        const destination = path.join(dstDir, "file.txt");
        fs.writeFileSync(destination, "old");
        const lstat = fs.promises.lstat.bind(fs.promises);
        t.mock.method(fs.promises, "lstat", async (filePath, options) => {
          const stat = await lstat(filePath, options);
          if (filePath === source || filePath === destination) {
            const identity = identities[filePath === source ? 0 : 1];
            stat.ino = options?.bigint ? identity : Number(identity);
          }
          return stat;
        });

        await mainModule.treePaste();
        assert.deepEqual(
          mainModule.promptConflict.mock.calls.map((call) => call.arguments),
          [[destination, false]],
        );
        assert.equal(fs.readFileSync(destination, "utf8"), "old");
        assert.deepEqual(fs.readdirSync(dstDir), ["file.txt"]);
      });
    }

    it("applies a sticky answer to every remaining conflict", async () => {
      fs.writeFileSync(path.join(srcDir, "other.txt"), "content2");
      fs.writeFileSync(path.join(dstDir, "file.txt"), "old");
      fs.writeFileSync(path.join(dstDir, "other.txt"), "old2");
      fakePaths = [path.join(srcDir, "file.txt"), path.join(srcDir, "other.txt")];
      mainModule.promptConflict.mock.mockImplementation(async () => ({
        choice: "replace",
        all: true,
      }));
      await mainModule.treePaste();
      assert.equal(mainModule.promptConflict.mock.callCount(), 1);
      assert.equal(fs.readFileSync(path.join(dstDir, "file.txt"), "utf8"), "content");
      assert.equal(fs.readFileSync(path.join(dstDir, "other.txt"), "utf8"), "content2");
    });

    it("moves files and clears the clipboard for a cut", async () => {
      fakeEffect = 2; // DROP_EFFECT_MOVE
      await mainModule.treePaste();
      assert.equal(fs.readFileSync(path.join(dstDir, "file.txt"), "utf8"), "content");
      assert.equal(fs.existsSync(path.join(srcDir, "file.txt")), false);
      assert.equal(cleared, true);
    });

    it("retargets an open document after a cut without changing its unsaved state", async () => {
      const document = { path: path.join(srcDir, "file.txt"), dirty: true, muted: false };
      const registration = lumine.workspace.registerFileDocument({
        owner: document,
        getPath: () => document.path,
        setPath: (nextPath) => {
          document.path = nextPath;
        },
        beginFileOperation: () => {
          document.muted = true;
        },
        endFileOperation: () => {
          document.muted = false;
        },
      });
      try {
        fakeEffect = 2;
        await mainModule.treePaste();
        assert.equal(document.path, path.join(dstDir, "file.txt"));
        assert.equal(document.dirty, true);
        assert.equal(document.muted, false);
      } finally {
        registration.dispose();
      }
    });

    it("keeps the source document when a cross-device copy cannot remove its source", async (t) => {
      const source = path.join(srcDir, "file.txt");
      const target = path.join(dstDir, "file.txt");
      const document = { path: source, muted: false };
      const registration = lumine.workspace.registerFileDocument({
        owner: document,
        getPath: () => document.path,
        setPath: (nextPath) => {
          document.path = nextPath;
        },
        beginFileOperation: () => {
          document.muted = true;
        },
        endFileOperation: () => {
          document.muted = false;
        },
      });
      const rename = fs.promises.rename.bind(fs.promises);
      const remove = fs.promises.rm.bind(fs.promises);
      t.mock.method(fs.promises, "rename", (from, to) =>
        from === source
          ? Promise.reject(Object.assign(new Error("different device"), { code: "EXDEV" }))
          : rename(from, to),
      );
      t.mock.method(fs.promises, "rm", (target, options) =>
        target === source ? Promise.reject(new Error("source busy")) : remove(target, options),
      );
      try {
        await assert.rejects(mainModule.moveEntry(source, target, false), {
          message: "source busy",
        });
        assert.equal(document.path, source);
        assert.equal(document.muted, false);
        assert.equal(fs.existsSync(source), true);
        assert.equal(fs.existsSync(target), true);
      } finally {
        registration.dispose();
      }
    });

    it("keeps the clipboard when every entry of a cut is skipped", async () => {
      fakeEffect = 2; // DROP_EFFECT_MOVE
      fs.writeFileSync(path.join(dstDir, "file.txt"), "old");
      await mainModule.treePaste();
      assert.equal(fs.existsSync(path.join(srcDir, "file.txt")), true);
      assert.equal(cleared, false);
    });

    it("duplicates without a prompt when pasting into the source's own folder", async () => {
      const folder = path.join(dir, "folder");
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "inner.txt"), "x");
      fakePaths = [folder];
      mainModule.treeView = { selectedPaths: () => [folder] };
      await mainModule.treePaste();
      assert.equal(mainModule.promptConflict.mock.callCount(), 0);
      assert.equal(fs.existsSync(path.join(dir, "folder - Copy", "inner.txt")), true);
    });

    it("copies into an alias of its own parent without replacing its source", async () => {
      const alias = path.join(dir, "alias");
      fs.symlinkSync(srcDir, alias, process.platform === "win32" ? "junction" : "dir");
      mainModule.treeView = { selectedPaths: () => [alias] };
      mainModule.promptConflict.mock.mockImplementation(async () => ({
        choice: "replace",
        all: false,
      }));

      await mainModule.treePaste();

      assert.equal(mainModule.promptConflict.mock.callCount(), 0);
      assert.equal(fs.readFileSync(path.join(srcDir, "file.txt"), "utf8"), "content");
      assert.equal(fs.readFileSync(path.join(srcDir, "file - Copy.txt"), "utf8"), "content");
    });

    it("cuts into an alias of its own parent using a fresh name", async () => {
      const alias = path.join(dir, "alias");
      fs.symlinkSync(srcDir, alias, process.platform === "win32" ? "junction" : "dir");
      mainModule.treeView = { selectedPaths: () => [alias] };
      mainModule.promptConflict.mock.mockImplementation(async () => ({
        choice: "replace",
        all: false,
      }));
      fakeEffect = 2;

      await mainModule.treePaste();

      assert.equal(mainModule.promptConflict.mock.callCount(), 0);
      assert.equal(fs.readFileSync(path.join(srcDir, "file - Copy.txt"), "utf8"), "content");
      assert.equal(cleared, true);
    });

    it("refuses a direct move onto the same entry through a directory alias", async () => {
      const alias = path.join(dir, "alias");
      fs.symlinkSync(srcDir, alias, process.platform === "win32" ? "junction" : "dir");
      const source = path.join(srcDir, "file.txt");

      await assert.rejects(mainModule.moveEntry(source, path.join(alias, "file.txt"), true), {
        message: "Cannot move an entry onto itself",
      });

      assert.equal(fs.readFileSync(source, "utf8"), "content");
    });

    if (process.platform === "win32") {
      it("cuts into its own parent with different casing without deleting the source", async () => {
        mainModule.treeView = { selectedPaths: () => [srcDir.toUpperCase()] };
        mainModule.promptConflict.mock.mockImplementation(async () => ({
          choice: "replace",
          all: false,
        }));
        fakeEffect = 2;

        await mainModule.treePaste();

        assert.equal(mainModule.promptConflict.mock.callCount(), 0);
        assert.equal(fs.readFileSync(path.join(srcDir, "file - Copy.txt"), "utf8"), "content");
        assert.equal(cleared, true);
      });
    }

    it("copies directories recursively", async () => {
      const tree = path.join(srcDir, "tree");
      fs.mkdirSync(path.join(tree, "nested"), { recursive: true });
      fs.writeFileSync(path.join(tree, "nested", "deep.txt"), "deep");
      fakePaths = [tree];
      await mainModule.treePaste();
      assert.equal(
        fs.readFileSync(path.join(dstDir, "tree", "nested", "deep.txt"), "utf8"),
        "deep",
      );
    });
  });

  describe("provided service", () => {
    it("exposes the constants, the primitives and the high-level operations", () => {
      const service = mainModule.provideNativeClip();
      assert.equal(service.DROP_EFFECT_NONE, 0);
      assert.equal(service.DROP_EFFECT_COPY, 1);
      assert.equal(service.DROP_EFFECT_MOVE, 2);
      assert.equal(service.DROP_EFFECT_LINK, 4);
      for (const member of [
        "readFilePaths",
        "readDropEffect",
        "writeFilePaths",
        "clear",
        "cutPaths",
        "copyPaths",
        "pasteInto",
      ]) {
        assert.equal(typeof service[member], "function");
      }
    });
  });

  describe("cutPaths and copyPaths", () => {
    beforeEach((t) => {
      t.mock.method(mainModule, "setFilepaths", async () => {});
      t.mock.method(lumine.notifications, "addSuccess");
    });

    it("writes a move and confirms", async () => {
      await mainModule.cutPaths(["/a/b.txt"]);
      assert.ok(
        mainModule.setFilepaths.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [["/a/b.txt"], 2]),
        ),
      );
      assert.ok(lumine.notifications.addSuccess.mock.callCount() > 0);
    });

    it("writes a copy and confirms", async () => {
      await mainModule.copyPaths(["/a/b.txt", "/a/c.txt"]);
      assert.ok(
        mainModule.setFilepaths.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [["/a/b.txt", "/a/c.txt"], 1]),
        ),
      );
      assert.ok(lumine.notifications.addSuccess.mock.callCount() > 0);
    });

    it("does nothing for an empty selection", async () => {
      await mainModule.cutPaths([]);
      await mainModule.copyPaths();
      assert.equal(mainModule.setFilepaths.mock.callCount(), 0);
    });
  });

  // Runs against the real clipboard through @lumine-code/clipboard-files on
  // the natively backed platforms. On Linux the backend is Electron's
  // clipboard, whose selection reads do not answer in a hidden CI window —
  // the library's own CI covers the Linux formats through a real xclip
  // round-trip instead.
  describe(
    "clipboard round-trip",
    { skip: process.platform === "linux" || process.env.LUMINE_TEST_SYSTEM_CLIPBOARD !== "true" },
    () => {
      let dir;

      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-clip-native-"));
      });

      afterEach(async () => {
        await mainModule.clearClipboard();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      });

      it("round-trips file paths and the drop effect", async () => {
        const file = path.join(dir, "roundtrip.txt");
        fs.writeFileSync(file, "x");

        await mainModule.setFilepaths([file], 2);
        assert.deepEqual(await mainModule.getFilepaths(), [file]);
        assert.equal(await mainModule.getDropEffect(), 2);

        await mainModule.clearClipboard();
        assert.deepEqual(await mainModule.getFilepaths(), []);
      });
    },
  );
});
