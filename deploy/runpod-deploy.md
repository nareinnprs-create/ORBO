# ORBO RunPod deploy state — 2026-11-13

UNTRACKED. Never commit (contains no secrets, but is session state, not repo docs).

## Pod
- pod name: `orbo-live`
- pod id: `9ka4ltb1ln19br` (REPLACED — see note) / current: `gmrsfonzkruyng` (REPLACED) / current: see PENDING
  - Original pod `djelbl5jvbo7oa` (SECURE, machine 52izyrj03ple) would not restart: its pinned host
    had no free vCPU ("There are not enough free vcpu…"), later no free memory. Two stop/start cycles
    + 40 min of retries never scheduled it. Recreated with identical spec instead (disk was empty —
    no deployment had ever run on it).
- spec: ubuntu:24.04, SECURE/COMMUNITY cloud, 8 vCPU / 16 GB (vcpuCount 8 → RAM derives 2×vCPU),
  containerDisk 30 GB, volume 0 GB, ports `3001/http` + `22/tcp`, env PUBLIC_KEY=<orbo_live.pub>,
  supportPublicIp true, $0.24/hr while RUNNING.
- create body: POST https://rest.runpod.io/v1/pods — `computeType:"CPU"`, `vcpuCount:8`,
  `cpuFlavorIds:["cpu3c"]` (+ `cpuFlavorPriority:"availability"` if widening flavors),
  `ports:["3001/http","22/tcp"]`, `containerDiskInGb:30`, `volumeInGb:0`, `cloudType:"SECURE"`,
  `supportPublicIp:true`, `env:{PUBLIC_KEY:...}`. NOTE: `cpuFlavorIds` WITHOUT
  `cpuFlavorPriority:"custom"`/small vcpuCount produced a 21 vCPU/41 GB $0.89/hr pod once —
  always verify `vcpuCount`, `memoryInGb`, `costPerHr` in the create response and delete if wrong.
- ssh: `ssh -i C:\Users\manag\.ssh\orbo_live -p <port> -o StrictHostKeyChecking=no root@<ip>`
  (port = the `22/tcp` entry in runtime.ports; on CPU pods with a public IP it is usually 22)

## Container
- name `orbo`, image `orbo:live` (built on the pod from the clone), port map `127.0.0.1:3001:3001`,
  volume `orbo-data:/var/lib/postgresql` (PARENT dir — the repo's docs/deployment.md explicitly
  forbids mounting `/var/lib/postgresql/data`: ext4 volumes arrive with lost+found and initdb
  refuses; postgres-init.sh also fails the boot on purpose if mounted at /data).

## Env file /opt/ORBO/.env.live (chmod 600) — NAMES only, values generated on the pod
- EMBEDDED_POSTGRES=on
- ORBO_SERVER_HOST=0.0.0.0
- PORT=3001, SERVER_PORT=3001
- KEY_ENCRYPTION_KEY = fresh `openssl rand -base64 32`
- BETTER_AUTH_SECRET = fresh random ≥32 chars
- BETTER_AUTH_URL=https://orbo.opraiz.com
- TRUSTED_ORIGINS=https://orbo.opraiz.com,https://www.orbo.opraiz.com
- INITIAL_ADMIN_EMAILS=devops@opraiz.com
- GOOGLE_OAUTH_CLIENT_ID=<placeholder> + GOOGLE_OAUTH_CLIENT_SECRET=<placeholder>
  (NODE_ENV=production in the image refuses ORBO_SINGLE_USER and refuses to boot with no provider;
  server/src/config.ts requires: one provider + BETTER_AUTH_SECRET + BETTER_AUTH_URL +
  INITIAL_ADMIN_EMAILS. Dummy Google pair satisfies boot; per-user sign-in fails until the owner
  registers a real OAuth client — expected, and gated by Cloudflare Access.)
- INTELLIGENCE_API_URL=https://api.intelligence.copilotkit.ai
- INTELLIGENCE_GATEWAY_WS_URL=wss://realtime.intelligence.copilotkit.ai
- INTELLIGENCE_API_KEY=cpk-local-development-placeholder
- SUPERVISOR_TOKEN / ORBO_COMPUTER_TOKEN / WORKER_SHARED_SECRET / ORBO_AGENT_TOOL_TOKEN /
  ORBO_MANAGED_AGENT_TOKEN = fresh randoms ≥29 chars
