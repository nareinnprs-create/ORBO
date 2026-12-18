# ORBO docs

Start with the root [README](../README.md), then use these references:

- [Architecture](architecture.md): services, ports, browser governance, computers, components, plugins, knowledge, and security boundaries.
- [Configuration](configuration.md): environment variables and tenant package YAML, including the
  `ORBO_INTELLIGENCE_*` contract (legacy `INTELLIGENCE_*` fallback) and the Wave 4 surfaces
  (Spaces/Pages, Finance, Research, Gmail/Calendar connectors, join policy, backup, DSR).
- [Development](development.md): local setup, migrations, ports, and quality checks.
- [Coworkers](coworkers.md): durable Bot profiles, channels, visibility, deletion, and external AG-UI registration.
- [Routines](routines.md): standing instructions a Bot runs on a schedule, the worker that fires them, and who they run as.
- [Automatic Learning](automatic-learning.md): which Bots contribute conversations to a Learning container, and receive its published skills.
- [Parallel research](parallel-research.md): public-web search and extraction through the Parallel Search connector.
- Plugins, one connector per page — what an administrator registers, what each person consents to, and what the failures mean:
  - [Composio](plugins/composio.md): the broker, and so the one page here that is a catalogue of apps rather than a single connector.
  - [Google Drive](plugins/google-drive.md)
  - [Notion](plugins/notion.md)
- [Deployment](deployment.md): the container, what is in the image, minimum sizes, and the platform notes.
- [Rollout](rollout.md): taking a deployment from running to company-wide — access, model gateway, pilot, and the owner decisions; [Employee quickstart](employee-quickstart.md): the one page sent to every employee.
- [Backup and restore](backup-restore.md): `scripts/backup.sh`, rotation, automation, and the `KEY_ENCRYPTION_KEY` policy.
- [Mobile parity](planning/mobile-parity.md): what the Expo shell covers versus the web app.
- [Kubernetes](../deploy/charts/orbo-diya/README.md): the Helm chart, what a cluster needs before it, and the values that differ per cloud.
- [Releasing](releasing.md): how a release is proposed, reviewed and published.
- [Windows desktop signing](windows-signing.md): protected Azure Key Vault signing and verification of the app and NSIS installer.
- [Desktop provider OAuth](../desktop/PROVIDER_OAUTH.md): what a distributor configures to offer Google and xAI sign-in in a desktop build.
- [Desktop telemetry](../desktop/TELEMETRY.md): every event the desktop app sends, and what it carries.

Do not include credential values, customer data, transcripts, or local-only notes in public docs.
