import {
  mkdtemp,
  lstat as realLstat,
  readlink as realReadlink,
  realpath as realRealpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import type { WorkspaceLinks } from "../src/workspace";

/**
 * Creating symlinks and reporting them back to the workspace's link-following seam.
 *
 * On POSIX, and on Windows with Developer Mode or elevation, a real symlink is created and the
 * workspace's default (`node:fs`) reads it. On Windows without SeCreateSymbolicLinkPrivilege a
 * file symlink fails with EPERM, and the symlink confinement checks could not run at all — the
 * very checks a Windows deployment relies on. There the link is recorded in an in-memory table
 * and a `WorkspaceLinks` adapter reports it to `createWorkspace`: `lstat` says it is a link,
 * `readlink` names its target, and `realpath` follows it component by component like the POSIX
 * call does. Everything else — reading, writing, listing, stat — is still the real filesystem
 * against the real temporary directory, so an escape writes a real file outside the workspace.
 *
 * A directory junction is real and works without privilege, but only for directories, so the
 * table is used for every link when a real file link cannot be created. That keeps the two
 * halves (directory and file links) on the same code path in one test run.
 */

export type LinkMaker = {
  /** Create a symlink from `path` to `target`, really or in the table. */
  link(target: string, path: string): Promise<void>;
  /** The link seam for `createWorkspace`. Absent when real symlinks are available. */
  links?: WorkspaceLinks;
};

export async function linkMaker(): Promise<LinkMaker> {
  if (await canCreateFileSymlink()) {
    return {
      async link(target, path) {
        await symlink(target, path);
      },
    };
  }

  // The table: resolved link path -> target exactly as readlink would return it.
  const table = new Map<string, string>();
  const key = (path: string) => resolve(path);

  // Follow `path` through the table the way realpath resolves links: walk components, and when a
  // component is a link, replace it with its target (resolved against the link's directory when
  // relative) and keep walking. A cycle runs past the hop cap and throws ELOOP, as the kernel
  // would.
  const follow = (path: string): string => {
    const root = parse(resolve(path)).root;
    const pending = relative(root, resolve(path))
      .split(sep)
      .filter((part) => part !== "" && part !== ".");
    let current = root;
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift() as string;
      const next = join(current, part);
      const target = table.get(key(next));
      if (target === undefined) {
        current = next;
        continue;
      }
      hops += 1;
      if (hops > 40) {
        const error = new Error(
          `ELOOP: too many symbolic links encountered, realpath '${path}'`,
        ) as NodeJS.ErrnoException;
        error.code = "ELOOP";
        throw error;
      }
      const resolved = isAbsolute(target)
        ? target
        : resolve(dirname(next), target);
      const resolvedRoot = parse(resolved).root;
      const targetParts = relative(resolvedRoot, resolved)
        .split(sep)
        .filter((p) => p !== "" && p !== ".");
      pending.unshift(...targetParts);
      current = resolvedRoot;
    }
    return current;
  };

  const links: WorkspaceLinks = {
    async realpath(path) {
      return realRealpath(follow(path));
    },
    async lstat(path) {
      if (table.has(key(path))) {
        return {
          isSymbolicLink: () => true,
          isDirectory: () => false,
          isFile: () => false,
        };
      }
      return realLstat(path);
    },
    async readlink(path) {
      const target = table.get(key(path));
      if (target !== undefined) return target;
      return realReadlink(path);
    },
  };

  return {
    async link(target, path) {
      table.set(key(path), target);
    },
    links,
  };
}

async function canCreateFileSymlink(): Promise<boolean> {
  if (process.platform !== "win32") return true;
  const probe = await mkdtemp(join(tmpdir(), "orbo-symlink-probe-"));
  try {
    const target = join(probe, "target.txt");
    await writeFile(target, "x", "utf8");
    await symlink(target, join(probe, "link.txt"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}
