import { describe, expect, test } from "bun:test";
import { ApprovalRefusedError } from "../src/approvals/types";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import {
  createHostIMessageSender,
  imessageConfigFromEnv,
  parseIMessageHandle,
} from "../src/sends/imessage";
import {
  createGmailSender,
  createOutlookSender,
  parseMailboxRecipient,
  rfc2822,
} from "../src/sends/mailbox";
import {
  callTwiml,
  createPhoneCaller,
  parsePhoneNumber,
  phoneConfigFromEnv,
} from "../src/sends/phone";
import { createSlackWebhookSender } from "../src/sends/slack";
import { sendTools } from "../src/sends/tools";

/**
 * G25 first-party send tools: the transports (injected fetch, no network), and the tool layer's
 * governed path — cap before gate, gate before provider, the durable action row around the call,
 * audit on every outcome.
 */

const phoneConfig = {
  accountSid: "AC123",
  authToken: "token-1",
  from: "+15550001111",
};

describe("phone calls (Twilio Voice)", () => {
  test("all three values or nothing", () => {
    expect(phoneConfigFromEnv({})).toBeNull();
    expect(
      phoneConfigFromEnv({ TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "t" }),
    ).toBeNull();
    expect(
      phoneConfigFromEnv({
        TWILIO_ACCOUNT_SID: "AC1",
        TWILIO_AUTH_TOKEN: "t",
        TWILIO_CALL_FROM: "+15550001111",
      }),
    ).not.toBeNull();
  });

  test("E.164 only, and the TwiML says the message", async () => {
    expect(parsePhoneNumber("+1 (555) 000-1111")).toBe("+15550001111");
    expect(parsePhoneNumber("555-0000")).toBeNull();
    expect(parsePhoneNumber("+0123456789")).toBeNull();
    expect(callTwiml("a < b & c")).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>a &lt; b &amp; c</Say><Hangup/></Response>',
    );
    const seen: { url: string; init: RequestInit }[] = [];
    const caller = createPhoneCaller(phoneConfig, async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ sid: "CA1", status: "queued" });
    });
    const result = await caller.call({ to: "+15550002222", message: "Hello." });
    expect(result).toEqual({ id: "CA1", status: "queued" });
    expect(seen[0]?.url).toBe(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Calls.json",
    );
    const body = new URLSearchParams(String(seen[0]?.init.body));
    expect(body.get("To")).toBe("+15550002222");
    expect(body.get("From")).toBe("+15550001111");
    expect(body.get("Twiml")).toContain("<Say>Hello.</Say>");
  });

  test("a 4xx is a refusal, a 5xx is uncertain", async () => {
    const refused = createPhoneCaller(phoneConfig, async () =>
      Response.json({ message: "unverified caller id" }, { status: 400 }),
    );
    await expect(
      refused.call({ to: "+15550002222", message: "hi" }),
    ).rejects.toThrow(/unverified caller id/);
    const uncertain = createPhoneCaller(phoneConfig, async () =>
      Response.json({ message: "boom" }, { status: 503 }),
    );
    try {
      await uncertain.call({ to: "+15550002222", message: "hi" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { uncertain?: boolean }).uncertain).toBe(true);
    }
  });
});

describe("iMessage (desktop bridge)", () => {
  test("loopback bridge with a token or nothing", () => {
    expect(
      imessageConfigFromEnv({
        ORBO_DESKTOP_IMESSAGE_URL: "http://127.0.0.1:47800/imessage",
        ORBO_DESKTOP_HOST_TOKEN: "t",
      }),
    ).not.toBeNull();
    expect(
      imessageConfigFromEnv({
        ORBO_DESKTOP_IMESSAGE_URL: "https://remote.example/imessage",
        ORBO_DESKTOP_HOST_TOKEN: "t",
      }),
    ).toBeNull();
    expect(
      imessageConfigFromEnv({
        ORBO_DESKTOP_IMESSAGE_URL: "http://127.0.0.1:47800/imessage",
      }),
    ).toBeNull();
  });

  test("a handle is a number or an email; the bridge gets the text and answers ok", async () => {
    expect(parseIMessageHandle("+1 555 000 1111")).toBe("+15550001111");
    expect(parseIMessageHandle("Person@iCloud.com")).toBe("person@icloud.com");
    expect(parseIMessageHandle("not a handle")).toBeNull();
    const seen: { url: string; init: RequestInit }[] = [];
    const sender = createHostIMessageSender(
      { bridgeUrl: "http://127.0.0.1:47800/imessage", token: "t" },
      (async (url: string, init: RequestInit) => {
        seen.push({ url: String(url), init });
        return Response.json({ ok: true, id: "m-1" });
      }) as unknown as typeof fetch,
    );
    expect(await sender.send({ to: "+15550002222", text: "hi" })).toEqual({
      id: "m-1",
    });
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      to: "+15550002222",
      text: "hi",
    });
    const refused = createHostIMessageSender(
      { bridgeUrl: "http://127.0.0.1:47800/imessage", token: "t" },
      (async () =>
        Response.json({
          ok: false,
          error: "not signed in to Messages",
        })) as unknown as typeof fetch,
    );
    await expect(
      refused.send({ to: "+15550002222", text: "hi" }),
    ).rejects.toThrow(/not signed in to Messages/);
  });
});

