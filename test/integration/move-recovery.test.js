const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  syncFs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

async function reportMoveFailure(directory, fileName, error, beforeRename) {
  const emit = (label, value) => {
    try {
      console.error(`${label} ${JSON.stringify(value)}`);
    } catch {
      // Diagnostics must never replace the original move error.
    }
  };
  const relative = (value) => {
    if (typeof value !== "string") return null;
    const result = path.relative(directory, value);
    if (result === ".." || result.startsWith(`..${path.sep}`) || path.isAbsolute(result))
      return null;
    return result.split(path.sep).join("/") || ".";
  };
  try {
    const recovery = syncFs
      .readdirSync(directory)
      .filter((name) => name.startsWith(".native-clip-recovery-"));
    const entries = [".", "source", `source/${fileName}`, "destination", `destination/${fileName}`];
    for (const name of recovery)
      entries.push(name, `${name}/destination`, `${name}/destination/${fileName}`);
    emit("NATIVE_CLIP_MOVE_FAILURE", {
      phase: "recovery-rename-rejected-before-release",
      beforeRename,
      error: {
        code: error.code,
        syscall: error.syscall,
        path: relative(error.path),
        destination: relative(error.dest),
      },
      runtime: {
        platform: process.platform,
        electron: process.versions.electron,
        node: process.versions.node,
        activeResources: process.getActiveResourcesInfo?.(),
      },
      fixture: entries.map((entry) => {
        try {
          const stat = syncFs.lstatSync(path.join(directory, entry));
          return {
            path: entry,
            kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
            size: stat.size,
            mode: stat.mode,
          };
        } catch (failure) {
          return { path: entry, errorCode: failure.code || "unavailable" };
        }
      }),
    });
  } catch {
    emit("NATIVE_CLIP_MOVE_FAILURE", {
      phase: "recovery-rename-rejected-before-release",
      fixtureUnavailable: true,
    });
  }
  // Sample before returning the rejection to moveEntry, which releases the
  // transaction and re-arms the editor's watch when it handles the error.
  try {
    const watch = await lumine.fileWatchClient.diagnostics();
    emit("NATIVE_CLIP_MOVE_FAILURE_WATCH", {
      phase: "recovery-rename-rejected-before-release",
      workerRunning: watch.workerRunning,
      pendingRequests: watch.pendingRequests,
      subscriptions: watch.subscriptions.flatMap(
        ({ path: target, kind, recursive, active, closing }) => {
          const name = relative(target);
          return name === null ? [] : [{ path: name, kind, recursive, active, closing }];
        },
      ),
    });
  } catch {
    emit("NATIVE_CLIP_MOVE_FAILURE_WATCH", { unavailable: true });
  }
}

