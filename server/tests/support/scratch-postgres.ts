import { createServer, Socket } from "node:net";
import { join } from "node:path";

/**
 * A migrated, throwaway PostgreSQL for suites that cannot use the shared `TEST_DATABASE_URL`.
 *
 * The default test path never depends on a database being up: if `TEST_DATABASE_URL` names a
 * reachable server, that is used; otherwise this starts `pgvector/pgvector:pg17` in Docker on a
 * free loopback port, migrates it, and stops it when the suite ends. If neither is available the
 * suite fails with the instruction instead of reporting a skipped test.
 */
export type ScratchPostgres = {
  url: string;
  stop(): Promise<void>;
};

const SERVER_DIR = join(import.meta.dir, "..", "..");
const IMAGE = "pgvector/pgvector:pg17";

function canConnect(url: URL, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(Number(url.port || 5432), url.hostname || "localhost");
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function run(
  command: string[],
  options: { env?: Record<string, string>; cwd?: string } = {},
) {
  const result = Bun.spawnSync(command, {
    cwd: options.cwd ?? SERVER_DIR,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: result.exitCode === 0,
    output: `${result.stdout.toString()}\n${result.stderr.toString()}`.trim(),
  };
}

async function dockerReady(container: string): Promise<boolean> {
  for (let attempt = 0; attempt < 120; attempt++) {
    const probe = run([
      "docker",
      "exec",
      container,
      "pg_isready",
      "-U",
      "orbo",
      "-d",
      "orbo_test",
    ]);
    if (probe.ok) return true;
    await Bun.sleep(500);
  }
  return false;
}

export async function startScratchPostgres(): Promise<ScratchPostgres> {
  const configured = process.env.TEST_DATABASE_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (await canConnect(url, 2_000)) {
        return { url: configured, stop: async () => {} };
      }
    } catch {
      // Fall through to the scratch container rather than reporting a skipped test.
    }
  }

  const docker = run(["docker", "info", "--format", "{{.ServerVersion}}"]);
  if (!docker.ok) {
    throw new Error(
      "No reachable TEST_DATABASE_URL and Docker is not available to start a scratch pgvector/pgvector:pg17. " +
        "Point TEST_DATABASE_URL at a migrated database (for example postgres://orbo:orbo@127.0.0.1:5432/orbo_test) and rerun.",
    );
  }

  const name = `orbo-scratch-pg-${process.pid}-${Date.now().toString(36)}`;
  const port = await freePort();
  const started = run([
    "docker",
    "run",
    "--rm",
    "-d",
    "--name",
    name,
    "-e",
    "POSTGRES_DB=orbo_test",
    "-e",
    "POSTGRES_USER=orbo",
    "-e",
    "POSTGRES_PASSWORD=orbo",
    "-p",
    `127.0.0.1:${port}:5432`,
    IMAGE,
  ]);
  if (!started.ok) {
    throw new Error(
      `Could not start a scratch Postgres container: ${started.output}`,
    );
  }
  const stop = async () => {
    run(["docker", "rm", "-f", name]);
  };
  try {
    if (!(await dockerReady(name))) {
      throw new Error("Scratch Postgres did not become ready in time.");
    }
    const url = `postgres://orbo:orbo@127.0.0.1:${port}/orbo_test`;
    const migrated = run(
      ["bunx", "drizzle-kit", "migrate", "--config=drizzle.config.ts"],
      {
        env: { DATABASE_URL: url },
      },
    );
    if (!migrated.ok) {
      throw new Error(`Scratch Postgres migration failed: ${migrated.output}`);
    }
    return { url, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