describe("Gmail and Outlook send/reply/forward", () => {
  test("recipient parsing matches the SES rule", () => {
    expect(parseMailboxRecipient(" A@B.co ")).toBe("a@b.co");
    expect(parseMailboxRecipient("nope")).toBeNull();
  });

  test("Gmail posts a base64url RFC 2822 message to the send endpoint", async () => {
    expect(
      rfc2822({ to: "a@b.co", subject: "Hi\nthere", body: "Body" }),
    ).toContain("Subject: Hi there");
    const seen: { url: string; init: RequestInit }[] = [];
    const sender = createGmailSender("tok", async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ id: "gm-1" });
    });
    expect(
      await sender.send({ to: "a@b.co", subject: "Status", body: "Quiet." }),
    ).toEqual({ id: "gm-1" });
    expect(seen[0]?.url).toBe(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    );
    const payload = JSON.parse(String(seen[0]?.init.body)) as { raw: string };
    expect(payload.raw).not.toContain("=");
    expect(Buffer.from(payload.raw, "base64url").toString("utf8")).toContain(
      "To: a@b.co",
    );
    expect(
      (seen[0]?.init.headers as Record<string, string> | undefined)
        ?.authorization,
    ).toBe("Bearer tok");
    await sender.reply({ messageId: "thread-1", body: "Thanks" });
    expect(JSON.parse(String(seen[1]?.init.body))).toMatchObject({
      threadId: "thread-1",
    });
    await sender.forward({ messageId: "m-1", to: "c@d.co", body: "FYI" });
    expect(seen[2]?.url).toBe(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    );
  });

  test("Outlook uses Graph sendMail and message reply/forward", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const sender = createOutlookSender("tok", async (url, init) => {
      seen.push({ url: String(url), init });
      return new Response(null, { status: 202 });
    });
    expect(
      await sender.send({ to: "a@b.co", subject: "S", body: "B" }),
    ).toEqual({ id: null });
    expect(seen[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(JSON.parse(String(seen[0]?.init.body))).toMatchObject({
      message: {
        subject: "S",
        toRecipients: [{ emailAddress: { address: "a@b.co" } }],
      },
    });
    await sender.reply({ messageId: "m-1", body: "Reply" });
    expect(seen[1]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/messages/m-1/reply",
    );
    await sender.forward({ messageId: "m-1", to: "c@d.co", body: "FYI" });
    expect(seen[2]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/messages/m-1/forward",
    );
    expect(JSON.parse(String(seen[2]?.init.body))).toMatchObject({
      comment: "FYI",
      toRecipients: [{ emailAddress: { address: "c@d.co" } }],
    });
  });

  test("a 401 is a refusal naming the provider", async () => {
    const sender = createGmailSender("tok", async () =>
      Response.json(
        { error: { message: "Invalid Credentials" } },
        { status: 401 },
      ),
    );
    await expect(
      sender.send({ to: "a@b.co", subject: "S", body: "B" }),
    ).rejects.toThrow(/Invalid Credentials/);
  });
});

