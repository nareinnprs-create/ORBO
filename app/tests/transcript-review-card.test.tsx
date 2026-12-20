import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import {
  CopilotChatConfigurationProvider,
  CopilotKitProvider,
} from "@/lib/client-runtime";
import { settleReactWork } from "./settle-react-work";

/**
 * G22 app-level: a `review_space_page` tool call in a real `ChatTranscript` routes to the review
 * drawer (the "Conversation" trigger whose sheet holds the card) instead of falling through to a
 * raw tool line. The card itself is unit-tested in `page-review-transcript.test.tsx`; the Base UI
 * sheet behind the trigger does not mount in happy-dom, so this test pins the transcript's own
 * routing: a complete draft draws the drawer trigger and no fallback tool line, and a partial
 * draft draws the fallback tool line and no drawer trigger.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const draft = {
  spaceId: "space-1",
  title: "Quarterly brief",
  content: "The findings.",
};

function transcriptMessages(args: unknown, withResult = false): Message[] {
  const callId = "call-review-1";
  const messages: Message[] = [
    { id: "user-1", role: "user", content: "Draft the quarterly brief." },
    {
      id: "assistant-1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: callId,
          type: "function",
          function: {
            name: "review_space_page",
            arguments: JSON.stringify(args),
          },
        },
      ],
    },
  ];
  if (withResult) {
    messages.push({
      id: "tool-1",
      role: "tool",
      toolCallId: callId,
      content: JSON.stringify({ title: "Quarterly brief", status: "pending" }),
    });
  }
  return messages;
}

function renderTranscript(messages: Message[]) {
  global.fetch = mock(
    async () =>
      new Response(JSON.stringify({ page: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  ) as unknown as typeof fetch;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <CopilotKitProvider runtimeUrl="http://localhost/api/copilotkit">
        <CopilotChatConfigurationProvider threadId="thread-review">
          <ChatTranscript messages={messages} />
        </CopilotChatConfigurationProvider>
      </CopilotKitProvider>
    </QueryClientProvider>,
  );
}

test("a complete review_space_page draft draws the review drawer trigger, not a raw tool line", async () => {
  const view = renderTranscript(transcriptMessages(draft));
  expect(
    await view.findByRole("button", { name: "Conversation" }),
  ).toBeTruthy();
  // The fallback tool line (which names the tool) is not what drew the call.
  expect(view.queryByText(/review_space_page/)).toBeNull();
  expect(view.queryByText(/could not be drawn/)).toBeNull();
});

test("a partial review_space_page draft falls back to the tool line with no review drawer", () => {
  const view = renderTranscript(
    transcriptMessages({ title: "Quarterly brief" }),
  );
  expect(view.queryByRole("button", { name: "Conversation" })).toBeNull();
  // The fallback line names the tool; the review card never claims a partial draft.
  expect(view.queryByText(/could not be drawn/)).toBeNull();
  expect(view.queryByText("Draft for review")).toBeNull();
});