- DO NOT set DATABASE_URL (s6 postgres-init injects it with the generated scram password), and
  DO NOT set ORBO_SINGLE_USER / ORBO_AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS (both refuse in production).

## Cloudflare
- zone opraiz.com d6ac919d80a67cb4bb47b63aee69e2c9, account 4e15812ef9050c3973a906ff4dbc386a
- zone plan: FREE — no Advanced Certificate Manager, no custom-cert upload via API.
- tunnel: `orbo-live` id dc4724a5-9775-4421-9c2f-fef9438352f3, config_src=cloudflare (remote-managed)
- ingress (PUT …/cfd_tunnel/{id}/configurations): www.orbo.opraiz.com → http://localhost:3001,
  orbo.opraiz.com → http://localhost:3001, catch-all 404
- tunnel token: via POST …/cfd_tunnel/{id}/token (GET returns 1089 Method Not Allowed)
- run on pod: `cloudflared tunnel run --token <token>` under nohup + cron @reboot keepalive
- DNS (both proxied, CNAME → dc4724a5-9775-4421-9c2f-fef9438352f3.cfargotunnel.com):
  - www.orbo.opraiz.com id da356429bb98b4480f60f8d279e64414
  - orbo.opraiz.com id 7c08b1e40b4aa0d224123937985cae81
- CERT COVERAGE GAP: zone Universal SSL covers opraiz.com + ONE label (*.opraiz.com). TLS on
  www.orbo.opraiz.com FAILS the handshake (two labels, no cert; Free plan cannot add one).
  orbo.opraiz.com TLS WORKS and answered 530/1033 (tunnel not connected) pre-launch — correct.
  Owner fix for www: buy Advanced Certificate Manager (~$10/mo) or Total TLS on the zone, then
  www resolves + serves. Until then the working production URL is https://orbo.opraiz.com.
- ENV ADJUSTMENT: BETTER_AUTH_URL=https://orbo.opraiz.com (reachable today);
  TRUSTED_ORIGINS=https://orbo.opraiz.com,https://www.orbo.opraiz.com (both accepted; www becomes
  usable the moment a cert exists).
- Bot Fight Mode: fight_mode=true + browser_check=on in the zone. python-urllib clients got 1010
  (blocked); curl passed. May 1010-block non-browser API clients after launch — owner decision to
  disable BFM or exempt; NOT touched by the deploy (reversible dashboard toggle).
- Access: NOT CONFIGURED — account has Zero Trust Access disabled ("access.api.error.not_enabled");
  the API token cannot onboard it (code 10405 on /access/organization). Owner must click
  "Enable Access" once in the Zero Trust dashboard, then create: app type self_hosted for
  orbo.opraiz.com (and later www.orbo.opraiz.com), policy decision allow, include email
  devops@opraiz.com, One-time PIN.

## Update procedure
1. ssh in; `cd /opt/ORBO && git fetch origin wave-1-2 && git checkout <green sha>`
2. `nohup docker build -t orbo:live . > /opt/ORBO/build.log 2>&1 &` (25–40 min; poll `tail build.log`)
3. `docker rm -f orbo`; `docker run -d --name orbo --env-file /opt/ORBO/.env.live -p 127.0.0.1:3001:3001 -v orbo-data:/var/lib/postgresql orbo:live`
4. `curl -s http://127.0.0.1:3001/health` inside the pod → `{"status":"ok"}`

## Teardown
- pod: DELETE https://rest.runpod.io/v1/pods/<pod-id>
- tunnel: DELETE https://api.cloudflare.com/client/v4/accounts/4e15812ef9050c3973a906ff4dbc386a/cfd_tunnel/dc4724a5-9775-4421-9c2f-fef9438352f3
- DNS: DELETE the two CNAME records in zone d6ac919d80a67cb4bb47b63aee69e2c9
- Access app (if later created): DELETE …/access/apps/<id>

## Cost
- one orbo-live pod RUNNING ≈ $0.24/hr ≈ **$175/mo** if left running 24/7; $0 while EXITED.
- failed/EXITED create attempts deleted; mis-sized 21-vCPU pod deleted within a minute.

## PENDING (fill in when done)
- final pod id / publicIp / ssh port: __
- DNS record ids: __
- verification outputs: __
