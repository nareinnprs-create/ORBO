# Cloudflare infra — zone opraiz.com

Zone `d6ac919d80a67cb4bb47b63aee69e2c9` · account `4e15812ef9050c3973a906ff4dbc386a` (Devops@opraiz.com) · plan **Free Website**
Token: account-owned (`cfat_…`), active — verify endpoint for it is `/accounts/{id}/tokens/verify`, not `/user/tokens/verify`.

## ORBO infra setup — 2026-11-13

### Done
| Item | Name / Value | ID |
|---|---|---|
| R2 bucket | `orbo-artifacts` (location APAC, jurisdiction default) | — |
| R2 custom domain | `dl.orbo.opraiz.com` → CNAME `public.r2.dev` (proxied), ssl=active, ownership=active | DNS rec `e93486c4be7f2fad548c07faecd681c5` |
| R2 object | `latest.json` = `{"product":"ORBO","version":"0.1.6","notes":"placeholder - updater wiring pending"}` (etag `3a04555f55321628208498a5904ecaf8`) | — |
| Cache rule (phase `http_request_cache_settings`, entrypoint `7b789de5410f4e56ae6740cd2345cec9` v2) | `(http.host eq "dl.orbo.opraiz.com")` → cache everything, edge TTL respect origin, browser TTL 3600 | `d9de410f384c437c87822bfbae07ed23` |
| TXT record | `_security.txt.opraiz.com` TXT `https://opraiz.com/.well-known/security.txt` (ttl 3600) | `66437b717e30dbee96e46788b3a1ce87` |

Verified: `https://dl.orbo.opraiz.com/latest.json` → **HTTP 200**, correct body, `Cache-Control: max-age=3600`, `cf-cache-status: MISS` (first hit).

### Already in place (no change made)
- **Bot Fight Mode: `fight_mode: true`** was already on before this run (also `enable_js: true`). No PUT needed.
- Rate-limit phase entrypoint `b4264ffe33db4f44bbd4ee7566d4e30f` (v1) contains a pre-existing rule: "Login brute-force guard: 3 POSTs per 10s per IP" (`72bb11d347274ed893b2acba7f002702`) — left untouched.

### Blocked — needs plan/user decision
1. **WAF rate limit for `www.orbo.opraiz.com/api/` (300 req/min per IP, block/429)** — API error `50001: exceeded the maximum number of rules in the phase http_ratelimit: 2 out of 1`. Free plan allows **1** rate-limit rule and it is already used by the login brute-force guard. Needs: **Pro plan upgrade** (10 rate-limit rules) or a user decision to repurpose/merge the existing free rule. The intended rule (not created): `(http.host eq "www.orbo.opraiz.com" and starts_with(http.request.uri.path, "/api/"))` → block, 300 req / 60s, per `cf.colo.id`+`ip.src`, mitigation_timeout 600.
2. **Email Routing enable** — API error `2008: Non-Cloudflare MX records exist`. Apex MX is Zoho (`mx.zoho.com` 10, `mx2.zoho.com` 20, `mx3.zoho.com` 50; IDs `83d7c193d062545561a1f802d569852c`, `bae1b3557b2ca8ec313bb22320fc2bc1`, `36c53a2e4465f61daf30974410d5a8ef`) and apex SPF TXT is `v=spf1 include:zohomail.com ~all` (`a60919d0e8bd3ee5b3a79bf8fc09c537`). Per instructions the existing MX/SPF were **not** overwritten. Enabling requires replacing them with Cloudflare Email Routing records (`route1/2/3.mx.cloudflare.net` prio 73/93/30 + SPF `v=spf1 include:_spf.mx.cloudflare.net ~all`) — that breaks Zoho mail delivery; user decision required.
3. **Forwarding rules** (support@ / security@ → devops@opraiz.com) — API error `2054: Destination address is not verified`. Destination address **created**: `devops@opraiz.com`, ID `ca38c0f4a2154a668b8b654552ea4140`, status unverified; verification email sent.

### Pending user actions
- **devops@opraiz.com**: click the destination-address verification link, then recreate the two rules (literal matcher to support@opraiz.com / security@opraiz.com → forward devops@opraiz.com). Note rules stay inert until MX is switched (blocked item 2).
- Decide: Zoho vs Cloudflare Email Routing MX at apex (item 2 above).
- Decide: Pro plan upgrade or repurpose the one free rate-limit rule (item 1 above).
- Rotate this API token (it was passed through chat/session logs).
- Registrar transfer (GoDaddy → Cloudflare): manual, user-only.
- Serve `/.well-known/security.txt` from the marketing site (the TXT pointer is live).

### Scope notes
- No missing-token-scope errors were hit: token has zone DNS/WAF/settings edit + R2 account scope (bucket create + object upload via `PUT /accounts/{id}/r2/buckets/orbo-artifacts/objects/latest.json` worked). All blockers above are plan/state limits, not permissions.
- Out of scope per concurrent-agent warning (www/orbo apex DNS, Access apps, tunnel): untouched.