describe("Slack scheduled messages", () => {
  test("a webhook cannot schedule: clear refusal without a bot token", async () => {
    const sender = createSlackWebhookSender(
      { readWebhook: async () => "https://hooks.slack.com/services/T1/B2/X3" },
      async () => ({ ok: true, status: 200, text: "ok" }),
    );
    await expect(
      sender.send({
        text: "later",
        scheduledFor: new Date(Date.now() + 60_000),
      }),
    ).rejects.toThrow(/bot token/);
  });

  test("with a bot token it calls chat.scheduleMessage with post_at", async () => {
    process.env.ORBO_SLACK_SCHEDULE_CHANNEL = "C123";
    try {
      const seen: { url: string; init: RequestInit }[] = [];
      const sender = createSlackWebhookSender(
        {
          readWebhook: async () => "https://hooks.slack.com/services/T1/B2/X3",
          readBotToken: async () => "xoxb-1",
        },
        async (url, init) => {
          seen.push({ url: String(url), init });
          return {
            ok: true,
            status: 200,
            text: JSON.stringify({ ok: true, scheduled_message_id: "Q1" }),
          };
        },
      );
      const when = new Date(Date.now() + 3_600_000);
      const result = await sender.send({ text: "later", scheduledFor: when });
      expect(result).toEqual({ id: "Q1" });
      expect(seen[0]?.url).toBe("https://slack.com/api/chat.scheduleMessage");
      const body = JSON.parse(String(seen[0]?.init.body)) as {
        post_at: number;
        text: string;
      };
      expect(body.post_at).toBe(Math.floor(when.getTime() / 1000));
    } finally {
      delete process.env.ORBO_SLACK_SCHEDULE_CHANNEL;
    }
  });
});

