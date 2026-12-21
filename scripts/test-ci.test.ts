import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The bash that can run a POSIX pipeline on this host.
 *
 * POSIX platforms have one on PATH. On Windows, PATH's `bash` is the inbox WSL stub, which starts a
 * distribution rather than a script; Git for Windows ships the real one, so its usual install
 * locations are asked first. There is no silent skip when neither exists: the test below fails
 * loudly, because a log pipe that is not exercised is a log pipe nobody has checked.
 */
function hostBash(): string {
  if (process.platform !== "win32") return "bash";
  const roots = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
  ].filter((root): root is string => Boolean(root));
  for (const root of roots) {
    for (const candidate of [
      join(root, "Git", "bin", "bash.exe"),
      join(root, "Git", "usr", "bin", "bash.exe"),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  const onPath = Bun.which("bash");
  const inbox = process.env.SystemRoot
    ? join(process.env.SystemRoot, "system32", "bash.exe").toLowerCase()
    : "";
  if (onPath && onPath.toLowerCase() !== inbox) return onPath;
  throw new Error(
    "This test needs bash (Git for Windows on Windows) to run the `bun ... 2>&1 | cat` log pipe.",
  );
}

const createdDirectories: string[] = [];
const expectedTail =
  "SYNTHETIC_EXPECTED_TAIL: preserve the child failure details";

async function createProjectWithFailingTest() {
  const directory = await mkdtemp(join(tmpdir(), "orbo-test-ci-"));
  createdDirectories.push(directory);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ scripts: { test: "bun synthetic-child.ts" } }),
  );
  await writeFile(
    join(directory, "synthetic-child.ts"),
    String.raw`
export {};

const stderr = [
  "start of child stderr",
  ...Array.from(
    { length: 5000 },
    (_, index) => "filler-" + String(index).padStart(5, "0") + ": " + "x".repeat(200),
  ),
  "SYNTHETIC_EXPECTED_TAIL: preserve the child failure details",
].join("\n") + "\n";

if (!process.stderr.write(stderr)) {
  await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
}
process.exitCode = 7;
`,
  );
  return directory;
}

async function runBun(directory: string, script: string) {
  const proc = Bun.spawn(["bun", script], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stderr, stdout };
}

async function runBunThroughLogPipe(directory: string, script: string) {
  const proc = Bun.spawn(
    [hostBash(), "-o", "pipefail", "-c", 'bun "$1" 2>&1 | cat', "bash", script],
    {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stderr, stdout };
}

afterEach(async () => {
  await Promise.all(
    createdDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

test("preserves the child stderr tail before returning the child status", async () => {
  const directory = await createProjectWithFailingTest();

  const child = await runBun(directory, "synthetic-child.ts");
  expect(child.exitCode).toBe(7);
  expect(child.stdout).toBe("");
  expect(child.stderr).toContain(expectedTail);
}, 30_000);

// The log-pipe wrapper is `bash -o pipefail | cat`, a POSIX shell pipeline. On Windows it runs under
// Git for Windows' bash; `hostBash()` throws with a sentence naming the missing shell if there is
// none, so a host without bash fails the test instead of quietly skipping it.
test("the log pipe preserves the child stderr tail before returning the child status", async () => {
  const directory = await createProjectWithFailingTest();
  const fixedWrapper = await runBunThroughLogPipe(
    directory,
    join(import.meta.dir, "test-ci.ts"),
  );
  expect(fixedWrapper.exitCode).toBe(7);
  expect(fixedWrapper.stderr).toBe("");
  expect(fixedWrapper.stdout).toContain(expectedTail);
  expect(fixedWrapper.stdout).toContain(
    'error: script "test" exited with code 7',
  );
}, 30_000);
