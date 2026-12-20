import { expect, test } from "bun:test";
import {
  marketplaceKeys,
  marketplaceQueryOptions,
  type RolePack,
} from "@/lib/plugins/marketplace";

/**
 * G23 marketplace client: the query reads `/api/plugins/marketplace` and exposes the role packs
 * the Plugins page and onboarding wizard render.
 */

test("the marketplace query hits the marketplace endpoint and is cached under its own key", async () => {
  const packs: RolePack[] = [
    {
      role: "engineer",
      label: "Engineer",
      summary: "Code.",
      starterPrompts: ["Review my PRs."],
      recommended: ["github"],
    },
  ];
  const seen: string[] = [];
  global.fetch = (async (url: string) => {
    seen.push(url);
    return Response.json({ roles: packs });
  }) as unknown as typeof fetch;
  const options = marketplaceQueryOptions();
  expect([...options.queryKey]).toEqual([...marketplaceKeys.roles()]);
  const queryFn = options.queryFn as () => Promise<{ roles: RolePack[] }>;
  const data = await queryFn();
  expect(data).toEqual({ roles: packs });
  expect(seen).toEqual(["/api/plugins/marketplace"]);
});
