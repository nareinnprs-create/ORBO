import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render, waitFor } from "@testing-library/react";
import { LiveScreen } from "@/components/computer/live-screen";
import { settleReactWork } from "./settle-react-work";

/**
 * Pause is a client-side freeze of the live picture: the socket stays open and the newest
 * frame is held, but nothing is decoded or drawn while paused, and resuming paints the
 * newest frame that arrived during the pause (the socket sends frames only on change).
 */

class SocketDouble {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static latest: SocketDouble | undefined;
  readyState = SocketDouble.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(_url: string) {
    SocketDouble.latest = this;
    queueMicrotask(() => this.onopen?.());
  }
  send() {}
  close() {
    this.readyState = SocketDouble.CLOSED;
    this.onclose?.();
  }
}

let originalWebSocket: typeof WebSocket;
let originalCreateImageBitmap: typeof createImageBitmap | undefined;
let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

beforeAll(() => {
  GlobalRegistrator.register();
  originalWebSocket = globalThis.WebSocket;
  originalCreateImageBitmap = globalThis.createImageBitmap;
  originalGetContext = HTMLCanvasElement.prototype.getContext;
  globalThis.WebSocket = SocketDouble as unknown as typeof WebSocket;
});

afterEach(() => {
  cleanup();
  SocketDouble.latest = undefined;
  if (originalCreateImageBitmap) {
    globalThis.createImageBitmap = originalCreateImageBitmap;
  } else {
    Reflect.deleteProperty(globalThis, "createImageBitmap");
  }
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  if (originalCreateImageBitmap) {
    globalThis.createImageBitmap = originalCreateImageBitmap;
  } else {
    Reflect.deleteProperty(globalThis, "createImageBitmap");
  }
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  GlobalRegistrator.unregister();
});

function sendFrame(socket: SocketDouble, data: string) {
  socket.onmessage?.({
    data: JSON.stringify({ type: "frame", data, width: 320, height: 200 }),
  });
}

function countingDecode() {
  const state = { decodes: 0, draws: 0 };
  globalThis.createImageBitmap = (async () => {
    state.decodes += 1;
    return { width: 320, height: 200, close() {} } as ImageBitmap;
  }) as typeof createImageBitmap;
  HTMLCanvasElement.prototype.getContext = (() =>
    ({
      drawImage: () => (state.draws += 1),
    }) as unknown as CanvasRenderingContext2D) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  return state;
}

test("a paused live screen holds the frame and draws the newest one on resume", async () => {
  const counts = countingDecode();
  const view = render(
    <LiveScreen computerId="pause-freeze" driving paused={true} />,
  );
  await waitFor(() => expect(SocketDouble.latest).toBeDefined());
  const socket = SocketDouble.latest as SocketDouble;

  sendFrame(socket, "AAAA");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(counts.decodes).toBe(0);
  expect(counts.draws).toBe(0);
  expect(socket.readyState).toBe(SocketDouble.OPEN);

  // A second frame arrives while paused: still held, the newest wins on resume.
  sendFrame(socket, "BBBB");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(counts.decodes).toBe(0);

  view.rerender(
    <LiveScreen computerId="pause-freeze" driving paused={false} />,
  );
  await waitFor(() => expect(counts.decodes).toBe(1));
  expect(counts.draws).toBe(1);
  expect(socket.readyState).toBe(SocketDouble.OPEN);
});

test("resuming a paused screen with no held frame draws nothing and stays connected", async () => {
  const counts = countingDecode();
  const view = render(
    <LiveScreen computerId="pause-empty" driving paused={true} />,
  );
  await waitFor(() => expect(SocketDouble.latest).toBeDefined());
  const socket = SocketDouble.latest as SocketDouble;
  view.rerender(<LiveScreen computerId="pause-empty" driving paused={false} />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(counts.decodes).toBe(0);
  expect(socket.readyState).toBe(SocketDouble.OPEN);
});

test("pausing again after a resumed frame stops further decodes", async () => {
  const counts = countingDecode();
  const view = render(
    <LiveScreen computerId="pause-toggle" driving paused={false} />,
  );
  await waitFor(() => expect(SocketDouble.latest).toBeDefined());
  const socket = SocketDouble.latest as SocketDouble;
  sendFrame(socket, "AAAA");
  await waitFor(() => expect(counts.draws).toBe(1));

  view.rerender(<LiveScreen computerId="pause-toggle" driving paused={true} />);
  sendFrame(socket, "BBBB");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(counts.decodes).toBe(1);
  expect(counts.draws).toBe(1);
  expect(socket.readyState).toBe(SocketDouble.OPEN);
});
