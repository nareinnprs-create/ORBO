import { expect, test } from "bun:test";
import {
  actionProposalToCandidate,
  proposalDigest,
} from "../src/approvals/interop";
import { createActionAdapterRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import {
  type ApprovalAction,
  ApprovalNotFoundError,
  type ApprovalRecord,
  type ApprovalStore,
  approvalAction,
} from "../src/approvals/types";

/**
 * `/api/actions/:id/decide` — the legacy ActionProposal decision adapter. It must drive the same
 * canonical gate as `/api/approvals/:id/decision`: same owner scoping, same single decision, same
 * status machine, translated body and vocabulary.
 */

function serviceWithPending() {
  const requests = new Map<string, ApprovalRecord>();
  const store: ApprovalStore = {
    enabled: async () => true,
    setEnabled: async () => undefined,
    open: async (action: ApprovalAction) => {
      const row: ApprovalRecord = {
        id: "request-1",
        ownerUserId: action.actorId,
        action,
        status: "pending",
        decision: null,
        result: null,
        createdAt: new Date(),
        decidedAt: null,
        consumedAt: null,
        completedAt: null,
      };
      requests.set(row.id, row);
      return row;
    },
    get: async (_owner, id) => requests.get(id) as ApprovalRecord,
    list: async () => [...requests.values()],
    decide: async (owner, id, decision) => {
      const row = requests.get(id);
      if (!row || row.ownerUserId !== owner) throw new ApprovalNotFoundError();
      row.decision = decision;
      row.status = decision === "deny" ? "denied" : "approved";
      return row;
    },
    consume: async () => true,
    saveResult: async () => true,
    finish: async () => undefined,
    rules: async () => [],
    revoke: async () => undefined,
  };
  const service = createApprovalService(store);
  return { service, requests };
}

const asOwner =
  (id: string) =>
  async (
    context: { set: (key: string, value: unknown) => void },
    next: () => Promise<void>,
  ) => {
    context.set("actor", { id, email: `${id}@example.test`, role: "user" });
    await next();
  };

test("legacy decide translates approve/deny onto the canonical decision and returns proposalStatus", async () => {
  const { service, requests } = serviceWithPending();
  const proposal = {
    id: "p1",
    kind: "email.send",
    data: { to: "a@example.test" },
    connectionId: "google-1",
    hash: "",
    status: "awaiting_review" as const,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  proposal.hash = proposalDigest(proposal);
  const candidate = actionProposalToCandidate("owner", proposal, {
    continuation: {
      runId: "run-1",
      threadId: "thread-1",
      toolCallId: "call-1",
      toolName: "email_send",
      args: proposal.data,
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
  });
  const action = await service.store.open(approvalAction(candidate));
  const routes = createActionAdapterRoutes(service, asOwner("owner"));
  const response = await routes.request(`/${action.id}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "approve", remember: true }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    id: "request-1",
    status: "approved",
    proposalStatus: "executing",
  });
  expect(requests.get("request-1")?.decision).toBe("allow_always");
});

test("legacy decide is owner-scoped, refuses a malformed body and refuses a second decision", async () => {
  const { service, requests } = serviceWithPending();
  const routesFor = (owner: string) =>
    createActionAdapterRoutes(service, asOwner(owner));
  const action = await service.store.open({
    actorId: "owner",
    botId: "bot",
    toolRef: "action/email.send",
    effect: "write",
    scope: "google-1",
    args: {},
    target: { connectionId: "google-1" },
    runId: "run-1",
    threadId: "thread-1",
    toolCallId: "call-1",
    actionDigest: "digest-1",
    continuation: {
      runId: "run-1",
      threadId: "thread-1",
      toolCallId: "call-1",
      toolName: "email_send",
      args: {},
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
  });
  const bad = await routesFor("owner").request(`/${action.id}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "maybe" }),
  });
  expect(bad.status).toBe(400);
  expect(requests.get("request-1")?.status).toBe("pending");
  const stranger = await routesFor("stranger").request(`/${action.id}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "deny" }),
  });
  expect(stranger.status).toBe(404);
  const denied = await routesFor("owner").request(`/${action.id}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "deny" }),
  });
  expect(await denied.json()).toMatchObject({
    status: "denied",
    proposalStatus: "denied",
  });
});
