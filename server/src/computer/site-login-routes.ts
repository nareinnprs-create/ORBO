/**
 * G13 - the per-site logins vault API.
 *
 * Mounted at `/api/site-logins`. Every route is the signed-in owner's own; the list answers site
 * and username only, and the password is write-only. Errors never relay an unexpected message,
 * because a body here carries a password and a driver error can quote the statement it ran.
 */
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import { SignInRefusedError } from "../passwords/types";
import type { SiteLoginStore } from "./site-logins";

async function readBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  const body = (await request.json().catch(() => null)) as unknown;
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function text(
  body: Record<string, unknown> | null,
  name: string,
  max: number,
  required = false,
): string | undefined {
  const value = body?.[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new SignInRefusedError(`${name} is required.`);
    return undefined;
  }
  if (typeof value !== "string" || value.length > max)
    throw new SignInRefusedError(
      `${name} must be text of at most ${max} characters.`,
    );
  return value;
}

export function createSiteLoginRoutes(
  store: SiteLoginStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);
  routes.onError((error, context) => {
    if (error instanceof SignInRefusedError)
      return context.json({ error: error.message }, error.status);
    console.error(
      JSON.stringify({ type: "site-logins-route-error", name: error.name }),
    );
    return context.json({ error: "Your site logins could not be read." }, 500);
  });
  routes.get("/", async (context) =>
    context.json({ logins: await store.list(context.var.actor.id) }),
  );
  routes.post("/", async (context) => {
    const body = await readBody(context.req.raw);
    const login = await store.add({
      ownerUserId: context.var.actor.id,
      origin: text(body, "origin", 2048, true) as string,
      username: text(body, "username", 512, true) as string,
      password: text(body, "password", 4096, true) as string,
    });
    return context.json({ login }, 201);
  });
  routes.delete("/:id", async (context) => {
    const removed = await store.remove(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!removed)
      throw new SignInRefusedError("There is no such site login.", 404);
    return context.json({ deleted: true });
  });
  return routes;
}