### Desktop updater run — 2026-11-14
Objects uploaded to `orbo-artifacts` via the same `PUT /accounts/{id}/r2/buckets/orbo-artifacts/objects/{key}` method: `ORBO_0.1.0_x64_en-US.msi` (signed, 6.7 MB), `ORBO_0.1.0_x64_en-US.msi.sig`, and `latest.json` **replaced** (was placeholder 0.1.6 → now real updater manifest, version 0.1.0, etag changed). Verified 200 + parse + artifact 200; zone cache purge for `latest.json` URL verified working (POST purge_cache, files). Keys + full state: `deploy/desktop-updater.md` (untracked).

### Concurrency note
`dl.orbo.opraiz.com` CNAME above belongs to ORBO artifacts (this run). Records for `www.orbo.opraiz.com` / `orbo.opraiz.com`, tunnels, and Access apps are owned by the other agent — do not delete/modify them.

## PRE-STAGED 2026-11-14 (Cloudflare only — RunPod untouched)

### Exists and verified (re-checked this date, no changes made)
| Item | State | ID |
|---|---|---|
| Tunnel `orbo-live` | status `inactive` (expected — pod not running), config_src `cloudflare` (remote-managed), 0 connections | `dc4724a5-9775-4421-9c2f-fef9438352f3` |
| Tunnel ingress (v1, source cloudflare) | `www.orbo.opraiz.com` → `http://localhost:3001`; `orbo.opraiz.com` → `http://localhost:3001`; catch-all `http_status:404`; warp-routing off | version 1, created 2026-11-13 |
| DNS `orbo.opraiz.com` | CNAME → `dc4724a5-….cfargotunnel.com`, proxied=true, ttl auto | `7c08b1e40b4aa0d224123937985cae81` |
| DNS `www.orbo.opraiz.com` | CNAME → same target, proxied=true, ttl auto | `da356429bb98b4480f60f8d279e64414` |

Right now both hostnames return the Cloudflare tunnel error page (1033 / 530) until the pod runs — expected.

### Access — STILL BLOCKED at product level (nothing could be created)
- `GET/PUT /accounts/{acct}/access/organizations` and zone `GET /access/apps` all return
  `9999 access.api.error.not_enabled` ("visit the dashboard and click Enable Access"). This is a
  product gate, NOT a token-permission error; no API call can onboard Zero Trust. Verified again
  2026-11-14 — owner still hasn't clicked.
- Owner one-time step: Zero Trust dashboard → Enable Access (pick team name / auth domain, e.g.
  `opraiz.cloudflareaccess.com`). One-time PIN is on by default after enablement; no IdP setup needed.
- Then (~2 min, resume session can run it): zone app via
  `POST /zones/d6ac919d80a67cb4bb47b63aee69e2c9/access/apps`:
  ```json
  {"name":"ORBO gate","type":"self_hosted","domain":"orbo.opraiz.com",
   "self_hosted_domains":[{"domain":"orbo.opraiz.com","path":"/"},
                          {"domain":"www.orbo.opraiz.com","path":"/"}],
   "session_duration":"24h","enabled":true,
   "policies":[{"name":"Allow devops","decision":"allow","precedence":1,
                "include":[{"email":{"email":"devops@opraiz.com"}}]}]}
  ```
  (One-time PIN is the default login method; org has no other IdPs connected so OTP is the only
  method shown. Policy include-list stays editable later — add owner emails by updating the policy.)
- No service tokens, per instructions.

### Resume sequence (≈15 min total)
1. RunPod: start pod → ssh in (per runpod-deploy.md).
2. On pod: get tunnel token `POST /accounts/4e15…/cfd_tunnel/dc4724a5-…/token` (GET returns 1089) →
   `nohup cloudflared tunnel run --token <token> &` + cron @reboot keepalive (per runpod-deploy.md).
3. Verify tunnel status flips to `connected` (GET cfd_tunnel shows active connections).
4. Verify `https://orbo.opraiz.com` stops 530/1033 and serves the app — behind the OTP wall only
   after the owner enables Access; until then the app is exposed at orbo.opraiz.com, so Access
   enablement is the FIRST owner action at resume.
5. www.orbo.opraiz.com still fails TLS handshake (two labels, Free-plan Universal SSL) — cert gap
   unchanged; only orbo.opraiz.com is usable until ACM/Total TLS is bought.

### Still-pending owner actions (unchanged + new)
- Click **Enable Access** in Zero Trust (blocks the whole Access step above).
- devops@opraiz.com destination verify → then recreate support@/security@ forward rules.
- Decide: Zoho vs Cloudflare Email Routing MX at apex.
- Decide: WAF — Pro plan or repurpose the single free rate-limit rule.
- Decide: www cert — Advanced Certificate Manager (~$10/mo) or Total TLS (or stay apex-only).
- Rotate this API token (exposed in session logs).