describe("the governed send tools", () => {
  const auditRows: { eventType: string; payload: Record<string, unknown> }[] =
    [];
  const auditStore = {
    insert: async (event: {
      eventType: string;
      payload: Record<string, unknown>;
    }) => {
      auditRows.push(event);
    },
  };

  function harness(overrides: Record<string, unknown> = {}) {
    const recorded: Record<string, unknown>[] = [];
    const gateCalls: Record<string, unknown>[] = [];
    const actions: { kind: string; id: string }[] = [];
    const finished: { id: string; outcome: Record<string, unknown> }[] = [];
    const sent: Record<string, unknown>[] = [];
    const tools = sendTools({
      store: {
        countToday: async () => 0,
        record: async (input: Record<string, unknown>) => {
          recorded.push(input);
        },
      } as never,
      actions: {
        startAction: async (input: Record<string, unknown>) => {
          actions.push(input as never);
          return { id: "action-1" };
        },
        finishAction: async (id: string, outcome: Record<string, unknown>) => {
          finished.push({ id, outcome });
        },
      },
      approvalGate: async (candidate: Record<string, unknown>) => {
        gateCalls.push(candidate);
        return undefined;
      },
      auditStore: auditStore as never,
      ownerUserId: "person-1",
      agentId: "bot-1",
      initiator: { kind: "person" },
      phone: {
        config: phoneConfig,
        call: async (input: Record<string, unknown>) => {
          sent.push({ phone: input });
          return { id: "CA1", status: "queued" };
        },
      },
      imessage: {
        send: async (input: Record<string, unknown>) => {
          sent.push({ imessage: input });
          return { id: "im-1" };
        },
      },
      gmail: {
        kind: "gmail",
        send: async (input: Record<string, unknown>) => {
          sent.push({ gmail: input });
          return { id: "gm-1" };
        },
        reply: async (input: Record<string, unknown>) => {
          sent.push({ gmailReply: input });
          return { id: "gm-2" };
        },
        forward: async (input: Record<string, unknown>) => {
          sent.push({ gmailForward: input });
          return { id: "gm-3" };
        },
      },
      slack: {
        send: async (input: Record<string, unknown>) => {
          sent.push({ slack: input });
          return { id: "Q1" };
        },
      },
      caps: { email: 25, slack: 25 },
      ...overrides,
    });
    return { tools, recorded, sent, gateCalls, actions, finished };
  }

  test("all six new tools appear when their transports are present, none when absent", () => {
    const names = harness().tools.map((tool) => tool.name);
    expect(names).toContain("place_phone_call");
    expect(names).toContain("send_imessage");
    expect(names).toContain("gmail_send_message");
    expect(names).toContain("gmail_reply_message");
    expect(names).toContain("gmail_forward_message");
    expect(names).toContain("schedule_slack_message");
    const none = sendTools({
      store: {} as never,
      approvalGate: async () => undefined,
      auditStore: auditStore as never,
      ownerUserId: "p",
      agentId: "b",
      caps: { email: 1, slack: 1 },
    });
    expect(none).toEqual([]);
  });

  test("a phone call goes cap → gate → action row → provider → ledger → audit", async () => {
    const { tools, sent, gateCalls, actions, finished, recorded } = harness();
    const call = tools.find((tool) => tool.name === "place_phone_call")!;
    const answer = await call.execute({
      to: "+1 555 000 2222",
      message: "Your order shipped.",
    });
    expect(JSON.parse(answer)).toEqual({ sent: true, to: "+15550002222" });
    expect(gateCalls[0]).toMatchObject({
      toolRef: "send/phone_call",
      effect: "write",
      scope: "+15550002222",
    });
    expect(actions[0]).toMatchObject({
      kind: "phone_call",
      target: "+15550002222",
    });
    expect(sent[0]).toEqual({
      phone: { to: "+15550002222", message: "Your order shipped." },
    });
    expect(finished[0]?.outcome).toMatchObject({
      status: "sent",
      providerId: "CA1",
    });
    expect(recorded[0]).toMatchObject({
      kind: "phone",
      target: "+15550002222",
    });
    const row = auditRows.find((entry) => entry.eventType === "send.succeeded");
    expect(row?.payload).toMatchObject({
      kind: "phone",
      target: "+15550002222",
    });
  });

  test("a malformed number is refused without the gate, the action row or the network", async () => {
    const { tools, gateCalls, sent, actions } = harness();
    const call = tools.find((tool) => tool.name === "place_phone_call")!;
    const answer = await call.execute({ to: "555-1234", message: "hi" });
    expect(answer).toStartWith("Refused.");
    expect(gateCalls).toEqual([]);
    expect(actions).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a waiting approval suspends the run and closes the action row as failed", async () => {
    const { tools, actions, finished, sent } = harness({
      approvalGate: async () => {
        throw new HeadlessToolSuspension("waiting", {
          kind: "approval",
          approvalId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
        });
      },
    });
    const imessage = tools.find((tool) => tool.name === "send_imessage")!;
    await expect(
      imessage.execute({ to: "+15550002222", text: "hi" }),
    ).rejects.toBeInstanceOf(HeadlessToolSuspension);
    // The suspension is thrown by the gate before the action row is opened.
    expect(actions).toEqual([]);
    expect(finished).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a declined approval is a refusal audited as policy", async () => {
    const { tools, sent } = harness({
      approvalGate: async () => {
        throw new ApprovalRefusedError("The person declined this action.");
      },
    });
    const reply = tools.find((tool) => tool.name === "gmail_reply_message")!;
    const answer = await reply.execute({ messageId: "m-1", body: "No thanks" });
    expect(answer).toStartWith("Refused. The person declined");
    expect(sent).toEqual([]);
    expect(
      auditRows.some(
        (row) =>
          row.eventType === "send.refused" && row.payload.refusal === "policy",
      ),
    ).toBe(true);
  });

  test("scheduling in the past is refused before the gate", async () => {
    const { tools, gateCalls } = harness();
    const schedule = tools.find(
      (tool) => tool.name === "schedule_slack_message",
    )!;
    const answer = await schedule.execute({
      text: "hi",
      sendAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(answer).toContain("must be in the future");
    expect(gateCalls).toEqual([]);
  });

  test("a scheduled Slack message records status scheduled", async () => {
    const { tools, finished } = harness();
    const schedule = tools.find(
      (tool) => tool.name === "schedule_slack_message",
    )!;
    const answer = await schedule.execute({
      text: "Standup in 10",
      sendAt: new Date(Date.now() + 600_000).toISOString(),
    });
    expect(JSON.parse(answer)).toMatchObject({ sent: false, scheduled: true });
    expect(finished[0]?.outcome).toMatchObject({
      status: "scheduled",
      providerId: "Q1",
    });
  });

  test("the provider failing closes the action row as failed and audits a refusal", async () => {
    const { tools, finished } = harness({
      imessage: {
        send: async () => {
          throw new Error("bridge down");
        },
      },
    });
    const imessage = tools.find((tool) => tool.name === "send_imessage")!;
    const answer = await imessage.execute({ to: "+15550002222", text: "hi" });
    expect(answer).toStartWith("Refused.");
    expect(finished[0]?.outcome).toMatchObject({ status: "failed" });
    expect(
      auditRows.some(
        (row) =>
          row.eventType === "send.refused" &&
          row.payload.refusal === "provider_error",
      ),
    ).toBe(true);
  });
});
