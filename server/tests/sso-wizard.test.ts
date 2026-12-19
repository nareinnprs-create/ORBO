import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createSsoWizardRoutes,
  wizardRegisterBody,
} from "../src/admin/sso-wizard";
import type { AppVariables } from "../src/auth/guards";

const ADMIN = {
  id: "admin-1",
  email: "admin@orbo.test",
  name: "Admin",
  image: null,
};
const MEMBER = {
  id: "member-1",
  email: "member@orbo.test",
  name: "Member",
  image: null,
};

function app(
  options: {
    role?: "admin" | "user";
    upstream?: (request: Request) => Promise<Response>;
  } = {},
) {
  const forwarded: Request[] = [];
  const upstream =
    options.upstream ??
    (async () => new Response(JSON.stringify({ id: "p1" }), { status: 200 }));
  const hono = new Hono<{ Variables: AppVariables }>();
  const actor = options.role === "user" ? MEMBER : ADMIN;
  const requireUser = async (
    context: Parameters<Parameters<typeof hono.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    context.set("actor", { ...actor, role: options.role ?? "admin" });
    await next();
  };
  hono.route(
    "/api/admin/sso",
    createSsoWizardRoutes(requireUser, async (request) => {
      forwarded.push(request);
      return upstream(request);
    }),
  );
  return {
    forwarded,
    request: (path: string, init?: RequestInit) =>
      hono.request(`http://orbo.test${path}`, init),
  };
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const SAML = {
  protocol: "saml",
  providerId: "acme-okta",
  domain: "acme.test",
  issuer: "https://acme.okta.com",
  entryPoint: "https://acme.okta.com/app/sso/saml",
  metadata: "<EntityDescriptor/>",
};

const OIDC = {
  protocol: "oidc",
  providerId: "acme-oidc",
  domain: "acme.test",
  issuer: "https://idp.acme.test/",
  clientId: "client",
  clientSecret: "secret",
};

describe("the org SSO wizard route", () => {
  test("refuses a plain member and forwards nothing", async () => {
    const { forwarded, request } = app({ role: "user" });
    const response = await request("/api/admin/sso/register", json(SAML));
    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });

  test("validates the form before calling Better Auth", async () => {
    const { forwarded, request } = app();
    for (const body of [
      {},
      { ...SAML, metadata: "" },
      { ...OIDC, clientSecret: "" },
      { ...SAML, protocol: "unknown" },
      { ...SAML, extra: true },
    ]) {
      expect(
        (await request("/api/admin/sso/register", json(body))).status,
      ).toBe(400);
    }
    expect(forwarded).toHaveLength(0);
  });

  test("forwards the SAML body in Better Auth's shape and answers the contract", async () => {
    const { forwarded, request } = app();
    const response = await request("/api/admin/sso/register", json(SAML));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      registered: true,
      provider: {
        providerId: "acme-okta",
        domain: "acme.test",
        protocol: "saml",
      },
    });
    expect(forwarded).toHaveLength(1);
    expect(new URL(forwarded[0]?.url ?? "").pathname).toBe(
      "/api/auth/sso/register",
    );
    expect(await forwarded[0]?.json()).toEqual({
      providerId: "acme-okta",
      issuer: "https://acme.okta.com",
      domain: "acme.test",
      samlConfig: {
        entryPoint: "https://acme.okta.com/app/sso/saml",
        idpMetadata: { metadata: "<EntityDescriptor/>" },
      },
    });
  });

  test("derives the OIDC discovery endpoint and never echoes the secret", async () => {
    const { forwarded, request } = app();
    const response = await request("/api/admin/sso/register", json(OIDC));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("secret");
    expect(await forwarded[0]?.json()).toEqual({
      providerId: "acme-oidc",
      issuer: "https://idp.acme.test/",
      domain: "acme.test",
      oidcConfig: {
        clientId: "client",
        clientSecret: "secret",
        discoveryEndpoint:
          "https://idp.acme.test/.well-known/openid-configuration",
      },
    });
  });

  test("passes Better Auth's refusal through as a 502 the wizard can show", async () => {
    const { request } = app({
      upstream: async () =>
        new Response(JSON.stringify({ message: "Invalid SAML metadata" }), {
          status: 400,
        }),
    });
    const response = await request("/api/admin/sso/register", json(SAML));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Invalid SAML metadata" });
  });

  test("answers 502 when Better Auth is unreachable", async () => {
    const { request } = app({
      upstream: async () => {
        throw new Error("boom");
      },
    });
    const response = await request("/api/admin/sso/register", json(SAML));
    expect(response.status).toBe(502);
  });

  test("wizardRegisterBody trims a trailing slash from the issuer", () => {
    const body = wizardRegisterBody(OIDC as never) as {
      oidcConfig: { discoveryEndpoint: string };
    };
    expect(body.oidcConfig.discoveryEndpoint).toBe(
      "https://idp.acme.test/.well-known/openid-configuration",
    );
  });
});
