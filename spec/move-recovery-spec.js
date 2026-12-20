const fs = require("node:fs/promises"),
  syncFs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

function reportMoveFailure(directory, fileName, error) {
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
      phase: "immediately-after-move-rejection",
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
      phase: "immediately-after-move-rejection",
      fixtureUnavailable: true,
    });
  }
  // IPC is best effort and never delays rethrowing the original error. This
  // later logical-subscription sample may arrive after fixture teardown.
  try {
    void Promise.resolve(lumine.fileWatchClient.diagnostics())
      .then(
        (watch) =>
          emit("NATIVE_CLIP_MOVE_FAILURE_WATCH", {
            phase: "asynchronous-logical-subscription-supplement",
            workerRunning: watch.workerRunning,
            pendingRequests: watch.pendingRequests,
            subscriptions: watch.subscriptions.flatMap((entry) => {
              const name = relative(entry.path);
              return name === null
                ? []
                : [
                    {
                      path: name,
                      kind: entry.kind,
                      recursive: entry.recursive,
                      active: entry.active,
                      closing: entry.closing,
                    },
                  ];
            }),
          }),
        () => emit("NATIVE_CLIP_MOVE_FAILURE_WATCH", { unavailable: true }),
      )
      .catch(() => {});
  } catch {
    emit("NATIVE_CLIP_MOVE_FAILURE_WATCH", { unavailable: true });
  }
}

describe("Native Clip overwrite failure recovery", () => {
  let main, directory, editor;
  beforeEach(async () => {
    jasmine.useRealClock();
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
    // The dependency resolves its backend only on use. Stub every exported
    // system-clipboard primitive before package activation, including clear.
    const clipboard = require("@lumine-code/clipboard-files");
    spyOn(clipboard, "readFilePaths").and.resolveTo([]);
    spyOn(clipboard, "readDropEffect").and.resolveTo(0);
    spyOn(clipboard, "writeFilePaths").and.resolveTo();
    spyOn(clipboard, "clear").and.resolveTo();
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
    it(`preserves the existing ${kind} and live source editor when native rename fails`, async () => {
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
      spyOn(fs, "rename").and.callFake((from, to) =>
        from === source ? Promise.reject(failure) : rename(from, to),
      );
      await expectAsync(main.moveEntry(source, destination, true)).toBeRejectedWith(failure);
      const retained = await fs.readFile(destinationFile, "utf8").catch((error) => error.code);
      expect(retained).toBe("Retained destination bytes");
      expect(await fs.readFile(sourceFile, "utf8")).toBe("Source bytes");
      expect(editor.getPath()).toBe(sourceFile);
      expect(editor.getText()).toBe(text);
      expect((await fs.readdir(directory)).sort()).toEqual(["destination", "source"]);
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
    expect(await fs.readFile(destination, "utf8")).toBe("Source bytes");
    expect(editor.getPath()).toBe(destination);
    expect(editor.getText()).toBe(text);
    expect((await fs.readdir(directory)).sort()).toEqual(["destination"]);
  });

  for (const fileName of ["owned.txt", "nested/owned.txt"]) {
    it(`replaces a nonempty directory and keeps the open destination ${fileName}`, async () => {
      const source = path.join(directory, "source"),
        destination = path.join(directory, "destination");
      const sourceFile = path.join(source, fileName);
      const file = path.join(destination, fileName);
      await fs.mkdir(path.dirname(sourceFile), { recursive: true });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(sourceFile, "Source bytes");
      await fs.writeFile(file, "Old bytes");
      editor = await lumine.workspace.open(file);
      await editor.getBuffer().getFileWatchStartPromise();
      editor.insertText("Unsaved ");
      const text = editor.getText();
      const changes = [];
      const lease = editor.onDidChangePath((value) => changes.push(value));
      try {
        try {
          await main.moveEntry(source, destination, true);
        } catch (error) {
          reportMoveFailure(directory, fileName, error);
          throw error;
        }
        expect(await fs.readFile(file, "utf8")).toBe("Source bytes");
        expect(editor.getPath()).toBe(file);
        expect(editor.getText()).toBe(text);
        expect(changes).toEqual([]);
        expect((await fs.readdir(directory)).sort()).toEqual(["destination"]);
      } finally {
        lease.dispose();
      }
    });
  }

  it("does not overwrite destination bytes when a staged cross-device copy fails", async () => {
    const source = path.join(directory, "source"),
      destination = path.join(directory, "destination");
    await fs.writeFile(source, "Source bytes");
    await fs.writeFile(destination, "Retained bytes");
    const rename = fs.rename.bind(fs),
      copy = fs.cp.bind(fs);
    const failure = Object.assign(new Error("Owned staged copy failed"), { code: "EIO" });
    spyOn(fs, "rename").and.callFake((from, to) =>
      from === source
        ? Promise.reject(Object.assign(new Error("Owned cross-device move"), { code: "EXDEV" }))
        : rename(from, to),
    );
    spyOn(fs, "cp").and.callFake(async (from, to, options) => {
      if (from !== source) return copy(from, to, options);
      const relative = path.relative(directory, to);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        throw Error("Escaping controlled copy");
      await fs.writeFile(to, "Partial copy");
      throw failure;
    });
    await expectAsync(main.moveEntry(source, destination, true)).toBeRejectedWith(failure);
    expect(await fs.readFile(destination, "utf8")).toBe("Retained bytes");
    expect(await fs.readFile(source, "utf8")).toBe("Source bytes");
    expect((await fs.readdir(directory)).sort()).toEqual(["destination", "source"]);
  });

  it("preserves the complete published directory and partial Core receipt if source removal fails", async () => {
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
    spyOn(fs, "rename").and.callFake((from, to) =>
      from === source
        ? Promise.reject(Object.assign(new Error("Owned cross-device move"), { code: "EXDEV" }))
        : rename(from, to),
    );
    spyOn(fs, "rm").and.callFake(async (target, options) => {
      if (target !== source) return remove(target, options);
      await remove(path.join(source, "first.txt"));
      throw failure;
    });
    await expectAsync(main.moveEntry(source, destination, true)).toBeRejectedWith(failure);
    expect(await fs.readFile(path.join(destination, "first.txt"), "utf8")).toBe("First bytes");
    expect(await fs.readFile(path.join(destination, "second.txt"), "utf8")).toBe("Second bytes");
    expect(await fs.readFile(path.join(source, "second.txt"), "utf8")).toBe("Second bytes");
    expect(editor.getPath()).toBe(path.join(destination, "first.txt"));
    expect(editor.getText()).toBe(text);
    expect((await fs.readdir(directory)).sort()).toEqual(["destination", "source"]);
  });

  it("retains original recovery data and releases the Core transaction when restoration is denied", async () => {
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
    spyOn(fs, "rename").and.callFake((from, to) => {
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
    expect(error instanceof AggregateError).toBe(true);
    expect(error?.errors).toEqual([failure, restore]);
    const retained = (await fs.readdir(directory)).find((name) =>
      name.startsWith(".native-clip-recovery-"),
    );
    expect(retained).toBeDefined();
    if (retained) {
      expect(
        await fs.readFile(path.join(directory, retained, "destination/retained.txt"), "utf8"),
      ).toBe("Retained bytes");
      expect(error.message).toContain(path.join(directory, retained, "destination"));
    }
    expect(editor.getPath()).toBe(path.join(source, "owned.txt"));
    editor.insertText("Still editable ");
    expect(editor.getText()).toBe("Still editable Source bytes");
  });
});
