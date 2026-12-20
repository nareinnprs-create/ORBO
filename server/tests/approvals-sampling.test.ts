/**
 * G12: safety sampling on outbound sends.
 *
 * Deterministic on the action digest, only for send tools, and a sampled send that the reviewer
 * passes is allowed (with `sampled` on the permit) while one the reviewer stops asks or hands off.
 */
import { describe, expect, test } from "bun:test";
import { decideAction, sampledSend } from "../src/approvals/policy";
import type { ApprovalCandidate } from "../src/approvals/types";

const candidate: ApprovalCandidate = {
  actorId: "user-1",
  botId: "bot-1",
  toolRef: "send/email",
  effect: "write",
  scope: "example.com",
  args: { to: "a@example.com", subject: "hi", body: "hello" },
};

const base = {
  candidate,
  team: [],
  personal: [],
  customRulesEnabled: true,
  autoReview: false,
  askBeforeChanges: false,
};

describe("G12 send safety sampling", () => {
  test("only outbound send tools are sampled, and rate 0 switches it off", () => {
    expect(sampledSend(candidate, 0)).toBe(false);
    expect(sampledSend(candidate, 1)).toBe(true);
    expect(sampledSend({ ...candidate, toolRef: "send/slack" }, 1)).toBe(true);
    expect(sampledSend({ ...candidate, toolRef: "mcp/gmail/send" }, 1)).toBe(
      false,
    );
    expect(sampledSend({ ...candidate, toolRef: "computer_click" }, 1)).toBe(
      false,
    );
  });

  test("sampling is deterministic for the same action", () => {
    const first = sampledSend(candidate, 5);
    expect(sampledSend({ ...candidate }, 5)).toBe(first);
  });

  test("a sampled send the reviewer passes is allowed", async () => {
    const outcome = await decideAction({
      ...base,
      sendSampleRate: 1,
      model: async () =>
        JSON.stringify({
          verdict: "proceed",
          preApproved: false,
          safety: "none",
          reason: "Routine message within the request.",
        }),
    });
    expect(outcome.behaviour).toBe("allow");
    expect(outcome.source).toBe("auto_review");
    expect(outcome.review?.verdict).toBe("proceed");
  });

  test("a sampled send the reviewer flags asks for approval", async () => {
    const outcome = await decideAction({
      ...base,
      sendSampleRate: 1,
      model: async () =>
        JSON.stringify({
          verdict: "needs_approval",
          preApproved: false,
          safety: "none",
          reason: "Shares information with someone new.",
        }),
    });
    expect(outcome.behaviour).toBe("ask");
    expect(outcome.source).toBe("auto_review");
  });

  test("a sampled send with no reviewer model fails closed to ask", async () => {
    const outcome = await decideAction({ ...base, sendSampleRate: 1 });
    expect(outcome.behaviour).toBe("ask");
    expect(outcome.review?.failedClosed).toBe(true);
  });

  test("without sampling and without auto-review an ordinary send is allowed", async () => {
    const outcome = await decideAction({ ...base, sendSampleRate: 0 });
    expect(outcome.behaviour).toBe("allow");
    expect(outcome.source).toBe("default");
  });
});
