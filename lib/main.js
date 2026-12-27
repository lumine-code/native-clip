const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const fs = require("fs/promises");
const path = require("path");
const { setTimeout: delay } = require("node:timers/promises");

/**
 * Drop effect constants matching the Windows DROPEFFECT values, which the
 * clipboard-files library speaks on every platform.
 */
const DROP_EFFECT_NONE = 0;
const DROP_EFFECT_COPY = 1;
const DROP_EFFECT_MOVE = 2;
const DROP_EFFECT_LINK = 4;
const WINDOWS_DIRECTORY_RENAME_DELAYS = [25, 50, 100];

// Loaded lazily so the package can be required before its dependencies are
// installed, e.g. by a spec runner that stubs the clipboard entirely.
let clipboardLib = null;
function clipboard() {
  if (!clipboardLib) {
    clipboardLib = require("@lumine-code/clipboard-files");
  }
  return clipboardLib;
}

async function pathExists(pth) {
  try {
    await fs.access(pth);
    return true;
  } catch {
    return false;
  }
}

async function getEntry(filePath) {
  try {
    return await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function sameFileIdentity(first, second) {
  return (
    first != null &&
    second != null &&
    first.ino !== 0n &&
    first.ino === second.ino &&
    first.dev === second.dev
  );
}

async function sameEntry(first, second) {
  if (first === second) return true;
  try {
    const [a, b] = await Promise.all([getEntry(first), getEntry(second)]);
    if (!a || !b || a.dev !== b.dev) return false;
    // Comparing names alone misses case variants on Windows and paths through
    // directory symlinks. Keep 64-bit inode precision and compare the links
    // themselves when the filesystem provides their identities.
    if (a.ino !== 0n && b.ino !== 0n) return sameFileIdentity(a, b);
    if (a.isSymbolicLink() || b.isSymbolicLink()) return false;
    const [firstPath, secondPath] = await Promise.all([fs.realpath(first), fs.realpath(second)]);
    return firstPath === secondPath;
  } catch {
    return false;
  }
}

/**
 * Native Clip Package
 * File cut/copy/paste through the system clipboard, interoperating with the
 * platform file manager. Owns the tree-view commands and provides the same
 * operations as a service for other packages' surfaces.
 */
module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "native-clip",
      tips: [
        "You can copy files selected in the tree view to the system clipboard with {{ 'native-clip:copy' | keystroke }}",
      ],
    };
  },

  activate() {
    this.treeSelection = new ServiceSelection({
      onDidChange: () => lumine.commands.invalidateAvailability(),
    });
    this.busySelection = new ServiceSelection({
      onDidChange: (service) => this.retireBusyProvider(service),
    });
    this.busyProvider = null;
    this.disposables = new CompositeDisposable(
      this.treeSelection,
      this.busySelection,
      new Disposable(() => this.retireBusyProvider()),
    );
    this.disposables.add(
      lumine.commands.add("lumine-workspace", {
        "native-clip:cut": {
          description: "Cut the selected entries to the system clipboard.",
          isAvailable: () => this.hasTreeSelection(),
          didDispatch: () => this.treeCut(),
        },
        "native-clip:copy": {
          description: "Copy the selected entries to the system clipboard.",
          isAvailable: () => this.hasTreeSelection(),
          didDispatch: () => this.treeCopy(),
        },
        "native-clip:paste": {
          description: "Paste the system clipboard into the selected folder.",
          isAvailable: () => this.hasTreeSelection(),
          didDispatch: () => this.treePaste(),
        },
      }),
    );
  },

  deactivate() {
    const owner = this.disposables;
    this.disposables = this.treeSelection = this.busySelection = null;
    owner?.dispose();
  },

  // ===== Services ===== //

  /**
   * Provides the system clipboard service: the raw clipboard primitives plus
   * the high-level cut/copy/paste operations with their Lumine UI.
   * @returns {Object} Service object with clipboard methods and constants
   */
  provideNativeClip() {
    return {
      DROP_EFFECT_NONE,
      DROP_EFFECT_COPY,
      DROP_EFFECT_MOVE,
      DROP_EFFECT_LINK,

      readFilePaths: () => this.getFilepaths(),
      readDropEffect: () => this.getDropEffect(),
      writeFilePaths: (filePaths, dropEffect = DROP_EFFECT_COPY) =>
        this.setFilepaths(filePaths, dropEffect),
      clear: () => this.clearClipboard(),

      cutPaths: (filePaths) => this.cutPaths(filePaths),
      copyPaths: (filePaths) => this.copyPaths(filePaths),
      pasteInto: (destDirs) => this.pasteInto(destDirs),
    };
  },

  get treeView() {
    return this.treeSelection?.current ?? null;
  },

  consumeTreeViewSelection(service, delivery) {
    return this.treeSelection?.add(service, delivery) ?? new Disposable();
  },

  consumeBusySignal(service, delivery) {
    return this.busySelection?.add(service, delivery) ?? new Disposable();
  },

  retireBusyProvider(current) {
    const previous = this.busyProvider;
    if (!previous || previous.service === current) return;
    this.busyProvider = null;
    previous.handle.dispose();
  },

  getBusyProvider() {
    const selection = this.busySelection;
    if (!selection) return null;
    // Another consumer can call us before withdrawal reaches our own cleanup.
    this.retireBusyProvider(selection.current);
    const service = selection.current;
    if (!service) return null;
    if (!this.busyProvider) {
      const handle = service.create();
      if (!handle) return null;
      if (selection.current !== service || this.busyProvider) {
        handle.dispose();
        return null;
      }
      this.busyProvider = { service, handle };
    }
    return this.busyProvider.handle;
  },

  // ===== Clipboard primitives ===== //

  /** @returns {Promise<string[]>} File paths on the system clipboard */
  getFilepaths() {
    return clipboard().readFilePaths();
  },

  /** @returns {Promise<number>} Drop effect constant (NONE=0, COPY=1, MOVE=2, LINK=4) */
  getDropEffect() {
    return clipboard().readDropEffect();
  },

  /**
   * Writes file paths to the system clipboard with a drop effect.
   * @param {string[]} filePaths - Array of file paths to write
   * @param {number} dropEffect - Drop effect constant (default: COPY)
   */
  setFilepaths(filePaths, dropEffect = DROP_EFFECT_COPY) {
    return clipboard().writeFilePaths(filePaths, dropEffect);
  },

  /** Clears the system clipboard. */
  clearClipboard() {
    return clipboard().clear();
  },

  // ===== High-level operations ===== //

  /**
   * Cuts paths to the system clipboard and confirms with a notification.
   * @param {string[]} filePaths - Absolute paths to cut
   */
  async cutPaths(filePaths) {
    if (!filePaths || filePaths.length === 0) {
      return;
    }
    await this.setFilepaths(filePaths, DROP_EFFECT_MOVE);
    lumine.notifications.addSuccess(this.describeEntries("Cut", filePaths), {
      detail: filePaths.join("\n"),
      detailCollapsed: filePaths.length > 1,
    });
  },

  /**
   * Copies paths to the system clipboard and confirms with a notification.
   * @param {string[]} filePaths - Absolute paths to copy
   */
  async copyPaths(filePaths) {
    if (!filePaths || filePaths.length === 0) {
      return;
    }
    await this.setFilepaths(filePaths, DROP_EFFECT_COPY);
    lumine.notifications.addSuccess(this.describeEntries("Copied", filePaths), {
      detail: filePaths.join("\n"),
      detailCollapsed: filePaths.length > 1,
    });
  },

  describeEntries(verb, filePaths) {
    const what = filePaths.length === 1 ? "entry" : `${filePaths.length} entries`;
    return `${verb} ${what} to the system clipboard`;
  },

  /**
   * Pastes the system clipboard into the given directories. Collisions ask
   * what to do through a notification; progress shows on the busy signal.
   * @param {string[]} destDirs - Destination directories
   */
  async pasteInto(destDirs) {
    const dirs = [...new Set((destDirs || []).filter(Boolean).map((dir) => path.normalize(dir)))];
    if (dirs.length === 0) {
      return;
    }

    const owner = this.disposables;
    const srcs = [...(await this.getFilepaths())];
    if (srcs.length === 0) {
      lumine.notifications.addInfo("Nothing to paste", {
        detail: "The system clipboard holds no files.",
      });
      return;
    }

    const dropEffect = await this.getDropEffect();
    // Moving to several destinations at once would have to pick one winner,
    // so a multi-destination paste of a cut copies instead.
    const isMove = dropEffect === DROP_EFFECT_MOVE && dirs.length === 1;
    // The clipboard backend exposes paths and drop effect as separate reads.
    // A cut must still refer to the same selection before moving any file.
    if (isMove && !(await this.ownsCut(srcs, owner))) return;

    const jobs = [];
    for (const dstDir of dirs) {
      for (const src of srcs) {
        const srcNorm = path.normalize(src);
        let effectiveDstDir = dstDir;
        // Pasting a folder into itself or below itself lands next to the
        // source instead, matching what the file managers do.
        if (dstDir === srcNorm || dstDir.startsWith(srcNorm + path.sep)) {
          effectiveDstDir = path.dirname(srcNorm);
        }
        jobs.push({ src: srcNorm, dst: path.join(effectiveDstDir, path.basename(srcNorm)) });
      }
    }

    // Counted up front only to decide whether the prompt offers "All"
    // buttons; each entry re-checks the disk when its turn comes.
    let expectedConflicts = 0;
    for (const job of jobs) {
      if (!(await sameEntry(job.src, job.dst)) && (await pathExists(job.dst))) {
        expectedConflicts += 1;
      }
    }

    let pasted = 0;
    let skipped = 0;
    let failed = 0;
    let sticky = null;
    const moved = new Set();

    const title = `native-clip: pasting ${jobs.length === 1 ? "1 entry" : `${jobs.length} entries`}`;
    await this.withBusy(title, async () => {
      for (const job of jobs) {
        let dst = job.dst;
        let overwrite = false;
        if (await sameEntry(job.src, dst)) {
          // A duplicate in place: never a prompt, always a fresh name.
          dst = await this.findName(dst);
        } else if (await pathExists(dst)) {
          let choice = sticky;
          if (!choice) {
            const answer = await this.promptConflict(dst, expectedConflicts > 1);
            if (answer.all) {
              sticky = answer.choice;
            }
            choice = answer.choice;
          }
          if (choice === "skip") {
            skipped += 1;
            continue;
          }
          if (choice === "keep-both") {
            dst = await this.findName(dst);
          }
          if (choice === "replace") {
            overwrite = true;
          }
        }
        try {
          if (isMove) {
            await this.moveEntry(job.src, dst, overwrite);
          } else {
            await fs.cp(job.src, dst, {
              recursive: true,
              force: overwrite,
              errorOnExist: !overwrite,
            });
          }
          pasted += 1;
          if (isMove) moved.add(job.src);
        } catch (error) {
          failed += 1;
          lumine.notifications.addError(isMove ? "Failed to move" : "Failed to copy", {
            detail: `Source: ${job.src}\nDestination: ${dst}\n\n${error.message}`,
            dismissable: true,
          });
        }
      }
    });

    if (isMove && pasted > 0 && (await this.ownsCut(srcs, owner))) {
      // Keep cut entries that were skipped or failed available for a retry.
      const remaining = srcs.filter((src) => !moved.has(path.normalize(src)));
      if (remaining.length > 0) await this.setFilepaths(remaining, DROP_EFFECT_MOVE);
      else await this.clearClipboard();
    }
    if (pasted > 0) {
      const asides = [];
      if (skipped > 0) {
        asides.push(`${skipped} skipped`);
      }
      if (failed > 0) {
        asides.push(`${failed} failed`);
      }
      const count = pasted === 1 ? "1 entry" : `${pasted} entries`;
      const aside = asides.length > 0 ? ` (${asides.join(", ")})` : "";
      lumine.notifications.addSuccess(`${isMove ? "Moved" : "Pasted"} ${count}${aside}`);
    }
  },

  async ownsCut(paths, owner) {
    const [current, effect] = await Promise.all([this.getFilepaths(), this.getDropEffect()]);
    return (
      this.disposables === owner &&
      !owner?.disposed &&
      effect === DROP_EFFECT_MOVE &&
      current.length === paths.length &&
      current.every((entry, index) => entry === paths[index])
    );
  },

  /**
   * Asks what a paste should do with an entry that already exists.
   * @param {string} conflictPath - The destination that is already taken
   * @param {boolean} offerAll - Whether to offer answers for all conflicts
   * @returns {Promise<{choice: string, all: boolean}>} replace, keep-both or skip
   */
  promptConflict(conflictPath, offerAll) {
    return new Promise((resolve) => {
      const finish = (choice, all) => {
        resolve({ choice, all });
        notification.dismiss();
      };
      const buttons = [
        { text: "Replace", onDidClick: () => finish("replace", false) },
        { text: "Keep Both", onDidClick: () => finish("keep-both", false) },
        { text: "Skip", onDidClick: () => finish("skip", false) },
      ];
      if (offerAll) {
        buttons.push(
          { text: "Replace All", onDidClick: () => finish("replace", true) },
          { text: "Keep Both All", onDidClick: () => finish("keep-both", true) },
          { text: "Skip All", onDidClick: () => finish("skip", true) },
        );
      }
      const notification = lumine.notifications.addWarning("An entry already exists", {
        detail: `Path: ${conflictPath}`,
        description: "Choose what the paste should do with it.",
        dismissable: true,
        buttons,
      });
      // Closing the notification without choosing skips the entry.
      notification.onDidDismiss(() => resolve({ choice: "skip", all: false }));
    });
  },

  /**
   * Runs an operation with a message on the busy signal, when the service is
   * around; without it the operation simply runs unannounced.
   */
  async withBusy(title, fn) {
    const provider = this.getBusyProvider();
    if (provider) {
      provider.add(title);
    }
    try {
      return await fn();
    } finally {
      if (provider) {
        provider.remove(title);
      }
    }
  },

  // ===== tree-view ===== //

  selectedTreePaths() {
    if (!this.treeView) {
      if (lumine.workspace.getActivePaneItem())
        lumine.notifications.addWarning("Tree View is unavailable for file clipboard commands.");
      return [];
    }
    const paths = this.treeView.selectedPaths();
    if (paths.length === 0)
      lumine.notifications.addWarning("Select a tree-view file or directory first.");
    return paths;
  },

  hasTreeSelection() {
    return Boolean(this.treeView?.getSelectionSnapshot?.().count > 0);
  },

  /** Cuts the tree-view selection to the system clipboard. */
  async treeCut() {
    const paths = this.selectedTreePaths();
    if (paths.length > 0) {
      await this.cutPaths(paths);
    }
  },

  /** Copies the tree-view selection to the system clipboard. */
  async treeCopy() {
    const paths = this.selectedTreePaths();
    if (paths.length > 0) {
      await this.copyPaths(paths);
    }
  },

  /** Pastes the system clipboard into the directories the tree has selected. */
  async treePaste() {
    const paths = this.selectedTreePaths();
    if (paths.length === 0) return;
    const dstDirs = [];
    for (let sel of paths) {
      try {
        // A directory link is a destination folder, just as it is in the tree.
        if (!(await fs.stat(sel)).isDirectory()) {
          sel = path.dirname(sel);
        }
        if (!dstDirs.includes(sel)) {
          dstDirs.push(sel);
        }
      } catch (error) {
        lumine.notifications.addError(`Failed to read the selected entry`, {
          detail: `${sel}\n\n${error.message}`,
          dismissable: true,
        });
      }
    }
    if (dstDirs.length > 0) {
      await this.pasteInto(dstDirs);
    }
  },

  // ===== Tools ===== //

  /**
   * Moves a file or directory, replacing the destination when requested.
   * Falls back to copy + delete when the rename crosses devices.
   * @param {string} src - The source path
   * @param {string} dst - The destination path
   * @param {boolean} overwrite - Whether to replace an existing destination
   */
  async moveEntry(src, dst, overwrite) {
    const source = await fs.lstat(src, { bigint: true });
    const isDirectory = source.isDirectory();
    const rename = { oldPath: src, newPath: dst, isDirectory };
    const transaction = lumine.workspace.beginFileMove([rename]);
    let published = false;
    let confirmedRenames = [];
    let storage = null;
    let backup = null;
    let preserveStorage = false;
    let destinationTransaction = null;
    const storagePath = async () => {
      storage ||= await fs.mkdtemp(path.join(path.dirname(dst), ".native-clip-recovery-"));
      return storage;
    };
    const retainDestination = async (entry) => {
      const target = path.join(await storagePath(), "destination");
      // A transient backup must not move an open destination buffer to its
      // private path. Keep its watcher suspended until replacement/restoration.
      destinationTransaction = lumine.workspace.beginFileMove([
        { oldPath: dst, newPath: target, isDirectory: entry.isDirectory() },
      ]);
      await destinationTransaction.ready;
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(dst, target);
          break;
        } catch (error) {
          // A reader outside Lumine can still briefly pin a descendant on
          // Windows. Keep both move guards while waiting, and only retry the
          // atomic backup if the original entries and vacant slot still agree.
          const canWait =
            process.platform === "win32" &&
            entry.isDirectory() &&
            error.code === "EPERM" &&
            error.syscall === "rename";
          const wait = canWait ? WINDOWS_DIRECTORY_RENAME_DELAYS[attempt] : undefined;
          if (wait !== undefined) await delay(wait);
          const recovery = await getEntry(target).catch((inspectionError) => {
            preserveStorage = true;
            throw new AggregateError(
              [error, inspectionError],
              `Recovery storage could not be verified and remains at ${storage}`,
              { cause: error },
            );
          });
          if (recovery) {
            preserveStorage = true;
            throw new Error(`Unexpected recovery data remains at ${target}`, { cause: error });
          }
          if (wait === undefined) throw error;
          const canRetry = await Promise.all([getEntry(src), getEntry(dst)]).then(
            ([currentSource, currentDestination]) =>
              sameFileIdentity(source, currentSource) &&
              sameFileIdentity(entry, currentDestination),
            () => false,
          );
          if (!canRetry) throw error;
        }
      }
      backup = target;
    };
    const removedCopies = async () => {
      const removed = [];
      const pending = [rename];
      while (pending.length > 0) {
        const entry = pending.pop();
        const exists = await fs.lstat(entry.oldPath).then(
          () => true,
          (error) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
            throw error;
          },
        );
        if (!exists) {
          removed.push(entry);
          continue;
        }
        if (!entry.isDirectory) continue;
        for (const child of await fs.readdir(entry.newPath, { withFileTypes: true })) {
          pending.push({
            oldPath: path.join(entry.oldPath, child.name),
            newPath: path.join(entry.newPath, child.name),
            isDirectory: child.isDirectory(),
          });
        }
      }
      return removed;
    };
    try {
      await transaction.ready;
      const destination = await getEntry(dst);
      if (destination) {
        // Also guard the primitive: consumers can call it directly, and a
        // destination may have changed since the paste jobs were prepared.
        if (await sameEntry(src, dst)) throw new Error("Cannot move an entry onto itself");
        if (!overwrite) throw new Error(`Destination already exists: ${dst}`);
      }
      try {
        // Files can replace files atomically without first deleting user data.
        await fs.rename(src, dst);
        published = true;
        confirmedRenames = [rename];
      } catch (err) {
        if (err.code !== "EXDEV") {
          if (!destination || (!isDirectory && !destination.isDirectory())) throw err;
          // Nonempty directories and mixed entry kinds cannot be replaced by
          // rename on every platform. Preserve the exact entry for rollback.
          await retainDestination(destination);
          await fs.rename(src, dst);
          published = true;
          confirmedRenames = [rename];
        } else {
          const staged = path.join(await storagePath(), "source");
          await fs.cp(src, staged, { recursive: true });
          if (destination && (isDirectory || destination.isDirectory()))
            await retainDestination(destination);
          await fs.rename(staged, dst);
          // Once a complete copy is published it must survive a failed source
          // deletion: the source might have been only partially removed.
          published = true;
        }
        if (err.code === "EXDEV") {
          try {
            await fs.rm(src, { recursive: true, force: true });
            confirmedRenames = [rename];
          } catch (removeError) {
            // An intact source keeps its original document identity; only
            // paths actually removed from a partial directory deletion move.
            try {
              confirmedRenames = await removedCopies();
            } catch (receiptError) {
              throw new AggregateError(
                [removeError, receiptError],
                `Copied data remains at ${dst}, but removed source paths could not be determined`,
                { cause: receiptError },
              );
            }
            throw removeError;
          }
        }
      }
    } catch (error) {
      if (!published && backup) {
        try {
          await fs.rm(dst, { recursive: true, force: true });
          await fs.rename(backup, dst);
          backup = null;
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            `Failed to restore the destination; its original entry is retained at ${backup}`,
            { cause: restoreError },
          );
        }
      }
      throw error;
    } finally {
      try {
        if (storage && !preserveStorage && (published || !backup))
          await fs.rm(storage, { recursive: true, force: true });
      } finally {
        // Always release both transactions, even when cleanup/restoration fails.
        try {
          await destinationTransaction?.complete([]);
        } finally {
          await transaction.complete(confirmedRenames);
        }
      }
    }
  },

  /**
   * Finds a unique filename for the destination, avoiding collisions.
   * @param {string} dst - The desired destination path
   * @returns {Promise<string>} A unique path that doesn't exist
   */
  async findName(dst) {
    for (let i = 0; ; i++) {
      const pth = this.getCopyName(dst, i);
      if (!(await pathExists(pth))) {
        return pth;
      }
    }
  },

  /**
   * Generates a copy name for a file, `<name> - Copy (n)<ext>`.
   * @param {string} dst - The original destination path
   * @param {number} i - The copy index (0 = original, 1 = "- Copy", 2+ = "- Copy (n)")
   * @returns {string} The formatted path with copy suffix
   */
  getCopyName(dst, i) {
    if (i > 0) {
      const pth = path.parse(dst);
      const num = i === 1 ? "" : ` (${i})`;
      return `${pth.dir}${path.sep}${pth.name} - Copy${num}${pth.ext}`;
    } else {
      return dst;
    }
  },
};
