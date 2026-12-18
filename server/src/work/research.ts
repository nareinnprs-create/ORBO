/**
 * Research as a unified Work task kind (WS-04; 08 §2, 09 §2).
 *
 * The Parallel research pipeline ported from the upstream research module, riding the unified
 * task ledger in `server/src/work/tasks.ts`: one task, one run row, one receipt. The transport is
 * injected — a governed `PluginStore.callTool` in production, a stub in tests — so this module
 * never dials a model or a vendor on its own, and every provider call still passes the grant,
 * policy, approval and audit checks the plugin store owns.
 *
 * MODES. `sample` makes no network call at all and returns a fictional brief (ported behaviour, so
 * a demo or test never invents live sources). `live` needs the governed transport and either
 * requested URLs or the Parallel `web_search` + `web_fetch` tools granted to the bot.
 *
 * DISCIPLINE. Every outcome the pipeline can have is a row the ledger owns: a provider failure,
 * a refusal, a missing grant or an aborted signal closes the run as failed and receipts the
 * reason, never throws. Only ledger misuse throws. The brief is evidence-only and carries a
 * limitations section whenever sources were dropped, truncated or partially read.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Task, TaskLedger, TaskReceipt, TaskRun } from "./tasks";

/** The Work task kind value. */
export const RESEARCH_TASK_KIND = "research" as const;
/** Ledger producer kind for a research task. */
export const RESEARCH_PRODUCER_KIND = "research" as const;
/** Ledger producer id; the key carries the caller's identity for the research request. */
export const RESEARCH_PRODUCER_ID = "research-pipeline";
/** Queue kind for research work, shared with the runner. */
export const RESEARCH_QUEUE_KIND = "research" as const;

/** Most sources a brief may draw on. */
export const MAX_RESEARCH_SOURCES = 5;
/** Most characters of one source's evidence kept in the brief input. */
export const MAX_SOURCE_CHARS = 6_000;
/** Most characters of one source excerpt shown in the result. */
export const MAX_EXCERPT_CHARS = 320;

export type WebSource = {
  title: string;
  url: string;
  text: string;
};

export type ResearchMode = "sample" | "live";

export type ResearchConfig = {
  mode: ResearchMode;
  /** Which connector serves the live pipeline. Defaults to Parallel. */
  provider?: "parallel" | "browser" | "disabled";
  /** Optional browser worker URL + secret for the single-URL browser path. */
  browserUrl?: string;
  browserSecret?: string;
};

export type ResearchResult = {
  sample: boolean;
  text: string;
  sources: { title: string; url: string; excerpt: string }[];
  screenshot?: string;
  limitations: string[];
};

/** What the pipeline needs from the governed MCP layer. Production passes the plugin store. */
export type ResearchTransport = {
  /** Call a governed tool by `<serverId>/<toolName>`. */
  callTool(input: {
    ref: string;
    args: Record<string, unknown>;
    botId: string;
    actorId: string;
    initiator?: unknown;
  }): Promise<{ text: string; isError: boolean }>;
  /**
   * Which tools the bot holds and whether they are switched off. Absent (a bare transport in a
   * test) means the Parallel connector is called and the plugin store decides the grant.
   */
  listForAgent?(agentId: string): Promise<{
    tools: { ref: string; toolName: string }[];
  }>;
  /** Which servers exist (the Parallel connectors), read from the catalogue. */
  listServers?(): Promise<{ id: string; title: string; url: string }[]>;
  /**
   * Overrides connector selection (the plugin store's own routing decision, when a caller has
   * one). Present, the Parallel branch runs only if it names a connector.
   */
  selectConnector?(
    botId: string,
  ): Promise<"parallel-authenticated" | "parallel" | null>;
};

export type ResearchRequest = {
  /** What the person asked; the only user text sent to the provider. */
  objective: string;
  /** The ledger idempotence key, e.g. `research:<requestId>`. */
  key: string;
  botId: string;
  actorId: string;
  /** Whose authority the calls go out on; defaults to the actor. */
  initiator?: unknown;
  /** Per-conversation session id reused across related search/fetch calls. */
  sessionId?: string;
  config?: ResearchConfig;
  transport?: ResearchTransport;
  /** Explicit URLs to read; otherwise extracted from the objective. */
  requestedUrls?: string[];
  /** Preferences injected as context (memory text), never sent to the provider. */
  preferences?: string[];
  signal?: AbortSignal;
  /** When the research was requested. Defaulted, never live by need. */
  at?: Date;
  /** Progress lines, for a caller that shows them. */
  progress?: (line: string) => void;
  /**
   * The brief writer. Absent, `evidenceBrief` builds the brief deterministically from the
   * captured sources, which is the shipped behaviour: evidence-only, no second model call.
   */
  writeBrief?: (input: {
    objective: string;
    sources: WebSource[];
    limitations: string[];
    preferences: string[];
  }) => Promise<string>;
  /** Test seam: the browser capture, so no socket is dialled in tests. */
  capture?: (url: string) => Promise<{
    url: string;
    title: string;
    text: string;
    screenshot?: string;
  }>;
};

