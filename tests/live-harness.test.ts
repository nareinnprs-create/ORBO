import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type MockProvider,
  startMockProviders,
} from "../scripts/verify/mock-providers";

/**
 * The mock-provider harness's own contract: the stubs answer the shapes the real server reads.
 * No database, no server boot - the full end-to-end run lives in `scripts/verify/live-harness.ts`
 * and needs `TEST_DATABASE_URL`.
 */
describe("mock providers", () => {
  let mock: MockProvider;

  beforeAll(() => {
    mock = startMockProviders();
  });

  afterAll(async () => {
    await mock.stop();
  });

  test("Intelligence thread store: create, lock, messages, delete", async () => {
    const create = await fetch(`${mock.url}/api/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: "t-1", userId: "u-1", agentId: "a-1" }),
    });
    expect(create.status).toBe(200);
    expect((await create.json()).thread.id).toBe("t-1");

    const lock = await fetch(`${mock.url}/api/threads/t-1/lock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "r-1", userId: "u-1", agentId: "a-1" }),
    });
    expect(lock.status).toBe(200);
    expect((await lock.json()).runId).toBe("r-1");

    const messages = await fetch(
      `${mock.url}/api/threads/t-1/messages?userId=u-1`,
    );
    expect(messages.status).toBe(200);
    expect(await messages.json()).toEqual({ messages: [] });

    const release = await fetch(`${mock.url}/api/threads/t-1/lock`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "r-1" }),
    });
    expect(release.status).toBe(200);
  });

  test("model and speech endpoints answer OpenAI-compatible shapes", async () => {
    const completion = await fetch(`${mock.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(completion.status).toBe(200);
    const body = await completion.json();
    expect(body.choices[0].message.content).toBe(mock.modelReply);

    const speech = await fetch(`${mock.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hello" }),
    });
    expect(speech.status).toBe(200);
    expect(speech.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await speech.arrayBuffer())).toEqual(
      mock.speechBytes,
    );
  });

  test("browser worker, Gmail, Twilio and Composio stubs answer their scenarios", async () => {
    const browse = await fetch(`${mock.url}/browse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.test/page" }),
    });
    expect(browse.status).toBe(200);
    expect((await browse.json()).text).toContain("https://example.test/page");

    const gmail = await fetch(
      `${mock.url}/gmail/v1/users/me/threads?maxResults=1`,
      {
        headers: { authorization: "Bearer mock" },
      },
    );
    expect(gmail.status).toBe(200);
    const thread = await fetch(
      `${mock.url}/gmail/v1/users/me/threads/thread-1?format=metadata`,
    );
    expect(thread.status).toBe(200);
    expect((await thread.json()).messages[0].payload.headers[0].value).toBe(
      mock.gmailSubject,
    );

    const call = await fetch(
      `${mock.url}/2010-04-01/Accounts/AC_MOCK/Calls.json`,
      { method: "POST" },
    );
    expect(call.status).toBe(200);
    expect((await call.json()).sid).toBe(mock.twilioCallSid);

    const apps = await fetch(`${mock.url}/api/v3.1/toolkits?limit=1000`);
    expect(apps.status).toBe(200);
    expect((await apps.json()).items[0].slug).toBe("gmail");
  });
});

describe("live harness CLI", () => {
  test("refuses to run without TEST_DATABASE_URL, naming the variable", async () => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
      TMP: process.env.TMP ?? process.env.TEMP ?? "",
      TEMP: process.env.TEMP ?? process.env.TMP ?? "",
    };
    // `--no-env-file` so the repository's gitignored `.env` (which names a developer database)
    // cannot leak into this check.
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "..", "scripts", "verify", "live-harness.ts"),
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    expect(code).toBe(2);
    expect(stderr).toContain("TEST_DATABASE_URL");
  });
});
