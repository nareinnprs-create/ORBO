# ORBO rollout (IT + administrator)

How to take an ORBO deployment from "the stack is running" to "the whole company is using it".
For install, network allowlist, mirrors and the offline bundle, see
[it-deployment.md](it-deployment.md); for the full environment reference, see
[configuration.md](configuration.md).

A rollout is five stages. Each one ends in something you can check, so a problem is found before
the next stage multiplies it.

| Stage | Who | Ends when |
| ----- | --- | --------- |
| 1. Deploy and pin | IT | `/health` is green and the stack comes back after a restart |
| 2. Configure access | Administrator + IT | a pilot user signs in through the org's IdP and nobody else can |
| 3. Pick the model | Administrator | built-in Bots answer through the chosen provider or internal gateway |
| 4. Pilot | Administrator + pilot group | the pilot has run real work for a week, audit reviewed |
| 5. Open to the company | Administrator | everyone is onboarded, the employee quickstart sent, backups proven |

## 1. Deploy and pin

1. Install and start per [it-deployment.md](it-deployment.md) §1. The first launch needs the
   network rows in §2.1 of that document; later launches do not.
2. In `.env`, set the two keys a deployment cannot safely start without:
   - `KEY_ENCRYPTION_KEY` — `openssl rand -base64 32`. Production refuses the example placeholder.
     There is no recovery from a lost key: the credential vault stays unreadable.
   - `BETTER_AUTH_SECRET` — `openssl rand -base64 32`, at least 32 characters.
3. **Remove `ORBO_SINGLE_USER=true`** from a corporate deployment. Left in place, every visitor is
   an administrator and there is no sign-in. It is the desktop's single-owner default, not the
   company mode.
4. Set the addresses:
   - `BETTER_AUTH_URL` — where OAuth callbacks return, e.g. `https://orbo.internal:3001`.
   - `TRUSTED_ORIGINS` — where the app is served from, e.g. `https://orbo.internal:3010`.
   - `PORT` and `SERVER_PORT` must agree when both are set.
5. Pin the release: keep `ORBO_RELEASES_API_URL` pointing at a release JSON that names the version
   you validated. The runtime images are digest-pinned by `container-images.json`; a newer release
   advertised upstream does not move them until you press **Install**.
6. Check: `curl https://orbo.internal:3001/health` answers, the app loads, and a restart brings
   the same version back.

The stack's services and ports are in [architecture.md](architecture.md). If routines must run on
a host or VM (not Kubernetes), install the worker service from [ops-worker.md](ops-worker.md) —
without it routines simply never fire.

## 2. Configure access

1. **Identity provider (D3 — the owner picks one at rollout).** Register ONE of Google, Microsoft
   (Entra) or Okta in the provider's developer console and put its client id/secret in `.env`:
   - `MICROSOFT_OAUTH_TENANT_ID` must be the Entra **directory GUID**, never `common` — `common`
     admits personal Microsoft accounts.
   - Redirect URI is `${BETTER_AUTH_URL}/api/auth/callback/<provider>`; the exact value per
     provider is listed beside each key in `.env.example`.
2. **Enterprise SSO (SAML or OpenID Connect)** is registered at runtime on **Admin → Identity
   providers**, not in `.env`. Once a provider is registered, turn on **Require SSO** on
   **Admin → Enterprise controls → Sign-in** if every sign-in must go through it. Social sign-in
   stays available to `INITIAL_ADMIN_EMAILS` as a break-glass way in, and every such sign-in is
   audited.
3. **Administrators.** `INITIAL_ADMIN_EMAILS` is the only thing that grants the administrator
   role by configuration; it is re-read on every sign-in. Everybody else is made an administrator
   on **Admin → People** (the switch on their row). An address named in `INITIAL_ADMIN_EMAILS`
   cannot be demoted on that screen — by design.
4. **Who may join.**
   - Set `SIGNIN_ALLOWED_EMAIL_DOMAINS` to the company's domains (comma-separated, exact match, no
     wildcards). Addresses outside the list are refused and the refusal is audited
     (`session.refused`).
   - If the directory is Okta, Entra or another SCIM source, set `SCIM_BEARER_TOKEN` and hand the
     directory the base URL and token shown on **Admin → Enterprise controls → SCIM
     provisioning**. Deprovisioning in the directory ends sessions, deny-lists the address, retires
     connector credentials and stops the person's computers.
   - There is no open sign-up: somebody gets in only through a configured provider, an identity
     provider, or SCIM. **Admin → Enterprise controls → Who may join** shows the domain list in
     force and whether teammates may publish Bots to the team (`teamBots` capability).