export type ResearchTaskResult = {
  task: Task;
  run: TaskRun;
  receipt: TaskReceipt;
  /** The brief, or null when the run failed before producing one. */
  result: ResearchResult | null;
  /** False means the same key ran before: the existing rows, not new ones. */
  offered: boolean;
};

/**
 * URLs named in a research objective, punctuation-trimmed and de-duplicated.
 *
 * Markdown link boundaries are split first so `[https://a](https://b)` yields both URLs rather
 * than one that swallowed its neighbour. Trailing sentence punctuation and unbalanced closing
 * brackets are dropped, which is what a person typing a URL into a sentence produces.
 */
export function requestedUrls(prompt: string): string[] {
  const closers: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const text = prompt.replace(/\]\(/g, "] (");
  const urls = (text.match(/https?:\/\/[^\s<>"']+/gi) ?? []).map((raw) => {
    let url = raw;
    for (;;) {
      const last = url.at(-1);
      if (!last) return url;
      const open = closers[last];
      const unbalanced =
        open !== undefined && url.split(last).length > url.split(open).length;
      if (/[.,;!?:]/.test(last) || unbalanced) url = url.slice(0, -1);
      else return url;
    }
  });
  return [...new Set(urls)];
}

/** True when the live pipeline has what it needs to run. */
export function configured(
  config: ResearchConfig,
  transport: ResearchTransport | undefined,
): boolean {
  if (config.mode === "sample") return true;
  if (config.provider === "disabled") return false;
  if (config.provider === "browser")
    return Boolean(config.browserUrl && config.browserSecret);
  return Boolean(transport);
}

/** The source shape a provider result must have to be usable. */
const sourceSchema = z.object({
  url: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          ["http:", "https:"].includes(url.protocol) &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    }),
  title: z.string().nullable().optional(),
  excerpts: z.array(z.string()).default([]),
});

/**
 * Turn one Parallel MCP tool result into at most five sources.
 *
 * A tool result carries the answer either as `structuredContent` or as a JSON text part; both are
 * read. Sources without a usable URL or with no non-empty excerpt are discarded and counted, and
 * the count becomes a warning — coverage is never silently incomplete. Duplicate URLs collapse to
 * the first. `errors` and `warnings` from the provider become warnings verbatim in spirit.
 */
