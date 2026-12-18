# Backup and restore

ORBO ships one backup script, `scripts/backup.sh` (D7): a custom-format `pg_dump`, a copy of the
deployment's `.env` beside it, a manifest with sizes and checksums, and rotation of old snapshots.
Nothing schedules it for you — a cron entry or systemd timer on the host is the operator's (see
[Automating backups](#automating-backups)). There is still no backup service in
`deploy/compose/docker-compose.yml`, and the bundled database in the Helm chart says so explicitly:
nothing about that shape gives you backups, failover, or point-in-time recovery.

The design goal, stated in `server/src/db/schema/core.ts`, is that one `pg_dump` restores a
deployment. Attachments live in Postgres rows for exactly this reason: a volume would split the
backup story in two.

## What to back up

1. **PostgreSQL.** This is the deployment: the audit trail, Bot profiles, routines, credentials
   (encrypted), staged attachments, and page snapshots all live here.
   - `deploy/compose/docker-compose.yml`: the `postgres-data` volume at `/var/lib/postgresql/data` (pgvector/pg17
     image, database `orbo`).
   - One-container image with `EMBEDDED_POSTGRES=on`: the volume mounted at the **parent**,
     `/var/lib/postgresql` (named `orbo-data` in the documented commands), not at the data
     directory itself. See [deployment.md](deployment.md#what-is-in-the-image-and-what-is-not).
   - Managed database (RDS, Cloud SQL, Azure Database): use the provider's snapshot tooling plus
     a logical dump. The `vector` extension must exist there; see
     [deployment.md](deployment.md#what-is-in-the-image-and-what-is-not).
2. **Secrets and environment: `.env`.** Without the original `KEY_ENCRYPTION_KEY`, the
   credential vault in the restored database cannot be decrypted. The example key is refused
   in production, and the desktop refuses to start on a missing, invalid, or public saved key
   rather than replacing it — so there is no recovery from a lost key by generating a fresh
   one. Back up the whole file: it also
   holds `BETTER_AUTH_SECRET`, OAuth client secrets, provider API keys, `ORBO_COMPUTER_TOKEN`,
   `SUPERVISOR_TOKEN`, `ORBO_MANAGED_AGENT_TOKEN`, `ORBO_AGENT_TOOL_TOKEN`,
   `WORKER_SHARED_SECRET`, and the Intelligence key. The committed `.env.example` holds only
   development placeholders (the example encryption key is refused in production).
3. **`egress.env` (if it exists) and `.langchain/` (if ChatGPT plan sign-in is used).** Per-Bot
   egress proxies live in `egress.env`, not `.env`, and the signed-in plan's renewable token
   lives under `.langchain/`, which is a read-write bind mount precisely so renewals land back
   on the machine.
4. **Deployment fingerprints.** The release version (root `package.json`) and, for image-based
   deploys, that release's `container-images.json` (digest per service). Digests are what
   [releasing.md](releasing.md#deploying-a-release) tells you to deploy, and they are also what
   lets a restore run the exact images the backup was taken from. Note the compose project /
   `ORBO_COMPUTER_NAMESPACE` too: per-Bot volume names derive from it.

Default starting point (default, change to taste): take the logical `pg_dump`
daily and retain 7 days of dumps. Off-site location, backup encryption, and
recovery objectives are owner decisions:
<!-- OWNER: Confirm the recovery objectives or replace them with the deployment's own; delete this comment and the confirm marker once set. Suggested defaults: RPO ≤ 24 hours (the daily dump above), RTO ≤ 4 hours (restore, migrate, verify), dumps copied off-site encrypted. -->
[OWNER TO CONFIRM: off-site location, backup encryption, RPO, and RTO — suggested defaults:
RPO ≤ 24 hours from the daily dump above, RTO ≤ 4 hours for a restore drill].

## Backing up

### The script

Run `scripts/backup.sh` from the deployment root on the machine that holds `.env`:

```sh
bash scripts/backup.sh                      # into .backups/<UTC timestamp>/ (default keep 14)
bash scripts/backup.sh --out /srv/orbo-backups --keep 30
bash scripts/backup.sh --env /etc/orbo/.env # when .env is not the deployment root's
```

It writes one timestamped directory (`YYYYMMDDTHHMMSSZ`) per run, mode `0700`, files mode `0600`:

| File | What it is |
| ---- | ---------- |
| `orbo.dump` | `pg_dump --format=custom --no-owner --no-privileges` — compressed, selectively restorable, checked by `pg_restore` |
| `env.backup` | the deployment's `.env`, holding `KEY_ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, `DATABASE_URL` and provider secrets |
| `manifest.txt` | creation time, host, byte sizes, and sha256 of both files where `sha256sum`/`shasum` exists |

- **Requirements:** `pg_dump` on `PATH` matching the server's major version, or `ORBO_PG_DUMP`
  naming it. The database URL comes from `DATABASE_URL` in the env file, or
  `ORBO_BACKUP_DATABASE_URL` when set. Secrets are never printed to stdout.
- **Exit codes:** `0` ok; `2` usage or configuration (missing env file, missing `DATABASE_URL`, a
  bad `--keep`); `1` backup failed — a partial snapshot is deleted, nothing is rotated.
- **Rotation:** only timestamp-named directories under `--out` are considered; the newest
  `--keep` (default 14) are kept and older ones are removed. Anything else in that directory is
  left alone. A second run inside the same second refuses rather than overwriting.
- **What it does not copy:** `egress.env`, `.langchain/`, `container-images.json` and the release
  version. Copy those (or the whole deployment root minus `.backups`) to secure storage separately.
- **`KEY_ENCRYPTION_KEY` policy (D7):** the key is not in the database and not in any dump. Lose
  it and every vault credential and registered SSO config in the dump is unreadable; rotate it
  only through the documented re-encrypt path. Keep `env.backup` with the same care as the key
  itself, preferably in a separate offline location from `orbo.dump`. Never commit a backup: one
  taken beside `.env` once carried live keys into a commit (see `tests/clean-checkout.test.ts`).

### Automating backups

`scripts/backup.sh` is deliberately not self-scheduling. Pick one of these on the host (or VM)
that runs the database and holds `.env`:

```sh
# Linux, systemd timer: daily at 02:30 UTC
# /etc/systemd/system/orbo-backup.service
[Unit]
Description=ORBO database backup
[Service]
Type=oneshot
WorkingDirectory=/opt/orbo
ExecStart=/usr/bin/env bash scripts/backup.sh --out /srv/orbo-backups --keep 30
# /etc/systemd/system/orbo-backup.timer
[Unit]
Description=Daily ORBO backup
[Timer]
OnCalendar=*-*-* 02:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
# then: systemctl daemon-reload && systemctl enable --now orbo-backup.timer
```

```cron
# crontab -e (the user that can read the deployment's .env)
30 2 * * * cd /opt/orbo && bash scripts/backup.sh --out /srv/orbo-backups --keep 30 >> /var/log/orbo-backup.log 2>&1
```

- Schedule the backup **before** whatever copies `--out` off-site (or add the copy to the same
  timer/cron line), so the off-site copy always sees a complete timestamped directory.
- A managed database (RDS, Cloud SQL, Azure Database) still gets the provider's snapshots **and**
  this logical dump: the snapshot restores the instance, the dump restores a deployment.
- Check the backup log or the newest `manifest.txt` after the first scheduled run, and restore one
  snapshot as a drill before relying on it.

### By hand

Logical dump against the running database (works for compose, embedded, and managed Postgres):

```sh
pg_dump "postgres://orbo:orbo@localhost:5432/orbo" -Fc -f orbo-backup.dump
```

Copy `.env` (and `egress.env`, `.langchain/` where present) to secure storage separately from
the dump. A backup taken beside `.env` carried live keys into a commit once (see
`tests/clean-checkout.test.ts`): keep secrets out of source control, including backup scripts.

Volume snapshots are a complement, not a substitute: a snapshot of `postgres-data` / `orbo-data`
taken while Postgres is running needs crash recovery on restore, and it captures none of the
files above.

## Restoring

1. Restore `.env` first, and confirm `KEY_ENCRYPTION_KEY` is the original private key. There is
   no recovery from a lost key: vault-encrypted credentials stay unreadable.
2. Provision an empty PostgreSQL with the `vector` extension (pgvector/pg17 image for
   compose/embedded; the administrative role creates the extension once on a managed database).
3. Restore the dump — the file `scripts/backup.sh` wrote (`orbo.dump` in the newest snapshot
   directory), or a hand-made `orbo-backup.dump`:
   ```sh
   pg_restore --no-owner --no-privileges -d "postgres://orbo:orbo@localhost:5432/orbo" .backups/<timestamp>/orbo.dump
   ```
   Check the file against `dump_sha256` in the snapshot's `manifest.txt` first. On a database that
   already has the schema, `--clean --if-exists` drops and recreates the objects; on the empty
   database of step 2 it is not needed.
4. Run migrations for the release being restored (`container-images.json` says which one):
   - From a clone: `bun run --filter server db:migrate`, or `bash scripts/start.sh`, which
     applies existing migrations at start.
   - In the one-container image: `docker run --rm --env-file .env --entrypoint sh orbo -c
     "cd /app/server && bun scripts/migrate.ts"` (the `--entrypoint sh` override is
     load-bearing; without it a second server boots against the unmigrated schema — see
     [deployment.md](deployment.md#migrations)).
5. Start the stack and verify health routes, sign-in, and one Bot turn before handing the
   deployment back.

Restore-drill expectation (default, change to taste): restore the latest dump
to an empty database and verify sign-in plus one Bot turn before you need it
in an incident. Who may run a restore, and the expected recovery time, are
owner decisions:
<!-- OWNER: Confirm who may run a restore and the expected recovery time, or replace them; delete this comment and the confirm marker once set. Suggested defaults: the deployment administrator, RTO ≤ 4 hours, drilled quarterly. -->
[OWNER TO CONFIRM: who may run a restore, and the expected recovery time — suggested defaults:
the deployment administrator, RTO ≤ 4 hours, drill quarterly].

## What is NOT backed up

- **Agent browser profiles** (`agent-profiles` volume): Bot logins. A restore means signing
  Bots in again.
- **Agent workspaces** (`agent-workspace` volume, `/workspace` per Bot): working files, not
  product state. Back these up separately only if an operator decides they matter
  <!-- OWNER: Decide whether this deployment's agent workspaces matter enough to back up, and say so here; delete this comment and the confirm marker once decided. -->
  ([OWNER TO CONFIRM: whether agent workspaces are backed up in this deployment]).
- **SPIRE data and sockets** (`spire-server-data`, `spire-agent-data`, socket volumes):
  workload identities are reissued at start.
- **Images and build artifacts**: re-pulled by digest from the release's
  `container-images.json`.
- **Managed Intelligence threads and memory**: owned by the Intelligence project, not this
  database. The server refuses to start without its Intelligence values.
