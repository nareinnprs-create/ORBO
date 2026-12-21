import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadHeaders } from "../../shared/file-download";
import { DEFAULT_WORKSPACE_LIMITS } from "../src/workspace";
import { requireChromium } from "./browser-required";

const TOKEN = "file-download-http-test-token";
const BOT = "file-download-http";

let root = "";
let base = "";
let child: ReturnType<typeof Bun.spawn> | undefined;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        reject(new Error("The port probe did not return a TCP address."));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });
}

function api(path: string, authenticated = true) {
  return fetch(`${base}${path}`, {
    headers: authenticated
      ? {
          "x-orbo-bot-id": BOT,
          "x-orbo-computer-token": TOKEN,
        }
      : {},
  });
}

beforeAll(async () => {
  await requireChromium();
  root = await mkdtemp(join(tmpdir(), "file-download-http-"));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "folder"), { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = Bun.spawn([process.execPath, "src/index.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      ORBO_COMPUTER_TOKEN: TOKEN,
      ORBO_COMPUTER_BROWSER_BACKEND: "managed",
      ORBO_COMPUTER_BROWSER_MODE: "headless",
      PORT: String(port),
      PROFILES_DIR: join(root, "profiles"),
      WORKSPACE_DIR: workspace,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  const end = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null)
      throw new Error(`Computer fixture exited with ${child.exitCode}.`);
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {}
    if (Date.now() > end)
      throw new Error("Timed out waiting for the computer fixture.");
    await Bun.sleep(10);
  }
});

afterAll(async () => {
  child?.kill();
  if (child) await child.exited;
  await rm(root, { recursive: true, force: true });
});

describe("the computer file download endpoint", () => {
  test("streams binary bytes and safe attachment headers", async () => {
    const payload = Buffer.alloc(70_000);
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] = index % 251;
    }
    await mkdir(join(root, "workspace", "reports"), { recursive: true });
    await writeFile(join(root, "workspace", "reports", "data.bin"), payload);

    const response = await api(
      `/files/download?path=${encodeURIComponent("reports/data.bin")}`,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-length")).toBe(String(payload.length));
    expect(response.headers.get("content-disposition")).toContain(
      'filename="data.bin"',
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(payload)).toBeTrue();
  });

  test("refuses unauthenticated downloads", async () => {
    const response = await api("/files/download?path=anything.bin", false);
    expect(response.status).toBe(401);
  });

  test.each([
    ["a missing file", "missing.bin", 404],
    ["a directory", "folder", 400],
    ["parent traversal", "../outside.txt", 403],
    ["an absolute path", "/etc/passwd", 403],
  ])("refuses %s with %i", async (_name, path, expected) => {
    const response = await api(
      `/files/download?path=${encodeURIComponent(path)}`,
    );
    expect(response.status).toBe(expected);
  });

  test("refuses a link that escapes the workspace with 403", async () => {
    // A directory junction works on NTFS without the symlink privilege, and POSIX gets a real
    // symlink: either way the link is real and sits inside the workspace, and the file behind it is
    // outside. Downloading through it must be refused.
    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "private.txt"), "private");
    await symlink(
      outside,
      join(root, "workspace", "leak"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const response = await api("/files/download?path=leak/private.txt");
    expect(response.status).toBe(403);
  });

  test("refuses a file above the cap with 413", async () => {
    const oversized = join(root, "workspace", "oversized.bin");
    await writeFile(oversized, "");
    await truncate(oversized, DEFAULT_WORKSPACE_LIMITS.downloadBytes + 1);

    const response = await api("/files/download?path=oversized.bin");
    expect(response.status).toBe(413);
  });

  test("neutralises CRLF in the filename header", () => {
    // NTFS refuses `\r` and `\n` in a file name, so no such file can be created on Windows and the
    // end-to-end request cannot be made there. The header encoding is the thing under test and is a
    // pure function shared with the server, so assert it directly on every platform.
    const headers = downloadHeaders("evil\r\nX-Injected: yes.txt", 4);
    const disposition = headers["Content-Disposition"]!;
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain('filename="evil__X-Injected: yes.txt"');
    expect(
      Object.keys(headers).map((name) => name.toLowerCase()),
    ).not.toContain("x-injected");
    if (process.platform !== "win32") {
      // On POSIX the file exists under the literal name, so the response path is exercised too.
      const name = "evil\r\nX-Injected: yes.txt";
      return writeFile(join(root, "workspace", name), "safe")
        .then(() => api(`/files/download?path=${encodeURIComponent(name)}`))
        .then((response) => {
          expect(response.status).toBe(200);
          expect(response.headers.get("content-disposition")).not.toMatch(
            /[\r\n]/,
          );
          expect(response.headers.get("x-injected")).toBeNull();
        });
    }
    return Promise.resolve();
  });
});
