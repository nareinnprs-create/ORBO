/**
 * Wave 3 module 7 — client-runtime (chat).
 *
 * The packaged chat surface `<CopilotChat>`: a transcript of the bound agent's messages with
 * registered tool-call and activity renderers, and a composer that sends a user turn through the
 * runtime. It is the direct Bot screen's chat; the channel surface (`components/channels`) has its
 * own conversation view and does not use this component.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { newId } from "@/lib/new-id";
import type { AgentMessage } from "./core";
import {
  CopilotChatConfigurationProvider,
  useAgent,
  useRenderActivityMessage,
  useRenderToolCall,
} from "./react";

type CopilotChatProps = {
  agentId?: string;
  threadId?: string;
};

export function CopilotChat({ agentId, threadId }: CopilotChatProps) {
  return (
    <CopilotChatConfigurationProvider
      {...(agentId !== undefined ? { agentId } : {})}
      {...(threadId !== undefined ? { threadId } : {})}
    >
      <CopilotChatSurface />
    </CopilotChatConfigurationProvider>
  );
}

function CopilotChatSurface() {
  const { agent } = useAgent();
  const renderToolCall = useRenderToolCall();
  const { renderActivityMessage } = useRenderActivityMessage();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const scrollKey = agent.messages.length;

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the transcript grows.
  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ block: "end" });
  }, [scrollKey]);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft("");
    setSending(true);
    agent.addMessage({ id: newId(), role: "user", content: text });
    try {
      await agent.runAgent();
    } catch {
      // A failed run surfaces through the agent's own error subscribers.
    } finally {
      setSending(false);
    }
  }, [agent, draft, sending]);

  const rendered = useMemo(
    () =>
      agent.messages.map((message) => {
        if (message.role === "activity") {
          return (
            <div
              key={message.id}
              data-activity={String(message.activityType ?? "")}
            >
              {renderActivityMessage(message)}
            </div>
          );
        }
        if (message.role === "assistant") {
          const content =
            typeof message.content === "string" ? message.content : "";
          return (
            <div key={message.id} data-role="assistant">
              {content ? <p>{content}</p> : null}
              {(message.toolCalls ?? []).map((call) => {
                const result = agent.messages.find(
                  (candidate) =>
                    candidate.role === "tool" &&
                    candidate.toolCallId === call.id,
                );
                return (
                  <div key={call.id} data-tool-call={call.function.name}>
                    {renderToolCall({
                      toolCall: call,
                      ...(result
                        ? {
                            toolMessage: {
                              id: result.id,
                              role: "tool" as const,
                              toolCallId: call.id,
                              content: result.content ?? "",
                            },
                          }
                        : {}),
                    })}
                  </div>
                );
              })}
            </div>
          );
        }
        if (message.role === "user") {
          return (
            <div key={message.id} data-role="user">
              {typeof message.content === "string" ? message.content : ""}
            </div>
          );
        }
        return null;
      }),
    [agent, renderActivityMessage, renderToolCall],
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-copilotkit="">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {rendered}
        <div ref={bottomRef} />
      </div>
      <form
        className="flex items-end gap-2 border-t px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          aria-label="Message"
          className="min-h-10 flex-1 resize-none rounded-md border px-3 py-2 text-sm"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder="Message"
          rows={1}
          value={draft}
        />
        <button
          aria-label="Send message"
          className="rounded-md border px-3 py-2 text-sm"
          disabled={sending || draft.trim().length === 0}
          type="submit"
        >
          Send
        </button>
      </form>
    </div>
  );
}

export type { AgentMessage };
