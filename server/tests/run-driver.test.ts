import { describe, expect, test } from "bun:test";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { Subject } from "rxjs";
import {
  IntelligenceAgentRunner,
  ThreadAlreadyRunningError,
} from "../src/copilot-layer/run-driver";

/**
 * Wave 3 module 5 — headless-run-driver.
 *
 * The in-repo replacement for the retired runtime's gateway runner. These tests drive it in its
 * in-memory mode (no gateway socket) and over a fake Phoenix socket for the gateway path, so the
 * two contracts the wiring relies on are pinned: the agent's events reach the subscriber, and a
 * run is refused on a thread that is already running.
 */

const input: RunAgentInput = {
  threadId: "thread_1",
  runId: "run_1",
  messages: [],
  tools: [],
  context: [],
  forwardedProps: {},
  state: {},
};

function events(...types: string[]): BaseEvent[] {
  return types.map((type) => ({ type }) as BaseEvent);
}

describe("IntelligenceAgentRunner (in-memory)", () => {
  test("streams the agent's events to the subscriber and completes", async () => {
    const subject = new Subject<BaseEvent>();
    const runner = new IntelligenceAgentRunner({ inMemory: true });
    const seen: string[] = [];
    const done = new Promise<void>((resolve, reject) => {
      runner
        .run({
          threadId: "thread_1",
          agent: {
            run: () => subject.asObservable(),
          },
          input,
        })
        .subscribe({
          next: (event) => {
            seen.push(event.type);
            if (event.type === EventType.RUN_FINISHED) subject.complete();
          },
          error: reject,
          complete: resolve,
        });
    });
    subject.next(events(EventType.RUN_STARTED)[0] as BaseEvent);
    subject.next(events(EventType.TEXT_MESSAGE_CHUNK)[0] as BaseEvent);
    subject.next(events(EventType.RUN_FINISHED)[0] as BaseEvent);
    await done;
    expect(seen).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_CHUNK,
      EventType.RUN_FINISHED,
    ]);
  });

  test("refuses a second concurrent run on the same thread", () => {
    const subject = new Subject<BaseEvent>();
    const runner = new IntelligenceAgentRunner({ inMemory: true });
    runner
      .run({
        threadId: "thread_1",
        agent: { run: () => subject.asObservable() },
        input,
      })
      .subscribe();
    expect(() =>
      runner.run({
        threadId: "thread_1",
        agent: { run: () => subject.asObservable() },
        input,
      }),
    ).toThrow(ThreadAlreadyRunningError);
  });

  test("a run whose agent fails reports the error to the subscriber", async () => {
    const runner = new IntelligenceAgentRunner({ inMemory: true });
    const failure = await new Promise<unknown>((resolve) => {
      runner
        .run({
          threadId: "thread_1",
          agent: {
            run: () => {
              throw new Error("model unreachable");
            },
          },
          input,
        })
        .subscribe({
          error: resolve,
          complete: () => resolve(new Error("expected the run to error")),
        });
    });
    expect((failure as Error).message).toBe("model unreachable");
  });

  test("stop is a no-op for a thread with no active run", async () => {
    const runner = new IntelligenceAgentRunner({ inMemory: true });
    await expect(runner.stop({ threadId: "thread_1" })).resolves.toBe(false);
  });
});

type Channel = {
  topic: string;
  state: string;
  events: Record<string, (payload: unknown) => void>;
  pushes: { event: string; payload: unknown }[];
  joinResult: "ok" | "error" | "timeout";
  pushResult: "ok" | "error" | "timeout";
};

function fakeSocket() {
  const channels: Channel[] = [];
  const socket = {
    connected: true,
    connect() {},
    disconnect() {
      socket.connected = false;
    },
    isConnected: () => socket.connected,
    channel(topic: string) {
      const channel: Channel = {
        topic,
        state: "joined",
        events: {},
        pushes: [],
        joinResult: "ok",
        pushResult: "ok",
      };
      channels.push(channel);
      return {
        get state() {
          return channel.state;
        },
        join() {
          const push = {
            receive(status: string, callback: (payload?: unknown) => void) {
              if (status === channel.joinResult)
                setTimeout(() => callback({ capabilities: [] }), 0);
              return push;
            },
          };
          return push;
        },
        leave() {
          channel.state = "left";
        },
        on(event: string, callback: (payload: unknown) => void) {
          channel.events[event] = callback;
        },
        push(event: string, payload: unknown) {
          channel.pushes.push({ event, payload });
          const push = {
            receive(status: string, callback: (payload?: unknown) => void) {
              if (status === channel.pushResult)
                setTimeout(() => callback(undefined), 0);
              return push;
            },
          };
          return push;
        },
      };
    },
    onOpen() {},
    onClose() {},
    onError() {},
  };
  return { socket, channels };
}

describe("IntelligenceAgentRunner (gateway)", () => {
  test("pushes canonical events to the gateway channel and completes durably", async () => {
    const { socket, channels } = fakeSocket();
    const runner = new IntelligenceAgentRunner({
      url: "ws://gateway.test/runner",
      createSocket: () => socket,
      eventRetryBaseMs: 1,
      eventRetryMaxMs: 5,
      eventDurabilityDeadlineMs: 2_000,
    });
    const done = new Promise<void>((resolve, reject) => {
      runner
        .run({
          threadId: "thread_1",
          agent: {
            runAgent: async (_input, subscriber) => {
              for (const event of [
                { type: EventType.RUN_STARTED },
                { type: EventType.TEXT_MESSAGE_CHUNK },
                { type: EventType.RUN_FINISHED },
              ] as BaseEvent[]) {
                subscriber?.onEvent?.({ event });
              }
            },
          },
          input,
        })
        .subscribe({
          error: reject,
          complete: resolve,
        });
    });
    await done;
    // Every event carried canonical ownership and a durable metadata id.
    const pushed = channels.flatMap((channel) => channel.pushes);
    expect(pushed.length).toBeGreaterThan(0);
    for (const push of pushed) {
      const payload = push.payload as Record<string, unknown>;
      expect(payload.threadId).toBe("thread_1");
      expect(payload.runId).toBe("run_1");
      const metadata = payload.metadata as Record<string, unknown>;
      expect(typeof metadata.cpki_event_id).toBe("string");
      expect(typeof metadata.cpki_event_seq).toBe("number");
    }
  });
});
