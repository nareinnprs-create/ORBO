import type { Tool } from "@ag-ui/client";
import {
  formatSkillCatalog,
  loadSkill,
  readSkillFile,
  SkillRegistry,
} from "@copilotkit/runtime/internal/learned-skills";
import { z } from "zod";
import type {
  LearningDeliveryStatus,
  LearningSettings,
  LearningTarget,
} from "../../../shared/learning";
import type { OrboIntelligenceLike } from "../copilot-layer/thread-store";
import type { LearningSettingsStore } from "./settings";

// This published internal export is pinned to runtime 1.73.1. Keep its use here: the SDK owns
// archive verification, refresh, revocation and stale-cache policy for every ORBO framework.
export type LearnedSkillInvocation = {
  readonly catalog: string;
  readonly tools: readonly Tool[];
  execute(name: string, args: unknown): Promise<string>;
};
export type AcquireLearnedSkills = (
  agentId: string,
  signal?: AbortSignal,
) => Promise<LearnedSkillInvocation | undefined>;

/**
 * Wave 3 rename: ORBO now emits the `orbo_*` names. The old `copilotkit_*` names are accepted
 * as a dual-accept compatibility window for retained transcripts and remote harnesses (see
 * docs/planning/33-w0-sections/04-agents-naming.md D14: dual-accept, emit `orbo_*`, retire later).
 */
export const LOAD_SKILL_TOOL = "orbo_load_skill";
export const READ_SKILL_FILE_TOOL = "orbo_read_skill_file";
const LEGACY_LOAD_SKILL_TOOL = "copilotkit_load_skill";
const LEGACY_READ_SKILL_FILE_TOOL = "copilotkit_read_skill_file";

/** Every name a learned-skill tool is reserved under (current + legacy). */
export const LEARNED_SKILL_TOOL_NAMES = new Set([
  LOAD_SKILL_TOOL,
  READ_SKILL_FILE_TOOL,
  LEGACY_LOAD_SKILL_TOOL,
  LEGACY_READ_SKILL_FILE_TOOL,
]);
const skillArgs = z.object({ skill_name: z.string().min(1) }).strict();
const fileArgs = skillArgs.extend({ path: z.string().min(1) }).strict();
const skillTools: readonly Tool[] = [
  {
    name: LOAD_SKILL_TOOL,
    description:
      "Load a published learned Skill's instructions and supporting file names.",
    parameters: z.toJSONSchema(skillArgs),
  },
  {
    name: READ_SKILL_FILE_TOOL,
    description:
      "Read one supporting text file from a published learned Skill.",
    parameters: z.toJSONSchema(fileArgs),
  },
];

export function selectLearningTarget(
  settings: LearningSettings,
  agentId: string,
): LearningTarget | undefined {
  if (!settings.enabled) return undefined;
  return (
    (Object.hasOwn(settings.agents, agentId)
      ? settings.agents[agentId]
      : settings.defaultTarget) ?? undefined
  );
}

/** Cancel this invocation's wait without cancelling another invocation's shared refresh. */
function waitForSnapshot<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", aborted));
  });
}

/** Called once after loadConfig consumes the environment default, before any registry exists. */
export function clearLearningRevisionFallback(
  environment: Record<string, string | undefined> = process.env,
): void {
  delete environment.ORBO_LEARNING_SKILLS_REVISION;
  delete environment.CPK_INTELLIGENCE_SKILLS_REVISION;
}

export type LearningThread = {
  threadId: string;
  agentId: string;
  userId: string;
};

export function createLearningRuntime(options: {
  store: LearningSettingsStore;
  client: OrboIntelligenceLike;
  freshnessWindowMs?: number;
}) {
  const { store, client: typedClient } = options;
  // The SDK registry is typed against the retired nominal client class; the structural
  // OrboIntelligence satisfies every method it calls (getLearnedSkillsSnapshot/Snapshots).
  const client = typedClient as never as OrboIntelligenceLike;
  const registries = new Map<string, SkillRegistry>();
  const registryKey = (target: LearningTarget) =>
    JSON.stringify([target.containerId, target.revision]);
  const registryFor = (target: LearningTarget) => {
    const key = registryKey(target);
    let registry = registries.get(key);
    if (!registry) {
      registry = new SkillRegistry({
        client: client as never,
        containerId: target.containerId,
        ...(target.revision ? { revision: target.revision } : {}),
        ...(options.freshnessWindowMs === undefined
          ? {}
          : { freshnessWindowMs: options.freshnessWindowMs }),
      });
      registries.set(key, registry);
    }
    return registry;
  };

  const acquire: AcquireLearnedSkills = async (agentId, signal) => {
    signal?.throwIfAborted();
    const target = selectLearningTarget(await store.read(), agentId);
    signal?.throwIfAborted();
    if (!target) return undefined;
    const snapshot = await waitForSnapshot(
      registryFor(target).acquireSnapshot(),
      signal,
    );
    signal?.throwIfAborted();
    return {
      catalog: snapshot.skills.length > 0 ? formatSkillCatalog(snapshot) : "",
      tools: snapshot.skills.length > 0 ? skillTools : [],
      execute: async (name, args) => {
        if (name === LOAD_SKILL_TOOL || name === LEGACY_LOAD_SKILL_TOOL) {
          return loadSkill(snapshot, skillArgs.parse(args).skill_name);
        }
        if (
          name === READ_SKILL_FILE_TOOL ||
          name === LEGACY_READ_SKILL_FILE_TOOL
        ) {
          const parsed = fileArgs.parse(args);
          return readSkillFile(snapshot, parsed.skill_name, parsed.path);
        }
        throw new Error("That is not a learned Skill tool.");
      },
    };
  };

  return {
    acquire,
    /**
     * Bind once, before thread creation. The SDK calls this selector before its ownership check,
     * so the verified user scopes the durable decision. Existing Threads are never backfilled.
     */
    async containerForThread(
      input: LearningThread,
    ): Promise<string | undefined> {
      if (!input.userId.trim())
        throw new Error("Learning Thread assignment requires a verified user.");
      const target = selectLearningTarget(await store.read(), input.agentId);
      if (!target) return undefined;
      let exists = false;
      try {
        await client.getThread({
          threadId: input.threadId,
          userId: input.userId,
        });
        exists = true;
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            error.name === "PlatformRequestError" &&
            "status" in error &&
            error.status === 404
          )
        )
          throw error;
      }
      const containerId = await store.bindThread({
        userId: input.userId,
        threadId: input.threadId,
        agentId: input.agentId,
        containerId: exists ? null : (target?.containerId ?? null),
      });
      return containerId ?? undefined;
    },
    async status(agentId: string): Promise<LearningDeliveryStatus> {
      const target = selectLearningTarget(await store.read(), agentId);
      if (!target)
        return { configured: false, initialized: false, stale: false };
      const status = registries.get(registryKey(target))?.status;
      return {
        configured: true,
        containerId: target.containerId,
        initialized: status?.initialized ?? false,
        stale: status?.stale ?? false,
        ...(status?.revision ? { revision: status.revision } : {}),
        ...(status?.lastCheckedAt
          ? { lastCheckedAt: status.lastCheckedAt }
          : {}),
        ...(status?.lastError ? { error: status.lastError } : {}),
      };
    },
    inspect: (
      input: Parameters<OrboIntelligenceLike["getInspectorLearning"]>[0],
    ) => client.getInspectorLearning(input),
  };
}
export type LearningRuntime = ReturnType<typeof createLearningRuntime>;
