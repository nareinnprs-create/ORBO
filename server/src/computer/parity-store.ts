import type { Database } from "../db/client";
import { computerParity } from "../db/schema/computer";
import { type ComputerParityState, DEFAULT_COMPUTER_PARITY } from "./parity";

export type ParityStore = {
  load(): Promise<Record<string, ComputerParityState>>;
  save(botId: string, state: ComputerParityState): Promise<void>;
};

export function createParityStore(database: Database): ParityStore {
  return {
    async load() {
      const rows = await database.select().from(computerParity);
      return Object.fromEntries(
        rows.map((row) => [
          row.botId,
          {
            tunnel: row.tunnel,
            forever: row.forever,
            localUse: row.localUse,
          } satisfies ComputerParityState,
        ]),
      );
    },
    async save(botId, state) {
      await database
        .insert(computerParity)
        .values({
          botId,
          tunnel: state.tunnel,
          forever: state.forever,
          localUse: state.localUse,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: computerParity.botId,
          set: {
            tunnel: state.tunnel,
            forever: state.forever,
            localUse: state.localUse,
            updatedAt: new Date(),
          },
        });
    },
  };
}

export { DEFAULT_COMPUTER_PARITY };
