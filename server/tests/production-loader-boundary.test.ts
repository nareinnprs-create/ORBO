import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = fileURLToPath(new URL("..", import.meta.url));

function envFileArgument(envPath: string): string {
  const relativePath = relative(serverRoot, envPath).split(sep).join("/");
  return `--env-file=${relativePath}`;
}

async function runProductionEntry() {
  const proofDir = await mkdtemp(`${tmpdir()}${sep}orbo-loader-boundary-`);
  const envPath = `${proofDir}${sep}synthetic.env`;
  await writeFile(
    envPath,
    [
      "DATABASE_URL=postgres://orbo:orbo@127.0.0.1:1/orbo",
      "KEY_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      "ORBO_SINGLE_USER=true",
      "ORBO_MANAGED_AGENT_AG_UI_URL=http://127.0.0.1:4200/ag-ui",
      "ORBO_MANAGED_AGENT_TOKEN=synthetic-managed-token-0123456789",
      "ORBO_COMPUTER_SUPERVISOR_URL=http://127.0.0.1:4300",
      "SUPERVISOR_TOKEN=synthetic-supervisor-token",
      "ORBO_COMPUTER_TOKEN=synthetic-computer-token-0123456789",
      "WORKER_SHARED_SECRET=synthetic-worker-secret-0123456789",
      "ORBO_AGENT_TOOL_TOKEN=synthetic-tool-token-0123456789",
      "ORBO_INTELLIGENCE_API_URL=http://127.0.0.1:59991",
      "ORBO_INTELLIGENCE_GATEWAY_WS_URL=ws://127.0.0.1:59992",
      "ORBO_INTELLIGENCE_API_KEY=synthetic-intelligence-key",
      "TENANT_PACKAGE_DIR=../examples/orbo",
      "PORT=39999",
      "",
    ].join("\n"),
  );

  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      envFileArgument(envPath),
      "src/production-entry.ts",
    ],
    cwd: serverRoot,
    env: {
      PATH: process.env.PATH ?? "",
      ...(process.platform === "win32"
        ? {
            SystemRoot: process.env.SystemRoot ?? "",
            WINDIR: process.env.WINDIR ?? "",
            TEMP: process.env.TEMP ?? "",
            TMP: process.env.TMP ?? "",
          }
        : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  // The child imports the production server entry, which is several seconds of module evaluation
  // before it reaches the database; 5s was below that on a cold Windows machine.
  const timeout = setTimeout(() => proc.kill(), 60_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timeout);
    await rm(proofDir, { recursive: true, force: true });
  }
}

describe("production server loader boundary", () => {
  test("the production-used server entry reaches the configured database boundary after preloading EventSource", async () => {
    const result = await runProductionEntry();
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.exitCode).not.toBe(0);
    expect(output).not.toContain("require() async module");
    expect(output).not.toContain("ORBO_SERVER_LOADER_SMOKE");
    expect(output).toContain("Failed query: insert into");
    expect(output).toMatch(
      /Connection closed|Failed to connect|ERR_POSTGRES_CONNECTION_REFUSED/,
    );
  }, 60_000);
});