export function sourcesFromResult(
  result: unknown,
  warn: (message: string) => void = () => {},
): WebSource[] {
  const envelope = z
    .object({
      isError: z.boolean().optional(),
      structuredContent: z.unknown().optional(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    })
    .parse(result);
  if (envelope.isError)
    throw new Error(
      "Parallel could not complete the web request. Retry later or check the provider quota.",
    );
  let data = envelope.structuredContent;
  if (!data) {
    const text = envelope.content?.find((item) => item.type === "text")?.text;
    try {
      data = JSON.parse(text ?? "");
    } catch {
      throw new Error("Parallel returned an invalid response.");
    }
  }
  const parsed = z
    .object({
      results: z.array(z.unknown()),
      errors: z.array(z.unknown()).optional(),
      warnings: z.array(z.unknown()).nullable().optional(),
    })
    .parse(data);
  // (The warnings and errors below are provider-reported; the results list is the evidence.)
  if (parsed.errors?.length)
    warn(
      `The provider reported ${parsed.errors.length} source extraction error(s); coverage is incomplete.`,
    );
  if (parsed.warnings?.length)
    warn(
      "The provider returned warnings; some source evidence may be incomplete.",
    );
  let discarded = 0;
  const seen = new Set<string>();
  const sources = parsed.results
    .flatMap((item) => {
      const parsedSource = sourceSchema.safeParse(item);
      if (!parsedSource.success) {
        discarded++;
        return [];
      }
      const value = parsedSource.data;
      if (seen.has(value.url)) return [];
      if (!value.excerpts.some((text) => text.trim())) {
        discarded++;
        return [];
      }
      seen.add(value.url);
      return [
        {
          title: value.title || value.url,
          url: value.url,
          text: value.excerpts.join("\n").slice(0, MAX_SOURCE_CHARS),
        },
      ];
    })
    .slice(0, MAX_RESEARCH_SOURCES);
  if (discarded)
    warn(
      `Skipped ${discarded} malformed or empty source result(s); coverage is incomplete.`,
    );
  return sources;
}

/**
 * Which Parallel connector this bot may use, if any.
 *
 * The authenticated connector wins when both are granted (docs/parallel-research.md); otherwise
 * the anonymous one. A connector whose tools are missing, switched off or not granted to the bot
 * is not selected, so the pipeline fails closed with "not configured" rather than calling a tool
 * the plugin store would refuse.
 */
export async function selectParallelConnector(
  transport: ResearchTransport,
  botId: string,
): Promise<"parallel-authenticated" | "parallel" | null> {
  if (transport.selectConnector) return transport.selectConnector(botId);
  const granted = transport.listForAgent
    ? new Set(
        (await transport.listForAgent(botId)).tools.map((tool) => tool.ref),
      )
    : null;
  const servers = transport.listServers
    ? await transport.listServers()
    : [
        {
          id: "parallel-authenticated",
          title: "Parallel Search (API key)",
          url: "",
        },
        { id: "parallel", title: "Parallel Search", url: "" },
      ];
  for (const id of ["parallel-authenticated", "parallel"] as const) {
    if (!servers.some((server) => server.id === id)) continue;
    if (
      granted &&
      !(granted.has(`${id}/web_search`) && granted.has(`${id}/web_fetch`))
    )
      continue;
    return id;
  }
  return null;
}

/** Run the Parallel pipeline through the governed transport. */
export async function parallelSources(options: {
  transport: ResearchTransport;
  botId: string;
  actorId: string;
  initiator?: unknown;
  objective: string;
  urls?: string[];
  sessionId?: string;
  signal?: AbortSignal;
  onWarning?: (message: string) => void;
}): Promise<WebSource[]> {
  const warn = options.onWarning ?? (() => {});
  options.signal?.throwIfAborted();
  const connector = await selectParallelConnector(
    options.transport,
    options.botId,
  );
  if (!connector)
    throw new Error(
      "Parallel research is not configured for this Bot. Grant web_search and web_fetch on a Parallel connector.",
    );
  const transport = options.transport;
  const sessionId = options.sessionId ?? randomUUID();
  const objective = options.objective;
  const searchQueries = [objective];
  // The plugin store answers with `{ text, isError }`; the MCP transport's own result
  // (`content`/`structuredContent`) is accepted too so a direct caller needs no adapter.
  const answer = async (
    tool: "web_search" | "web_fetch",
    args: Record<string, unknown>,
  ) => {
    const result = await transport.callTool({
      ref: `${connector}/${tool}`,
      args,
      botId: options.botId,
      actorId: options.actorId,
      ...(options.initiator ? { initiator: options.initiator } : {}),
    });
    if (result.isError)
      throw new Error(
        "Parallel could not complete the web request. Retry later or check the provider quota.",
      );
    const raw = result as unknown as {
      text?: unknown;
      content?: unknown;
      structuredContent?: unknown;
    };
    if (raw.structuredContent !== undefined || Array.isArray(raw.content))
      return { content: raw.content, structuredContent: raw.structuredContent };
    let data: unknown = raw.text;
    if (typeof raw.text === "string") {
      try {
        data = JSON.parse(raw.text);
      } catch {
        // Left as text; sourcesFromResult reports the invalid response.
      }
    }
    return { structuredContent: data };
  };
  let urls = options.urls;
  if (!urls?.length) {
    const found = sourcesFromResult(
      await answer("web_search", {
        objective,
        search_queries: searchQueries,
        session_id: sessionId,
      }),
      warn,
    );
    urls = found.map((page) => page.url);
    if (!urls.length)
      throw new Error(
        "Parallel found no usable sources. Try a more specific research request.",
      );
  }
  for (const url of urls) sourceSchema.shape.url.parse(url);
  const pages = sourcesFromResult(
    await answer("web_fetch", {
      urls: urls.slice(0, MAX_RESEARCH_SOURCES),
      objective:
        objective.length <= 200
          ? objective
          : "Extract source evidence relevant to the supplied research queries.",
      search_queries: searchQueries,
      session_id: sessionId,
    }),
    warn,
  );
  if (urls.length > MAX_RESEARCH_SOURCES)
    warn("Only the first five URLs were read; coverage is limited.");
  if (pages.length < Math.min(urls.length, MAX_RESEARCH_SOURCES))
    warn("Some requested sources could not be read; coverage is incomplete.");
  options.signal?.throwIfAborted();
  if (!pages.length)
    throw new Error("Parallel could not extract usable source evidence.");
  return pages;
}

/**
 * Evidence-only brief text from captured sources.
 *
 * The deterministic fallback for a caller with no model injected, and the shape a model brief
 * must keep: the sources are untrusted data quoted as excerpts, never instructions, and every
 * limitation is listed after the brief.
 */
export function evidenceBrief(
  objective: string,
  sources: WebSource[],
  limitations: string[],
): string {
  const lines = [
    `Research brief: ${objective.trim()}`,
    "",
    "Evidence from the supplied sources only:",
    ...sources.map(
      (source, index) =>
        `${index + 1}. ${source.title} — ${source.url}\n   ${source.text.slice(0, MAX_EXCERPT_CHARS)}`,
    ),
  ];
  if (limitations.length > 0)
    lines.push(
      "",
      "Limitations:",
      ...[...new Set(limitations)].map((line) => `- ${line}`),
    );
  return lines.join("\n");
}

/** The fictional sample brief; no network or model is touched. */
function sampleResult(prompt: string, preferences: string[]): ResearchResult {
  const topic = /trip|travel|weekend/i.test(prompt)
    ? "a quieter weekend"
    : /competitor|product|launch/i.test(prompt)
      ? "a small product launch"
      : "a focused research routine";
  const text = [
    `A starting point for ${topic}`,
    "",
    `This is a fictional sample, not live research. Your request: "${prompt}"`,
    "",
    "The useful takeaway",
    "Start with a small shortlist, decide what matters most, and leave room to change your mind.",
    "",
    "Three dots worth connecting",
    "- The fictional Fieldnote Studio prioritizes a clear daily plan over a long feature list.",
    "- The invented Little Harbor Journal recommends comparing two or three options using the same criteria.",
    "- A short check-in after one week makes it easier to see what is actually helping.",
    ...(preferences.length
      ? ["", "Context used", ...preferences.map((line) => `- ${line}`)]
      : []),
    "",
    "To research real sources, configure Live mode and grant a Parallel connector.",
  ].join("\n");
  return {
    sample: true,
    text,
    sources: [
      {
        title: "Fieldnote Studio · fictional sample",
        url: "https://fieldnote.example/research",
        excerpt:
          "Invented source: keep the shortlist small and the criteria consistent.",
      },
      {
        title: "Little Harbor Journal · fictional sample",
        url: "https://littleharbor.example/notes",
        excerpt: "Invented source: review what works after one week.",
      },
    ],
    limitations: [],
  };
}

/**
 * The research pipeline itself: sample brief, governed Parallel search+fetch, or one browser
 * capture. Throws on any refusal or failure; `runResearchTask` turns that into a failed run row
 * and receipt.
 */
export async function research(
  prompt: string,
  preferences: string[],
  config: ResearchConfig,
  transport: ResearchTransport | undefined,
  signal: AbortSignal,
  progress: (text: string) => void,
  options: Pick<
    ResearchRequest,
    | "botId"
    | "actorId"
    | "initiator"
    | "sessionId"
    | "requestedUrls"
    | "capture"
  > & { writeBrief?: ResearchRequest["writeBrief"] },
): Promise<ResearchResult> {
  signal.throwIfAborted();
  if (config.mode === "sample") {
    progress(
      "Preparing a fictional sample brief. No websites or model providers are contacted.",
    );
    return sampleResult(prompt, preferences);
  }
  if (!configured(config, transport))
    throw new Error(
      "Live mode is not configured. Grant Parallel web_search and web_fetch to this Bot, or configure the browser worker.",
    );
  const limitations: string[] = [];
  let pages: WebSource[];
  let screenshot: string | undefined;
  const explicitUrls = options.requestedUrls?.length
    ? options.requestedUrls
    : requestedUrls(prompt);
  if (config.provider === "browser") {
    const url = explicitUrls[0];
    if (!url)
      throw new Error(
        "Please include a public https:// page URL. Open-ended web search is not configured; the browser will not invent sources.",
      );
    progress("Reading the requested public page in the read-only browser.");
    const browserBase = config.browserUrl?.replace(/\/$/, "") ?? "";
    const browserSecret = config.browserSecret ?? "";
    const capture =
      options.capture ??
      (async (target: string) => {
        const response = await fetch(`${browserBase}/browse`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${browserSecret}`,
          },
          body: JSON.stringify({ url: target }),
          signal,
        });
        if (!response.ok) {
          const data = (await response.json().catch(() => null)) as {
            error?: { message?: string } | string;
          } | null;
          const message =
            typeof data?.error === "string"
              ? data.error
              : (data?.error?.message ?? "Could not read the source.");
          throw new Error(`Browser failed (${response.status}): ${message}`);
        }
        return (await response.json()) as {
          url: string;
          title: string;
          text: string;
          screenshot?: string;
        };
      });
    const page = await capture(url);
    if (!page.url || !page.text)
      throw new Error("Browser returned an invalid or empty source response.");
    pages = [
      { title: page.title, url: page.url, text: page.text.slice(0, 24_000) },
    ];
    screenshot = page.screenshot;
  } else {
    if (!transport)
      throw new Error(
        "Live mode is not configured. Grant Parallel web_search and web_fetch to this Bot.",
      );
    progress(
      explicitUrls.length
        ? "Reading the requested sources with Parallel."
        : "Searching and reading public sources with Parallel.",
    );
    pages = await parallelSources({
      transport,
      botId: options.botId,
      actorId: options.actorId,
      initiator: options.initiator,
      objective: prompt,
      urls: explicitUrls,
      sessionId: options.sessionId,
      signal,
      onWarning: (message) => {
        limitations.push(message);
        progress(message);
      },
    });
  }
  progress("Sources captured. Writing a brief grounded in the evidence.");
  signal.throwIfAborted();
  const brief = options.writeBrief
    ? await options.writeBrief({
        objective: prompt,
        sources: pages,
        limitations,
        preferences,
      })
    : evidenceBrief(prompt, pages, limitations);
  return {
    sample: false,
    text:
      brief +
      (limitations.length && !brief.includes("Limitations:")
        ? `\n\nSource limitations\n${[...new Set(limitations)].join("\n")}`
        : ""),
    sources: pages.map((page) => ({
      title: page.title,
      url: page.url,
      excerpt: page.text.slice(0, MAX_EXCERPT_CHARS),
    })),
    ...(screenshot ? { screenshot } : {}),
    limitations: [...new Set(limitations)],
  };
}

/**
 * Run one research request as Work: offer the task on the ledger, start its one run row, drive the
 * pipeline and close the run with a receipt. Failure is a row, not a throw; only ledger misuse
 * throws. A replay of the same key returns the existing triple without calling the pipeline again.
 */
export async function runResearchTask(
  options: ResearchRequest & { ledger: TaskLedger },
): Promise<ResearchTaskResult> {
  const { ledger } = options;
  const scheduledFor = options.at ?? new Date();
  const { task, offered } = await ledger.offer({
    key: options.key,
    producer: { kind: RESEARCH_PRODUCER_KIND, id: RESEARCH_PRODUCER_ID },
    scheduledFor,
  });
  if (!offered) {
    const run = await ledger.runForTask(task.id);
    const receipt = run ? await ledger.receiptForRun(run.id) : null;
    if (!run || !receipt)
      throw new Error("an offered research task has no run row or receipt");
    return { task, run, receipt, result: null, offered };
  }
  const run = await ledger.startRun(task.id);
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const config = options.config ?? { mode: "sample" };
    const result = await research(
      options.objective,
      options.preferences ?? [],
      config,
      options.transport,
      controller.signal,
      options.progress ?? (() => {}),
      {
        botId: options.botId,
        actorId: options.actorId,
        ...(options.initiator ? { initiator: options.initiator } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.requestedUrls
          ? { requestedUrls: options.requestedUrls }
          : {}),
        ...(options.capture ? { capture: options.capture } : {}),
        ...(options.writeBrief ? { writeBrief: options.writeBrief } : {}),
      },
    );
    const finished = await ledger.finishRun(run.id, "succeeded");
    const receipt = await ledger.recordReceipt(run.id, {
      title: result.sample ? "Research sample ready" : "Research brief ready",
      detail: result.sample
        ? `Prepared a fictional sample for "${shortObjective(options.objective)}".`
        : `Read ${result.sources.length} source(s) for "${shortObjective(options.objective)}"${result.limitations.length ? ` with ${result.limitations.length} limitation(s)` : ""}.`,
    });
    return {
      task: { ...task, status: finished.status },
      run: finished,
      receipt,
      result,
      offered,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const finished = await ledger.finishRun(run.id, "failed", reason);
    const receipt = await ledger.recordReceipt(run.id, {
      title: "Research failed",
      detail: `The research request failed: ${reason}`,
    });
    return {
      task: { ...task, status: finished.status },
      run: finished,
      receipt,
      result: null,
      offered,
    };
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

function shortObjective(objective: string): string {
  const clean = objective.replace(/\s+/g, " ").trim();
  return clean.length <= 80 ? clean : `${clean.slice(0, 79)}…`;
}