describe("Native Clip overwrite failure recovery", () => {
  let main, directory, editor;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    // The dependency resolves its backend only on use. Stub every exported
    // system-clipboard primitive before package activation, including clear.
    const clipboard = require("@lumine-code/clipboard-files");
    t.mock.method(clipboard, "readFilePaths", async () => []);
    t.mock.method(clipboard, "readDropEffect", async () => 0);
    t.mock.method(clipboard, "writeFilePaths", async () => {});
    t.mock.method(clipboard, "clear", async () => {});
    main = (await lumine.packages.activatePackage("native-clip")).mainModule;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "native-clip-owned-recovery-"));
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("native-clip");
    await lumine.fileWatchClient.settlePendingTeardown();
    const target = path.resolve(directory);
    if (
      path.dirname(target) !== path.resolve(os.tmpdir()) ||
      !path.basename(target).startsWith("native-clip-owned-recovery-")
    )
      throw Error("Unsafe native-clip fixture cleanup");
    await fs.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  for (const kind of ["file", "directory"]) {
    it(`preserves the existing ${kind} and live source editor when native rename fails`, async (t) => {
      const source = path.join(directory, "source"),
        destination = path.join(directory, "destination");
      if (kind === "directory") {
        await fs.mkdir(source);
        await fs.mkdir(destination);
      }
      const sourceFile = kind === "directory" ? path.join(source, "owned.txt") : source;
      const destinationFile =
        kind === "directory" ? path.join(destination, "retained.txt") : destination;
      await fs.writeFile(sourceFile, "Source bytes");
      await fs.writeFile(destinationFile, "Retained destination bytes");
      editor = await lumine.workspace.open(sourceFile);
      editor.insertText("Unsaved ");
      const text = editor.getText();
      const rename = fs.rename.bind(fs);
      const failure = Object.assign(new Error("Owned source rename denied"), { code: "EACCES" });
      t.mock.method(fs, "rename", (from, to) =>
        from === source ? Promise.reject(failure) : rename(from, to),
      );
      await assert.rejects(main.moveEntry(source, destination, true), (error) =>
        require("node:util").isDeepStrictEqual(error, failure),
      );
      const retained = await fs.readFile(destinationFile, "utf8").catch((error) => error.code);
      assert.equal(retained, "Retained destination bytes");
      assert.equal(await fs.readFile(sourceFile, "utf8"), "Source bytes");
      assert.equal(editor.getPath(), sourceFile);
      assert.equal(editor.getText(), text);
      assert.deepEqual((await fs.readdir(directory)).sort(), ["destination", "source"]);
    });
  }

  it("keeps ordinary atomic file overwrite and current Core source identity", async () => {
    const source = path.join(directory, "source"),
      destination = path.join(directory, "destination");
    await fs.writeFile(source, "Source bytes");
    await fs.writeFile(destination, "Old bytes");
    editor = await lumine.workspace.open(source);
    editor.insertText("Unsaved ");
    const text = editor.getText();
    await main.moveEntry(source, destination, true);
    assert.equal(await fs.readFile(destination, "utf8"), "Source bytes");
    assert.equal(editor.getPath(), destination);
    assert.equal(editor.getText(), text);
    assert.deepEqual((await fs.readdir(directory)).sort(), ["destination"]);
  });

  for (const fileName of ["owned.txt", "nested/owned.txt"]) {
    it(`replaces a nonempty directory and keeps the open destination ${fileName}`, async (t) => {
      const source = path.join(directory, "source"),
        destination = path.join(directory, "destination");
      const sourceFile = path.join(source, fileName);
      const file = path.join(destination, fileName);
      await fs.mkdir(path.dirname(sourceFile), { recursive: true });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(sourceFile, "Source bytes");
      await fs.writeFile(file, "Old bytes");
      editor = await lumine.workspace.open(file);
      const buffer = editor.getBuffer();
      await buffer.getFileWatchStartPromise();
      editor.insertText("Unsaved ");
      const text = editor.getText();
      const changes = [];
      const lease = editor.onDidChangePath((value) => changes.push(value));
      const watch = buffer.nativeFileWatcher;
      let watchClosed = false;
      if (process.platform === "win32") {
        void watch.closed.then(
          () => {
            watchClosed = true;
          },
          () => {},
        );
      }
      const rename = fs.rename.bind(fs);
      const retain = t.mock.fn();
      t.mock.method(fs, "rename", async (from, to) => {
        if (
          from !== destination ||
          !path.basename(path.dirname(to)).startsWith(".native-clip-recovery-")
        )
          return rename(from, to);
        const beforeRename = {
          watchClosed,
          watchUnchanged: buffer.nativeFileWatcher === watch,
          operationDepth: buffer.fileWatchOperationDepth,
          pendingFileLoads: buffer.pendingFileLoads,
          repositoryDiscoveryPending:
            lumine.project.repositoryRegistry.bufferOwners.get(buffer)?.resolvingGeneration != null,
          activeResources: process.getActiveResourcesInfo?.(),
        };
        retain();
        if (process.platform === "win32") {
          assert.equal(watchClosed, true);
          assert.ok(beforeRename.operationDepth > 0);
        }
        try {
          await rename(from, to);
        } catch (error) {
          await reportMoveFailure(directory, fileName, error, beforeRename);
          throw error;
        }
      });
      try {
        await main.moveEntry(source, destination, true);
        assert.ok(retain.mock.callCount() > 0);
        assert.equal(await fs.readFile(file, "utf8"), "Source bytes");
        assert.equal(editor.getPath(), file);
        assert.equal(editor.getText(), text);
        assert.deepEqual(changes, []);
        assert.deepEqual((await fs.readdir(directory)).sort(), ["destination"]);
      } finally {
        lease.dispose();
      }
    });
  }

  if (process.platform === "win32") {
    for (const lockPersists of [false, true]) {
      it(`preserves recovery when an external directory lock ${lockPersists ? "persists" : "clears"}`, async (t) => {
        const source = path.join(directory, "source"),
          destination = path.join(directory, "destination");
        const file = path.join(destination, "nested", "owned.txt");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.mkdir(source);
        await fs.writeFile(file, "Old bytes");
        await fs.writeFile(path.join(source, "incoming.txt"), "Source bytes");
        const handle = await fs.open(file, "r");
        const rename = fs.rename.bind(fs);
        const failures = [];
        let lockReleased = false;
        t.mock.method(fs, "rename", async (from, to) => {
          try {
            await rename(from, to);
          } catch (error) {
            if (from === destination) {
              failures.push(error);
              if (!lockPersists && !lockReleased) {
                await handle.close();
                lockReleased = true;
              }
            }
            throw error;
          }
        });
        try {
          const error = await main.moveEntry(source, destination, true).then(
            () => null,
            (error) => error,
          );
          assert.ok(failures.length > 0);
          assert.equal(
            failures.every(({ code }) => code === "EPERM"),
            true,
          );
          if (lockPersists) {
            assert.equal(failures.length, 4);
            assert.equal(error, failures.at(-1));
            assert.equal(await fs.readFile(file, "utf8"), "Old bytes");
            assert.equal(
              await fs.readFile(path.join(source, "incoming.txt"), "utf8"),
              "Source bytes",
            );
            assert.deepEqual((await fs.readdir(directory)).sort(), ["destination", "source"]);
          } else {
            assert.equal(error, null);
            assert.equal(
              await fs.readFile(path.join(destination, "incoming.txt"), "utf8"),
              "Source bytes",
            );
            assert.deepEqual((await fs.readdir(directory)).sort(), ["destination"]);
          }
        } finally {
          if (!lockReleased) await handle.close();
        }
      });
    }

    for (const changed of ["source", "destination", "recovery slot"]) {
      it(`stops backup retries when the ${changed} changes`, async (t) => {
        const source = path.join(directory, "source"),
          destination = path.join(directory, "destination"),
          previous = path.join(directory, "previous");
        await fs.mkdir(source);
        await fs.mkdir(destination);
        await fs.writeFile(path.join(source, "incoming.txt"), "Source bytes");
        await fs.writeFile(path.join(destination, "retained.txt"), "Old bytes");
        const rename = fs.rename.bind(fs);
        const denied = Object.assign(new Error("External directory lock"), {
          code: "EPERM",
          syscall: "rename",
        });
        const retain = t.mock.fn();
        let recoveryPath;
        t.mock.method(fs, "rename", async (from, to) => {
          if (from !== destination) return rename(from, to);
          retain();
          if (changed === "recovery slot") {
            recoveryPath = to;
            await fs.writeFile(to, "Independent recovery data");
          } else {
            const changedPath = changed === "source" ? source : destination;
            await rename(changedPath, previous);
            await fs.mkdir(changedPath);
            await fs.writeFile(path.join(changedPath, "new.txt"), "Different entry");
          }
          throw denied;
        });

        const error = await main.moveEntry(source, destination, true).then(
          () => null,
          (error) => error,
        );
        assert.equal(retain.mock.callCount(), 1);
        if (changed === "recovery slot") {
          assert.equal(error?.cause, denied);
          assert.equal(await fs.readFile(recoveryPath, "utf8"), "Independent recovery data");
          assert.equal(
            await fs.readFile(path.join(destination, "retained.txt"), "utf8"),
            "Old bytes",
          );
        } else {
          assert.equal(error, denied);
          assert.equal(
            await fs.readFile(
              path.join(changed === "source" ? source : destination, "new.txt"),
              "utf8",
            ),
            "Different entry",
          );
          assert.deepEqual((await fs.readdir(directory)).sort(), [
            "destination",
            "previous",
            "source",
          ]);
        }
      });
    }
  }

  it("does not overwrite destination bytes when a staged cross-device copy fails", async (t) => {
    const source = path.join(directory, "source"),
      destination = path.join(directory, "destination");
    await fs.writeFile(source, "Source bytes");
    await fs.writeFile(destination, "Retained bytes");
    const rename = fs.rename.bind(fs),
      copy = fs.cp.bind(fs);
    const failure = Object.assign(new Error("Owned staged copy failed"), { code: "EIO" });
    t.mock.method(fs, "rename", (from, to) =>
      from === source
        ? Promise.reject(Object.assign(new Error("Owned cross-device move"), { code: "EXDEV" }))
        : rename(from, to),
    );
    t.mock.method(fs, "cp", async (from, to, options) => {
      if (from !== source) return copy(from, to, options);
      const relative = path.relative(directory, to);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        throw Error("Escaping controlled copy");
      await fs.writeFile(to, "Partial copy");
      throw failure;
    });
    await assert.rejects(main.moveEntry(source, destination, true), (error) =>
      require("node:util").isDeepStrictEqual(error, failure),
    );
    assert.equal(await fs.readFile(destination, "utf8"), "Retained bytes");
    assert.equal(await fs.readFile(source, "utf8"), "Source bytes");
    assert.deepEqual((await fs.readdir(directory)).sort(), ["destination", "source"]);
  });

  it("preserves the complete published directory and partial Core receipt if source removal fails", async (t) => {
    const source = path.join(directory, "source"),
      destination = path.join(directory, "destination");
    await fs.mkdir(source);
    await fs.mkdir(destination);
    await fs.writeFile(path.join(source, "first.txt"), "First bytes");
    await fs.writeFile(path.join(source, "second.txt"), "Second bytes");
    await fs.writeFile(path.join(destination, "retained.txt"), "Old bytes");
    editor = await lumine.workspace.open(path.join(source, "first.txt"));
    editor.insertText("Unsaved ");
    const text = editor.getText();
    const rename = fs.rename.bind(fs),
      remove = fs.rm.bind(fs),
      failure = Object.assign(new Error("Owned partial source deletion denied"), {
        code: "EACCES",
      });
    t.mock.method(fs, "rename", (from, to) =>
      from === source
        ? Promise.reject(Object.assign(new Error("Owned cross-device move"), { code: "EXDEV" }))
        : rename(from, to),
    );
    t.mock.method(fs, "rm", async (target, options) => {
      if (target !== source) return remove(target, options);
      await remove(path.join(source, "first.txt"));
      throw failure;
    });
    await assert.rejects(main.moveEntry(source, destination, true), (error) =>
      require("node:util").isDeepStrictEqual(error, failure),
    );
    assert.equal(await fs.readFile(path.join(destination, "first.txt"), "utf8"), "First bytes");
    assert.equal(await fs.readFile(path.join(destination, "second.txt"), "utf8"), "Second bytes");
    assert.equal(await fs.readFile(path.join(source, "second.txt"), "utf8"), "Second bytes");
    assert.equal(editor.getPath(), path.join(destination, "first.txt"));
    assert.equal(editor.getText(), text);
    assert.deepEqual((await fs.readdir(directory)).sort(), ["destination", "source"]);
  });

  it("retains original recovery data and releases the Core transaction when restoration is denied", async (t) => {
    const source = path.join(directory, "source"),
      destination = path.join(directory, "destination");
    await fs.mkdir(source);
    await fs.mkdir(destination);
    await fs.writeFile(path.join(source, "owned.txt"), "Source bytes");
    await fs.writeFile(path.join(destination, "retained.txt"), "Retained bytes");
    editor = await lumine.workspace.open(path.join(source, "owned.txt"));
    const rename = fs.rename.bind(fs),
      failure = Object.assign(new Error("Owned source rename denied"), { code: "EACCES" }),
      restore = Object.assign(new Error("Owned restore denied"), { code: "EPERM" });
    t.mock.method(fs, "rename", (from, to) => {
      if (from === source) return Promise.reject(failure);
      if (
        path.basename(from) === "destination" &&
        path.basename(path.dirname(from)).startsWith(".native-clip-recovery-")
      )
        return Promise.reject(restore);
      return rename(from, to);
    });
    let error;
    try {
      await main.moveEntry(source, destination, true);
    } catch (value) {
      error = value;
    }
    assert.equal(error instanceof AggregateError, true);
    assert.deepEqual(error?.errors, [failure, restore]);
    const retained = (await fs.readdir(directory)).find((name) =>
      name.startsWith(".native-clip-recovery-"),
    );
    assert.notEqual(retained, undefined);
    if (retained) {
      assert.equal(
        await fs.readFile(path.join(directory, retained, "destination/retained.txt"), "utf8"),
        "Retained bytes",
      );
      assert.ok(error.message.includes(path.join(directory, retained, "destination")));
    }
    assert.equal(editor.getPath(), path.join(source, "owned.txt"));
    editor.insertText("Still editable ");
    assert.equal(editor.getText(), "Still editable Source bytes");
  });
});