5. **Check:** a pilot user signs in through the IdP; an address outside the allowed domains is
   refused; an administrator not named in `INITIAL_ADMIN_EMAILS` sees **Admin**.

## 3. Pick the model (D9 — internal gateway)

ORBO ships no default model. Bots answer through the deployment's model provider, configured in
the deployment's environment, never by a user in the wizard.

- **Direct provider:** set the provider's key (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`; the
  provider is chosen with `BOT_PROVIDER` or by the built-in model's prefix) and let built-in Bots
  call the public API.
- **Internal model gateway:** point the provider's base URL at your gateway —
  `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` — and restart. Built-in Bots then send
  provider-shaped requests to the gateway; keys and routing stay on the gateway's side.
- **Check:** **Admin → Enterprise controls → Models → Internal model gateway** shows whether a
  gateway is configured and its URL, and **Check gateway** sends a reachability probe (no
  credential) and reports the latency and HTTP status. Any HTTP answer proves the gateway is up,
  even a 401 — keys are the gateway's business.
- **Optional limits:** **Admin → Enterprise controls** can restrict the models members may pick
  (`modelAllowlist`) and record per-model usage for cost review (`Model usage`). For a hosted
  Intelligence runtime, point its endpoint at your gateway the same way (see
  [configuration.md](configuration.md)).

## 4. Pilot

Run one team (5–15 people, at least one administrator) for a week before the company-wide open.

1. **Boundaries first.** Review **Admin → Boundaries** and the per-Bot access pages so the pilot's
   Bots can reach only what they need. The organization's network policy is on **Admin →
   Enterprise controls → Network**; group policies override it unless locked.
2. **Approvals.** Decide which tools need a person's approval (**Admin → Approvals** for the
   organization's rules, a Bot's own page for its rules). Approvals that nobody answers stall the
   Bot; the person who owns the rule owns the answer.
3. **Credentials.** Put shared credentials in **Admin → Credentials** (write-only, encrypted,
   redacted); each person connects their own accounts under **Settings → Connected accounts**.
4. **Watch the trail.** Review **Admin → Audit** daily during the pilot: filter by **Blocked** and
   **Did not happen**, narrow by date and by the person who started it, and export CSV for the
   weekly review. Every refusal names the rule that refused.
5. **Prove backup and restore.** Take a backup with `scripts/backup.sh` (see
   [backup-restore.md](backup-restore.md)) and restore the latest dump to an empty database once
   during the pilot — before you need it in an incident.
6. **Exit criteria:** the pilot has run real work for a week; the audit review found no surprises;
   the restore drill passed; the administrator can answer "who can join, and what can a Bot
   reach?" from the screens above.

## 5. Open to the company

1. Send every employee [employee-quickstart.md](employee-quickstart.md) — sign in, the wizard, the
   three rules of the deployment, and where to get help.
2. Tell people which Bots are theirs to use: the Bots page lists the team's published Bots; a Bot
   its owner publishes to the whole team or to named people and groups is pinned or shared there.
   Each chat with a shared Bot is private to the person having it.
3. Tell people who their administrator is: the internal support address is the built-in support
   path (D6 — no public issue tracker default).
4. Keep backups running on a schedule and the restore drill quarterly (or per the owner's recovery
   objectives in [backup-restore.md](backup-restore.md)).

## Decisions the owner must make (do not invent)

- **IdP choice (D3):** Google, Microsoft Entra or Okta — or enterprise SSO only.
- **Model gateway:** direct provider or internal gateway, and which provider.
- **Recovery objectives:** off-site location, backup encryption, RPO and RTO
  ([backup-restore.md](backup-restore.md)).
- **Mobile distribution (D10):** mobile is parked; web and desktop ship first.
- **Localization (i18n):** the product is English-only until the owner explicitly decides otherwise.

## Pointers

- [employee-quickstart.md](employee-quickstart.md) — what to send every employee
- [it-deployment.md](it-deployment.md) — installers, network allowlist, mirrors, offline bundle
- [configuration.md](configuration.md) — every environment key
- [backup-restore.md](backup-restore.md) — what to back up, how to restore
- [ops-worker.md](ops-worker.md) — routine worker on a host or VM
- [support.md](support.md) — the support path
