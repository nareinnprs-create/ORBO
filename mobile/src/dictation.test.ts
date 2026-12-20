import { describe, expect, test } from "bun:test";
import { DictationSession } from "./dictation";

/**
 * G34 - the mobile dictation session state machine, driven without a native recorder module:
 * the same contract as the web `app/src/lib/dictation/session.ts` (cancel drops late results,
 * the 120 s cap finishes, a failed transcription retries without recording again).
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("G34 mobile DictationSession", () => {
  test("records, transcribes and hands the transcript to the composer", async () => {
    const transcripts: string[] = [];
    const session = new DictationSession({
      record: async () => ({
        finish: async () => ({
          uri: "file:///tmp/recording.m4a",
          mimeType: "audio/mp4",
          sizeBytes: 2048,
        }),
        cancel: () => {},
      }),
      transcribe: async (audio, signal) => {
        expect(audio.uri).toBe("file:///tmp/recording.m4a");
        expect(signal).toBeInstanceOf(AbortSignal);
        return "hello from mobile";
      },
      onTranscript: (text, intent) => {
        transcripts.push(`${intent}:${text}`);
      },
    });
    expect(session.getSnapshot().phase).toBe("idle");
    await session.start();
    expect(session.getSnapshot().phase).toBe("recording");
    await session.finish("draft");
    expect(session.getSnapshot().phase).toBe("idle");
    expect(transcripts).toEqual(["draft:hello from mobile"]);
  });

  test("a cancelled recording drops a transcript that arrives later", async () => {
    const pending = deferred<string>();
    const transcripts: string[] = [];
    const session = new DictationSession({
      record: async () => ({
        finish: async () => ({
          uri: "file:///tmp/r.m4a",
          mimeType: "audio/mp4",
          sizeBytes: 10,
        }),
        cancel: () => {},
      }),
      transcribe: async () => pending.promise,
      onTranscript: (text) => {
        transcripts.push(text);
      },
    });
    await session.start();
    const finishing = session.finish();
    session.cancel();
    pending.resolve("too late");
    await finishing;
    expect(transcripts).toEqual([]);
    expect(session.getSnapshot().phase).toBe("idle");
  });

  test("a denied microphone permission is an error with a clear sentence", async () => {
    const session = new DictationSession({
      record: async () => {
        const denied = new Error("denied");
        denied.name = "NotAllowedError";
        throw denied;
      },
      transcribe: async () => "",
      onTranscript: () => {},
    });
    await session.start();
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("error");
    expect(snapshot.error).toContain("Microphone access was denied");
  });

  test("a failed transcription can be retried without recording again", async () => {
    let attempts = 0;
    const transcripts: string[] = [];
    const session = new DictationSession({
      record: async () => ({
        finish: async () => ({
          uri: "file:///tmp/r.m4a",
          mimeType: "audio/mp4",
          sizeBytes: 10,
        }),
        cancel: () => {},
      }),
      transcribe: async () => {
        attempts += 1;
        if (attempts === 1)
          throw new Error("Transcription failed. Please retry.");
        return "second time lucky";
      },
      onTranscript: (text) => {
        transcripts.push(text);
      },
    });
    await session.start();
    await session.finish();
    expect(session.getSnapshot()).toMatchObject({
      phase: "error",
      canRetry: true,
    });
    await session.retry();
    expect(attempts).toBe(2);
    expect(transcripts).toEqual(["second time lucky"]);
  });

  test("listeners hear each phase change", async () => {
    const phases: string[] = [];
    const session = new DictationSession({
      record: async () => ({
        finish: async () => ({
          uri: "file:///tmp/r.m4a",
          mimeType: "audio/mp4",
          sizeBytes: 10,
        }),
        cancel: () => {},
      }),
      transcribe: async () => "ok",
      onTranscript: () => {},
    });
    const unsubscribe = session.subscribe(() =>
      phases.push(session.getSnapshot().phase),
    );
    await session.start();
    await session.finish();
    unsubscribe();
    // `cancel()` at the top of `start()` also emits its reset to idle before requesting, and
    // `finish()` re-emits transcribing once the recording closes before the upload starts.
    expect(phases).toEqual([
      "idle",
      "requesting",
      "recording",
      "transcribing",
      "transcribing",
      "idle",
    ]);
  });
});
