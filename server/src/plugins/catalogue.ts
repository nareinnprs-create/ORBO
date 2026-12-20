/**
 * The catalogue of MCP servers this deployment will talk to, and the rule that decides admissibility.
 *
 * First-party only, and the list is frozen in code. A remote MCP server is a piece of somebody
 * else's software that our Bots hand credentials to and take instructions from, so "which servers"
 * is a decision to make once, in review, rather than one to leave to whoever is typing a URL into an
 * admin page at the time. Only servers the vendor themselves maintains are here. A community server
 * that wraps the same API is not equivalent: it is an extra party in the trust path with none of the
 * accountability, and the answer for a vendor without an official server is to wait for one.
 *
 * Every host and path here comes from the vendor's published documentation. They are pinned rather
 * than discovered, because a URL this deployment will hand a credential to is a reviewed source
 * contract.
 *
 * Admissibility is fail-closed and checked against the pinned host, never against what a caller
 * supplied. A URL that does not exactly match a pinned host, or match one anchored per-instance
 * pattern, is refused. This is the control that stops "add an MCP server" from being a request
 * forgery primitive pointed at the deployment's own network.
 */

/**
 * How a server is authenticated, and whose credential does it.
 *
 * The OAuth addresses are pinned here beside the MCP host, for the same reason and with the same
 * rule: they come from the vendor's published documentation and are never taken from a caller.
 * These are where this deployment sends a person's authorization code and receives the refresh
 * token that stands in for their access, so they are a reviewed source contract too.
 */
// The one place browsing and this check agree on: the addresses that hold the deployment's own
// cloud credentials. `target.ts` imports nothing itself, so asking it here adds no dependency.
import type { JobRole } from "../../../shared/user-preferences";
import { isNeverAllowedHostname } from "../computer/target";
// Type-only, so naming the transport here creates no import cycle with the registry that resolves it.
import type { CuratedTransportKind } from "./transport";

export type CatalogueAuth =
  /** Answers without any credential at all. */
  | { kind: "none" }
  /** One token, held by the deployment, used for everybody. */
  | { kind: "deployment-bearer" }
  /**
   * First-party and in-process. There is no credential, because there is nothing to authenticate
   * to: the call runs against this deployment's own tables, as the person whose turn it is.
   */
  | { kind: "builtin" }
  /**
   * The asker's own grant. The deployment registers an OAuth client; each person consents once and
   * the call runs on their token, so the vendor decides what comes back.
   */
  | {
      kind: "user-oauth";
      authorizationUrl: string;
      tokenUrl: string;
      /** Where a disconnect is sent, so revocation happens at the vendor and not just here. */
      revokeUrl: string;
      /**
       * What to ask a person to consent to. Narrow on purpose: a scope granted by everybody who
       * connects and used by nothing is a permission nobody remembers agreeing to. Empty for a
       * vendor whose consent screen itself is the scoping (Notion), where scope strings would
       * assert a control that does not exist.
       */
      scopes: readonly string[];
      /**
       * How the deployment gets its OAuth client. Absent means an administrator registers one at
       * the vendor and pastes it in. `dynamic` means the deployment registers ITSELF (RFC 7591)
       * on first connect — no admin step, no client secret; PKCE carries the proof instead.
       */
      clientRegistration?: "dynamic";
      /** The RFC 7591 endpoint. Pinned https, required when `clientRegistration` is `dynamic`. */
      registrationUrl?: string;
      /**
       * Vendor-specific consent-URL parameters. Google's offline/consent pair lives HERE rather
       * than in `authorizationUrlFor`, so one vendor's requirements are never sent to another —
       * an unknown parameter is a thing a strict vendor may refuse the whole request over.
       */
      authorizationParams?: Readonly<Record<string, string>>;
    };

export type CatalogueEntry = {
  /** Stable slug. Prefixes every tool name, so tools from two servers can never collide. */
  key: string;
  title: string;
  vendor: string;
  summary: string;
  /**
   * The one host this server lives on. Null for a vendor that gives every customer their own
   * hostname, where {@link CatalogueEntry.hostPattern} decides instead.
   */
  host: string | null;
  /**
   * Anchored pattern for a per-instance vendor. Only consulted when `host` is null, and written
   * anchored at both ends so it cannot match a host that merely ends in the vendor's domain.
   */
  hostPattern?: string;
  /** The path the MCP endpoint is served at. Frozen here, never taken from a caller. */
  path: string;
  /**
   * Whose credential this server is reached with.
   *
   * This used to be `needsCredential: boolean`, which said that a credential was required and not
   * whose it was. That is the one thing about a connector worth being unambiguous about: a reader
   * who has to guess guesses the deployment's, and a deployment-wide credential pointed at a
   * per-person system means everybody's question is answered from what one account can see. So the
   * shape names it, and every entry states it.
   *
   * `deployment-bearer` is a token an administrator holds on behalf of everybody. `user-oauth` is
   * the person's own grant, where the deployment holds only the OAuth client and each person
   * consents for themselves. `builtin` is neither: there is nothing to authenticate to, because the
   * call runs in this process against this deployment's own tables as the person whose turn it is.
   */
  auth: CatalogueAuth;
  /**
   * The tools this vendor's server exposes that change something.
   *
   * Kept so the policy can be written about effect rather than about tool names a rule author would
   * have to look up. Known-incomplete for some vendors, which is why {@link classifyTool} treats an
   * unknown tool as a write rather than as a read: a tool the server never advertised, so nothing
   * here could have named it, is safe to over-scrutinize as a write. The opposite direction is the
   * one that matters for this list: a tool the server DOES advertise but that is missing from here
   * classifies as a read unless the vendor itself recorded an effect for it, so for a vendor that
   * records nothing — which is every one here today — an incomplete list is the failure mode rather
   * than a safe default, and this list has to lean over-inclusive.
   *
   * Nothing outside review can shorten it, either. A name this list holds is a write no matter what
   * a vendor recorded for that action, because this list is what a person read and the recorded
   * effect is whatever was last written into an unconstrained column.
   */
  writeTools: readonly string[];
  /**
   * Every tool this server advertises is a write, including whatever the listing recorded.
   *
   * For a server whose tool names cannot be enumerated ahead of review — a local analysis server
   * whose families an operator selects at run time, where the tool list is whatever the process
   * exposes today. The reviewed list above is trusted to narrow what a Bot may do; where nobody
   * could have reviewed the names, nothing may. A tool this flag is set on is never a read, so
   * every call lands in the same governance any write gets: the policy engine, the approval gate
   * and the trail. Optional; absent means the ordinary classifier.
   */
  unknownToolsAreWrites?: boolean;
  /**
   * Which protocol reaches this vendor. Absent means MCP, which is what every entry was.
   *
   * A field rather than an inference, because the answer is not derivable from the host: Google
   * serves Drive over both an MCP endpoint and an ordinary REST API, and which one this deployment
   * uses is a decision about availability and risk rather than a property of the vendor. Naming it
   * here keeps that decision beside the host it applies to, and makes reversing it a one-line diff.
   *
   * NOT EVERY KIND, and the narrowing is the point: see {@link CuratedTransportKind}. The broker's
   * transport is reached from a row's provenance and its url, never from an entry, and an entry
   * naming it resolves to a Composio dial with no app and no brokered gate.
   */
  transport?: CuratedTransportKind;
  docsUrl: string;
  /**
   * Governance note shipped with the entry (G23/G24). Told to every Bot holding a tool on this
   * server and shown on the admin page; the per-server override in `mcp_servers.custom_instructions`
   * is appended after it. Absent for entries whose write list and summary say everything.
   */
  instructions?: string;
  /** Marketplace shelf (G23): what kind of connector this is, for the catalogue's grouping. */
  category?:
    | "search"
    | "productivity"
    | "files"
    | "code"
    | "finance"
    | "people"
    | "communications"
    | "enterprise";
  /** Job roles this connector is recommended for (G23). Absent means generally useful. */
  roles?: readonly JobRole[];
  /**
   * Whether the MCP server signs in the person itself (OAuth 2.1 discovery + dynamic registration
   * at the MCP host, RFC 9728 / RFC 7591) rather than through client credentials registered in
   * `auth`. A hosted OAuth connector needs no client id pasted in; its callback is the ordinary
   * `/api/plugins/oauth/callback`, and the in-flight attempt is tracked in `mcp_oauth_attempts`.
   */
  hostedOAuth?: boolean;
};

/** The job roles the catalogue and onboarding recommend connectors and starter prompts for (G23). */
export type { JobRole };

/**
 * A short list, deliberately.
 *
 * Atlassian, Box, Slack, Salesforce and ServiceNow were here and were removed: each was a reviewed
 * source contract for a vendor nobody had connected, and a screen offering five untried connectors
 * asserts more than this deployment can stand behind. They are in the history if they are wanted
 * back, and re-adding one is a review of that vendor rather than a revert.
 *
 * `deployment-bearer` was dormant after that removal and is live again here: Parallel's API-key
 * entry, REA, GitHub and GitLab each hold one token for the deployment. It also still covers the
 * branch a catalogue entry never reaches: a server an administrator added by URL has no entry at
 * all, and that is the branch it falls into.
 *
 * Routines is the first entry here that is not a remote vendor at all — no host to dial, nothing
 * outside this process to trust. It is in the catalogue anyway, on purpose rather than by oversight:
 * the catalogue is where a deployment decides which Bots may do what, and a Bot that can schedule its
 * own future runs is a capability worth that same deliberate grant, even though there is no vendor on
 * the other end of it.
 */
export const CATALOGUE: readonly CatalogueEntry[] = Object.freeze([
  {
    key: "parallel",
    title: "Parallel Search",
    vendor: "Parallel",
    summary:
      "Public-web search and source extraction. Free anonymous access for light use.",
    host: "https://search.parallel.ai",
    path: "/mcp",
    auth: { kind: "none" },
    writeTools: Object.freeze([]),
    docsUrl: "https://docs.parallel.ai/integrations/mcp/search-mcp",
    category: "search",
    roles: ["researcher", "data", "marketer", "educator", "engineer"] as const,
  },
  {
    key: "parallel-authenticated",
    title: "Parallel Search (API key)",
    vendor: "Parallel",
    summary:
      "Public-web search and extraction using this deployment's Parallel API key.",
    host: "https://search.parallel.ai",
    path: "/mcp",
    auth: { kind: "deployment-bearer" },
    writeTools: Object.freeze([]),
    docsUrl: "https://docs.parallel.ai/integrations/mcp/search-mcp",
    category: "search",
    roles: ["researcher", "data", "marketer", "educator", "engineer"] as const,
  },

  {
    key: "google-drive",
    title: "Google Drive",
    vendor: "Google",
    summary: "Files in the Drive of whoever is asking.",
    /*
     * Google publishes one MCP server per Workspace product, each on its own host: Gmail, Docs,
     * Sheets, Slides, Calendar, Chat and People have their own. Drive is here because it is the one
     * a question about a document needs. Each of the others is a further entry, not a flag on this
     * one, so adding Gmail stays a reviewed decision about Gmail.
     */
    /*
     * The GA REST API, not `drivemcp.googleapis.com`.
     *
     * The MCP server was the original choice and is the better one on paper: vendor-maintained, no
     * Drive-specific code here at all. It is gated behind the Google Workspace Developer Preview
     * Program, and an unenrolled project is refused with `The caller does not have permission` —
     * which describes the project, not the credential, so every check available locally reports a
     * correct setup. Enrolment is a Workspace-account application with a stated turnaround of days.
     *
     * This host has been generally available since 2015. The MCP entry is one line away: set
     * `transport` back to `mcp` and restore the host and path above. Tool names match Google's MCP
     * server exactly, so grants survive the swap in either direction.
     */
    host: "https://www.googleapis.com",
    path: "/drive/v3",
    transport: "google-drive-rest",
    /*
     * The first vendor here that cannot be reached with a token an administrator pastes. Google
     * issues no such token: access is an authorization-code grant belonging to a person. That is
     * not a limitation to work around, it is the property this connector exists for — two people
     * asking the same question should get the answers their own accounts can see.
     */
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revokeUrl: "https://oauth2.googleapis.com/revoke",
      // Read-only, because nothing in this slice writes to anybody's Drive.
      scopes: Object.freeze(["https://www.googleapis.com/auth/drive.readonly"]),
      /*
       * `offline` and `consent` are both load bearing FOR GOOGLE. Without `access_type=offline`
       * Google returns no refresh token; without `prompt=consent` a reconnect returns none either.
       * They are Google parameters, so they live on Google's entry.
       */
      authorizationParams: Object.freeze({
        access_type: "offline",
        prompt: "consent",
      }),
    },
    /*
     * Named writes even though the scope above makes Google refuse them.
     *
     * Belt and braces on purpose. The scope is what stops them; this list is what keeps a boundary
     * written about writes covering them, so widening the scope later cannot quietly turn a write
     * into something the policy engine has never heard of.
     */
    writeTools: Object.freeze(["create_file", "copy_file"]),
    docsUrl:
      "https://developers.google.com/workspace/guides/configure-mcp-servers",
    category: "files",
    roles: ["pm", "designer", "operations", "educator", "marketer"] as const,
  },
  {
    key: "gmail",
    title: "Gmail",
    vendor: "Google",
    summary:
      "Threads, drafts and sending in the Gmail mailbox of whoever is asking.",
    /*
     * The same reviewed decision Drive is: a person's own grant, the GA REST API rather than the
     * preview-gated Workspace MCP server, and tool names this deployment's write list names.
     * Threads are read; drafts and sending write, and every one of those tools is listed below so a
     * boundary written about writes covers them even though Google also enforces the scopes.
     */
    host: "https://gmail.googleapis.com",
    path: "/gmail/v1",
    transport: "google-gmail-rest",
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revokeUrl: "https://oauth2.googleapis.com/revoke",
      // `gmail.send` also permits drafting and reading sent mail, so the three tools below are
      // covered by two scopes rather than asking for `gmail.compose` as well.
      scopes: Object.freeze([
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
      ]),
      authorizationParams: Object.freeze({
        access_type: "offline",
        prompt: "consent",
      }),
    },
    writeTools: Object.freeze([
      "create_draft",
      "update_draft",
      "send_draft",
      "send_message",
      "reply_message",
      "forward_message",
    ]),
    docsUrl: "https://developers.google.com/workspace/gmail/api/reference/rest",
    category: "communications",
    roles: ["operations", "marketer", "pm"] as const,
    instructions:
      "Sending, replying and forwarding leave as the signed-in person from their own mailbox. Quote the message being replied to or forwarded so the recipient can follow the thread, and never send to an address the person did not name.",
  },
  {
    key: "calendar",
    title: "Google Calendar",
    vendor: "Google",
    summary:
      "Calendars and events of whoever is asking, with event create, update and delete.",
    /*
     * Same shape as Gmail: the person's own grant against the GA Calendar API. `calendar.events`
     * covers reading and writing events on every calendar the account can edit; the event CRUD
     * tools are all named as writes below so the approval gate and the policy engine see them as
     * writes before Google is ever asked.
     */
    host: "https://www.googleapis.com",
    path: "/calendar/v3",
    transport: "google-calendar-rest",
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revokeUrl: "https://oauth2.googleapis.com/revoke",
      // `calendar.events` also covers reading the calendar list, so the second read-only scope is
      // not asked for.
      scopes: Object.freeze([
        "https://www.googleapis.com/auth/calendar.events",
      ]),
      authorizationParams: Object.freeze({
        access_type: "offline",
        prompt: "consent",
      }),
    },
    writeTools: Object.freeze(["create_event", "update_event", "delete_event"]),
    docsUrl:
      "https://developers.google.com/workspace/calendar/api/v3/reference",
    category: "productivity",
    roles: ["pm", "operations", "marketer", "educator"] as const,
  },
  {
    key: "notion",
    title: "Notion",
    vendor: "Notion",
    summary: "Pages and databases of whoever is asking.",
    /*
     * The hosted MCP server Notion runs, on the default MCP transport — the first entry to use
     * it. Drive's REST adapter is a workaround for a preview-gated vendor; Notion's server is
     * generally available, so this entry is the shape the catalogue was designed for.
     */
    host: "https://mcp.notion.com",
    path: "/mcp",
    auth: {
      kind: "user-oauth",
      // From https://mcp.notion.com/.well-known/oauth-authorization-server, verified live.
      authorizationUrl: "https://mcp.notion.com/authorize",
      tokenUrl: "https://mcp.notion.com/token",
      // Notion's published revocation_endpoint IS its token endpoint — not a copy-paste mistake.
      revokeUrl: "https://mcp.notion.com/token",
      /*
       * Notion has no scope strings and no read-only scope: access is per-page, chosen on the
       * consent screen. `writeTools` below plus the action policy are the ENTIRE write barrier —
       * there is no vendor-side scope backing them up.
       */
      scopes: Object.freeze([]),
      clientRegistration: "dynamic",
      registrationUrl: "https://mcp.notion.com/register",
    },
    hostedOAuth: true,
    category: "productivity",
    roles: ["pm", "designer", "operations", "researcher", "educator"] as const,
    /*
     * The writing tools as the hosted server advertises them today. The hosted server advertises
     * its tools, so a name here that does not match an advertised tool is not the risk — an
     * advertised tool that is missing from this list is: {@link classifyTool} reads an unlisted
     * but advertised name as a read, never as a write. Notion's MCP listing carries no per-action
     * effect, so this list is the only thing that can say otherwise and nothing backstops it. That
     * makes under-inclusion the failure mode, so this list has to lean over-inclusive rather than
     * minimal, and reconciling it against the live tool list on the first Refresh tools is
     * required, not cosmetic.
     */
    writeTools: Object.freeze([
      "notion-convert-page-to-skill",
      "notion-create-attachment",
      "notion-create-comment",
      "notion-create-database",
      "notion-create-file-upload",
      "notion-create-folder",
      "notion-create-pages",
      "notion-create-view",
      "notion-duplicate-page",
      "notion-move-pages",
      "notion-update-data-source",
      "notion-update-folder",
      "notion-update-page",
      "notion-update-view",
    ]),
    docsUrl: "https://developers.notion.com/guides/mcp/build-mcp-client",
  },
  {
    key: "github",
    title: "GitHub",
    vendor: "GitHub",
    summary:
      "Repositories, issues, pull requests, gists, Actions runs and notifications of the token's owner.",
    /*
     * GitHub publishes the remote MCP server on the Copilot API host — NOT `api.github.com`, which
     * is the ordinary REST API and the host a reasonable guess would name. The endpoint also serves
     * narrowed variants (`/x/{toolset}` paths, a `/readonly` suffix, the `X-MCP-Readonly` header);
     * none are pinned, because narrowing what a Bot may call is done by writeTools below, where a
     * person reviewed it, rather than by asking the vendor to serve a different tool list. The
     * trailing slash is part of the vendor's published URL, not a typo.
     */
    host: "https://api.githubcopilot.com",
    path: "/mcp/",
    /*
     * The token path, not the OAuth one. GitHub documents both; the PAT is what an administrator
     * holding a token for the deployment's own automation already has, and the server honours
     * whichever scopes it carries — so the write barrier below is what governs the writes, and a
     * broad token cannot make anything here read-only that this list calls a write.
     */
    auth: { kind: "deployment-bearer" },
    /*
     * Every mutating tool the vendor's published list names — `*_write` suffixes and the mutating
     * verbs GitHub's own naming leaves unsuffixed. Lean over-inclusive per the doctrine on
     * writeTools above: an advertised tool missing from here would classify as a read, so
     * reconciling this list against the live listing on the first Refresh tools is required.
     */
    writeTools: Object.freeze([
      "actions_run_trigger",
      "add_comment_to_pending_review",
      "add_issue_comment",
      "add_reply_to_pull_request_comment",
      "assign_copilot_to_issue",
      "assign_copilot_to_issue_with_intent",
      "create_branch",
      "create_gist",
      "create_or_update_file",
      "create_pull_request",
      "create_pull_request_with_copilot",
      "create_repository",
      "create_repository_ruleset",
      "custom_properties_write",
      "delete_file",
      "delete_repository",
      "dismiss_notification",
      "discussion_comment_write",
      "fork_repository",
      "issue_write",
      "label_write",
      "mark_all_notifications_read",
      "manage_notification_subscription",
      "manage_repository_notification_subscription",
      "merge_pull_request",
      "projects_write",
      "pull_request_review_write",
      "push_files",
      "request_copilot_review",
      "star_repository",
      "sub_issue_write",
      "unstar_repository",
      "update_gist",
      "update_issue_comment",
      "update_pull_request",
      "update_pull_request_branch",
    ]),
    docsUrl:
      "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server",
    category: "code",
    roles: ["engineer"] as const,
    instructions:
      "Repository writes are limited to the deployment's repo allowlist (G26). Reviews and merges wait for the person's approval; never force-push or merge without an explicit request.",
  },
  {
    key: "gitlab",
    title: "GitLab",
    vendor: "GitLab",
    summary:
      "Projects, issues, merge requests, pipelines and work items of the token's owner.",
    /*
     * gitlab.com only. The vendor documents self-managed instances at <gitlab.example.com>, and a
     * host per customer means a pattern rather than a pin — the shape REA takes below, and putting
     * a self-managed instance in is a review of what a token aimed at an instance this deployment
     * does not operate may reach, not an edit. The endpoint also honours a tool-name-prefix header
     * ORBO deliberately does not send, so tool names arrive bare and are classified against this
     * list as written.
     */
    host: "https://gitlab.com",
    path: "/api/v4/mcp",
    /*
     * Only a fine-grained PAT (MCP tool resource, Execute permission) works here: legacy PATs —
     * and project and group tokens — cannot carry the `mcp` scope and are refused with 403
     * `insufficient_scope` however broad their `api` scope. A wrong token therefore fails at the
     * vendor loudly rather than connecting half-capable, which is the direction to be wrong in.
     */
    auth: { kind: "deployment-bearer" },
    /*
     * The mutating tools of the vendor's published list; its reads are named `get_*`, `list_*` and
     * `search_*`, and nothing here calls one a write. Same doctrine as every entry: reconcile
     * against the live listing on the first Refresh tools.
     */
    writeTools: Object.freeze([
      "add_branch",
      "add_commit",
      "attach_scan_profile",
      "link_work_items",
      "save_merge_request",
      "save_merge_request_review",
      "save_note",
      "save_pipeline",
      "save_project",
      "save_vulnerability",
      "save_work_item",
      "send_duo_session_input",
      "start_duo_session",
    ]),
    docsUrl: "https://docs.gitlab.com/user/model_context_protocol/mcp_server/",
    category: "code",
    roles: ["engineer"] as const,
    instructions:
      "Projects outside the deployment's repo allowlist are refused on write (G26). Merge requests and pipelines are writes and wait for approval.",
  },
  {
    key: "routines",
    title: "Routines",
    vendor: "ORBO",
    summary:
      "Standing instructions a Bot runs on a schedule, as whoever scheduled them.",
    /*
     * First-party and in-process: no host to dial, no credential to hold. In the catalogue anyway,
     * because the catalogue is where a deployment decides WHICH Bots may do WHAT — and scheduling
     * future work is a capability an administrator should grant as deliberately as a vendor.
     */
    host: "builtin://routines",
    path: "/",
    transport: "builtin-routines",
    auth: Object.freeze({ kind: "builtin" }),
    writeTools: Object.freeze([
      "create_routine",
      "update_routine",
      "delete_routine",
      "create_trigger",
      "pause_trigger",
      "resume_trigger",
      "delete_trigger",
    ]),
    docsUrl:
      "https://github.com/nareinnprs-create/ORBO/blob/main/docs/routines.md",
    category: "productivity",
    roles: ["operations", "pm", "marketer"] as const,
  },
  {
    key: "rea",
    title: "REA Agents",
    vendor: "REA",
    summary:
      "Binary and app reverse-engineering reads: pseudocode, ASAR/JS analysis, version diffs, evidence bundles. Runs locally, restricted to read-safe tool families.",
    /*
     * A DEPLOYMENT-LOCAL SERVER, ON LOOPBACK, AND WHY THAT IS NOT THE CUSTOM-URL HOLE. Everything
     * else here dials a vendor over https; this entry dials the deployment's own machine, because
     * the REA MCP server is a local process (`npx -y rea-agents@<pin> mcp`, stdio) that an operator
     * fronts with any stdio-to-StreamableHTTP bridge and a bearer token it enforces. The host is
     * therefore pinned to loopback by the anchored pattern below and to nothing else: an address
     * that merely ends in the right numbers, or the same service on another host, is refused, on
     * exactly the argument the custom-URL rules make. Plain http is accepted ONLY on loopback,
     * where the traffic does not leave the machine; the bearer token is still required, because
     * anything on the box that can reach the port could otherwise drive the analysis tools.
     *
     * WHAT IT CAN DO, AND WHAT KEEPS THAT SAFE. REA's read-safe families — session, native,
     * artifact, application, enhanced — answer pseudocode, ASAR/JS inspection, version diffs and
     * evidence bundles. Its other families (frida, adb, browser, electron, javascript-runtime) are
     * side-effectful: they inject into processes, drive devices and execute code. The deployment
     * runs the server with `REA_MCP_TOOL_FAMILIES` naming only the read-safe families, and the
     * server-side cap `REA_MCP_MAX_RESPONSE_BYTES` bounds each answer. That is the FIRST half of
     * the boundary. The second half is here: `unknownToolsAreWrites` below makes every tool this
     * server advertises a write, whatever its name and whatever the listing claims, because we
     * cannot enumerate a third-party tool list ahead of review and a tool we cannot name is a tool
     * we cannot vouch for as a read. A misconfigured REA that starts advertising side-effectful
     * families therefore lands in the approvals gateway instead of walking through as reads.
     * Ghidra/Hopper/IDA are the operator's own external tools, invoked by REA where installed —
     * see docs/rea-integration.md for the platform matrix and the sandbox warning.
     */
    host: null,
    hostPattern: "^http://127\\.0\\.0\\.1:\\d{4,5}$",
    path: "/mcp",
    transport: "mcp",
    auth: { kind: "deployment-bearer" },
    writeTools: Object.freeze([]),
    docsUrl:
      "https://github.com/nareinnprs-create/ORBO/blob/main/docs/rea-integration.md",
    unknownToolsAreWrites: true,
    category: "code",
    roles: ["engineer"] as const,
  },

  /*
   * ENTERPRISE CONNECTORS (G23). Each is the vendor's own hosted MCP server or REST API, pinned
   * here so the catalogue — not a pasted URL — decides what an administrator can add. Governance
   * is the ordinary one: grants per Bot, the policy engine, the approval gate for writes, the audit
   * trail, and the write lists below (lean over-inclusive, reconciled on the first Refresh tools).
   */

  {
    key: "workday",
    title: "Workday",
    vendor: "Workday",
    summary:
      "Workers, org structure, time off and HR records through a Workday-hosted MCP endpoint.",
    /*
     * Every Workday tenant has its own host (`<tenant>.workday.com` or a regional equivalent), so
     * the pattern is per-instance and anchored; plain https only, never a private address (the
     * custom-URL rules in `customUrlRefusal` are not applied here, so the pattern excludes the
     * usual internal names).
     */
    host: null,
    hostPattern:
      "^https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.(?:wd\\d\\.)?(?:myworkday|workday)\\.com$",
    path: "/mcp/v1",
    auth: { kind: "deployment-bearer" },
    writeTools: Object.freeze([
      "create_worker",
      "update_worker",
      "terminate_worker",
      "request_time_off",
      "approve_time_off",
      "submit_business_process",
      "update_compensation",
      "assign_position",
      "create_job_requisition",
    ]),
    docsUrl: "https://community.workday.com/",
    category: "enterprise",
    roles: ["operations", "pm"] as const,
    instructions:
      "HR records are sensitive: read what the question needs, and never repeat compensation, national identifiers or health data in a reply unless the person asked for exactly that. Changes to a worker record wait for approval.",
  },
  {
    key: "quickbooks",
    title: "QuickBooks Online",
    vendor: "Intuit",
    summary:
      "Customers, invoices, bills, payments and reports in the QuickBooks Online company.",
    /*
     * Intuit's QuickBooks Online MCP server (github.com/intuit/quickbooks-online-mcp-server) is a
     * local process; an operator fronts it on loopback like REA, and the loopback pattern is the
     * same one REA pins. The API key is the server's own bearer.
     */
    host: null,
    hostPattern: "^http://127\\.0\\.0\\.1:\\d{4,5}$",
    path: "/mcp",
    auth: { kind: "deployment-bearer" },
    writeTools: Object.freeze([
      "create_invoice",
      "update_invoice",
      "delete_invoice",
      "send_invoice",
      "create_payment",
      "create_bill",
      "update_bill",
      "create_customer",
      "update_customer",
      "create_expense",
      "create_journal_entry",
      "void_invoice",
      "refund_payment",
    ]),
    docsUrl: "https://github.com/intuit/quickbooks-online-mcp-server",
    category: "finance",
    roles: ["operations", "data"] as const,
    instructions:
      "Accounting writes are real money: invoices, payments, refunds and journal entries always wait for the person's approval. Report amounts in the company's currency and never round without saying so.",
  },
  {
    key: "zoho-books",
    title: "Zoho Books",
    vendor: "Zoho",
    summary:
      "Invoices, bills, expenses and contacts in a Zoho Books organisation (Zoho's hosted MCP).",
    /*
     * Zoho serves one host per region: `claude-zohobooks.zohomcp.com` (US) and
     * `claude-zohobooks.zohomcp.eu` (EU), with `in`, `com.au`, `jp` siblings. The pattern admits
     * only those regional hosts on https.
     */
    host: null,
    hostPattern:
      "^https://claude-zohobooks\\.zohomcp\\.(?:com|eu|in|com\\.au|jp)$",
    path: "/mcp/message",
    /*
     * No client registration: Zoho issues client ids only through its API console, so an
     * administrator pastes a client id/secret for this deployment (the ordinary user-oauth setup).
     * The authorization and token endpoints are Zoho's accounts server for the `.com` region; an EU
     * organisation needs its regional host, which is a review edit here rather than a caller field.
     */
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://accounts.zoho.com/oauth/v2/auth",
      tokenUrl: "https://accounts.zoho.com/oauth/v2/token",
      revokeUrl: "https://accounts.zoho.com/oauth/v2/token/revoke",
      scopes: Object.freeze(["ZohoBooks.fullaccess.all"]),
    },
    writeTools: Object.freeze([
      "create_invoice",
      "update_invoice",
      "delete_invoice",
      "send_invoice",
      "create_bill",
      "update_bill",
      "create_expense",
      "create_contact",
      "update_contact",
      "create_payment",
      "record_payment",
      "void_invoice",
    ]),
    docsUrl: "https://www.zoho.com/books/help/mcp/zoho-books-mcp.html",
    category: "finance",
    roles: ["operations", "data"] as const,
    instructions:
      "Invoices, payments and contacts are the organisation's books. Writes wait for approval; never delete an invoice or record a payment the person did not ask for.",
  },
  {
    key: "zoho-crm",
    title: "Zoho CRM",
    vendor: "Zoho",
    summary:
      "Leads, contacts, deals and modules in a Zoho CRM organisation (Zoho's hosted MCP).",
    host: null,
    hostPattern:
      "^https://claude-zohocrm\\.zohomcp\\.(?:com|eu|in|com\\.au|jp)$",
    path: "/mcp/message",
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://accounts.zoho.com/oauth/v2/auth",
      tokenUrl: "https://accounts.zoho.com/oauth/v2/token",
      revokeUrl: "https://accounts.zoho.com/oauth/v2/token/revoke",
      scopes: Object.freeze(["ZohoCRM.modules.ALL"]),
    },
    writeTools: Object.freeze([
      "create_record",
      "update_record",
      "delete_record",
      "upsert_record",
      "create_lead",
      "convert_lead",
      "update_deal_stage",
      "create_contact",
      "update_contact",
      "create_note",
      "send_email",
    ]),
    docsUrl: "https://www.zoho.com/crm/help/mcp/zoho-crm-mcp.html",
    category: "enterprise",
    roles: ["marketer", "operations", "pm"] as const,
    instructions:
      "CRM records belong to the organisation's pipeline. Bulk edits, deletes and stage changes wait for approval.",
  },
  {
    key: "sharepoint",
    title: "SharePoint",
    vendor: "Microsoft",
    summary:
      "Sites, document libraries and lists in the Microsoft 365 tenant (SharePoint REST).",
    /*
     * Microsoft's SharePoint remote MCP is served from the tenant's own SharePoint host and reached
     * with a deployment-held Entra token. The per-instance pattern is the tenant hostname on
     * `sharepoint.com`; plain https only.
     */
    host: null,
    hostPattern:
      "^https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.sharepoint\\.com$",
    path: "/_api/mcp",
    auth: { kind: "deployment-bearer" },
    writeTools: Object.freeze([
      "create_file",
      "upload_file",
      "update_file",
      "delete_file",
      "create_item",
      "update_item",
      "delete_item",
      "create_list_item",
      "update_list_item",
      "delete_list_item",
      "share_file",
    ]),
    docsUrl:
      "https://learn.microsoft.com/microsoft-365-copilot/extensibility/overview-mcp",
    category: "files",
    roles: ["operations", "pm", "engineer"] as const,
    instructions:
      "SharePoint sites can be visible to a whole organisation. Uploading or changing a file publishes it to everyone with site access; say which site and library before writing.",
  },
  {
    key: "zoom",
    title: "Zoom",
    vendor: "Zoom",
    summary:
      "Meetings, transcripts, recordings and team chat through Zoom's hosted MCP server.",
    /*
     * Zoom's official remote MCP server, one regional gateway per account: `mcp.zoom.us`,
     * `mcp-us.zoom.us`, `mcp-eu.zoom.us`, `mcp-au.zoom.us`, `mcp-ca.zoom.us`, `mcp-in.zoom.us`,
     * `mcp-sg.zoom.us`, `mcp-sa.zoom.us` (developers.zoom.us/docs/mcp).
     */
    host: null,
    hostPattern: "^https://mcp(?:-[a-z]{2})?\\.zoom\\.us$",
    path: "/mcp/zoom/streamable",
    /*
     * Zoom has no RFC 7591 endpoint; the Zoom App Marketplace issues client credentials for a
     * General App, so an administrator registers them through the ordinary user-oauth setup. The
     * granular scopes are the MCP-specific ones from developers.zoom.us/docs/mcp.
     */
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://zoom.us/oauth/authorize",
      tokenUrl: "https://zoom.us/oauth/token",
      revokeUrl: "https://zoom.us/oauth/revoke",
      scopes: Object.freeze([
        "meeting:read",
        "meeting:write",
        "recording:read",
        "team_chat:read",
        "team_chat:write",
      ]),
    },
    writeTools: Object.freeze([
      "create_meeting",
      "update_meeting",
      "delete_meeting",
      "schedule_meeting",
      "cancel_meeting",
      "send_chat_message",
      "post_message",
    ]),
    docsUrl: "https://developers.zoom.us/docs/mcp/",
    category: "communications",
    roles: ["pm", "marketer", "operations", "educator"] as const,
    instructions:
      "Recordings and transcripts are other people's speech. Quote them with the meeting title and date; scheduling or cancelling a meeting waits for approval.",
  },
  {
    key: "whatsapp-business",
    title: "WhatsApp Business",
    vendor: "Meta",
    summary:
      "WhatsApp Business Platform: numbers, message templates, webhooks and sending (Meta's hosted MCP, beta).",
    /*
     * Meta's WhatsApp Business Tools MCP, announced September 2026 and in beta:
     * https://mcp.facebook.com/whatsapp_business_tools. OAuth is through a Meta developer account.
     */
    host: "https://mcp.facebook.com",
    path: "/whatsapp_business_tools",
    /*
     * Meta has no RFC 7591 endpoint; a Meta developer app supplies the client credentials (the
     * ordinary user-oauth setup). The three permissions are the ones Meta's consent screen asks
     * for: business_management, whatsapp_business_management, whatsapp_business_messaging.
     */
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://www.facebook.com/v19.0/dialog/oauth",
      tokenUrl: "https://graph.facebook.com/v19.0/oauth/access_token",
      revokeUrl: "https://graph.facebook.com/v19.0/me/permissions",
      scopes: Object.freeze([
        "business_management",
        "whatsapp_business_management",
        "whatsapp_business_messaging",
      ]),
    },
    writeTools: Object.freeze([
      "whatsapp_biz_send_message",
      "whatsapp_biz_create_template",
      "whatsapp_biz_update_template",
      "whatsapp_biz_delete_template",
      "whatsapp_biz_register_phone_number",
      "whatsapp_biz_create_webhook",
      "whatsapp_biz_update_webhook",
      "whatsapp_biz_delete_webhook",
    ]),
    docsUrl: "https://developers.facebook.com/docs/whatsapp/cloud-api",
    category: "communications",
    roles: ["operations", "marketer"] as const,
    instructions:
      "WhatsApp Business messages reach customers on their phones and are subject to template rules. Send only to numbers the person named; the approval gate applies to every message.",
  },
]);

const BY_KEY = new Map(CATALOGUE.map((entry) => [entry.key, entry]));

/** Compiled once from the frozen source strings above. Never from anything a caller supplied. */
const PATTERNS = new Map(
  CATALOGUE.filter((entry) => entry.hostPattern !== undefined).map((entry) => [
    entry.key,
    new RegExp(entry.hostPattern as string),
  ]),
);

/**
 * Which kind of credential this entry's server record may be pointed at, or null when it takes none
 * from the caller.
 *
 * Beside the entry rather than at the call site, because it is a property of the vendor's auth and
 * not of the request. `deployment-bearer` is the only kind that means "one token this deployment
 * holds for this server", which is what `mcp` names in the vault. A `user-oauth` server is answered
 * with the asker's own grant and its OAuth client is registered through its own call, which mints
 * the credential itself, so an id offered when the server is added is never the right one whatever
 * kind it names. A server needing no credential takes none.
 */
export function serverCredentialKind(entry: CatalogueEntry): "mcp" | null {
  return entry.auth.kind === "deployment-bearer" ? "mcp" : null;
}

export function catalogueEntry(key: string): CatalogueEntry | null {
  return BY_KEY.get(key) ?? null;
}

/**
 * Is this host one this entry is allowed to be pointed at?
 *
 * Compares the RAW host string, case-sensitively, and returns false for anything it does not
 * positively recognise. Every branch that cannot prove admissibility returns false rather than
 * falling through, because the failure mode of the opposite arrangement is a deployment reaching an
 * address nobody chose.
 */
export function hostAdmissible(entry: CatalogueEntry, host: string): boolean {
  if (entry.host !== null) return entry.host === host;
  const pattern = PATTERNS.get(entry.key);
  if (!pattern) return false;
  if (!pattern.test(host)) return false;
  // A pattern-admitted host must also be one a browser or server should ever dial: no private
  // names, no credentials in the authority, no port other than the loopback entries'. The
  // per-instance enterprise patterns are anchored to the vendor's domain, and this is the second
  // lock: a tenant hostname shaped like an internal name is refused even if a pattern were loose.
  try {
    const url = new URL(host);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") return false;
    if (url.username || url.password) return false;
    if (url.port && url.hostname !== "127.0.0.1") return false;
    const name = url.hostname;
    if (
      name === "localhost" ||
      name.endsWith(".internal") ||
      name.endsWith(".local") ||
      name.endsWith(".localdomain") ||
      name.endsWith(".svc")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The URL this server is reached at, or null if the request is not admissible.
 *
 * `instanceHost` is only consulted for a per-instance vendor, and only after the pattern accepts it.
 * The path is always the catalogue's, never the caller's, so an admissible host cannot reach some
 * other endpoint on the same machine.
 */
export function resolveServerUrl(
  key: string,
  instanceHost?: string,
): { url: string; entry: CatalogueEntry } | null {
  const entry = catalogueEntry(key);
  if (!entry) return null;

  const host = entry.host ?? instanceHost ?? null;
  if (host === null) return null;
  if (!hostAdmissible(entry, host)) return null;

  // The path is joined rather than concatenated blindly so a root path does not produce a double
  // slash, which some servers treat as a different route.
  const path = entry.path === "/" ? "" : entry.path;
  return { url: `${host}${path}`, entry };
}

/**
 * What this tool does, in the only two categories a policy author cares about.
 *
 * A RECORDED EFFECT MAY NARROW WHAT A BOT MAY DO AND MAY NEVER WIDEN IT. That is the criterion the
 * order below is built from, and it is why the reviewed write list is consulted FIRST. Both sources
 * are trusted to make an action a write; only the reviewed one is trusted to make an action a read
 * where the other says write. `writeTools` was read by a person before it shipped. A recorded effect
 * arrives from a vendor listing into a plain `text` column with no check constraint, so it is
 * whatever was last written there, by a refresh or by a hand on a psql prompt. A value in that column
 * therefore cannot take an action off the reviewed list.
 *
 * THREE SOURCES, CONSULTED IN THIS ORDER. Whether the server advertised the name at all: it did not,
 * the name came from a model and the answer is write, and nothing later overrides that. Then the
 * reviewed write list, which settles a name it holds as a write. Then what the vendor recorded, where
 * exactly `read` is a read and every other value it holds — a recorded write, an unrecognised label,
 * a different case, the empty string — is a write. Where the column holds nothing at all the reviewed
 * list finishes the job: an advertised name it declines to call a write is a read.
 *
 * Unknown counts as a write throughout. A server with no catalogue entry behind it is a write unless
 * the vendor recorded a read for that action — there is no reviewed list to consult, so an unlabelled
 * action of theirs has nothing saying it is safe.
 *
 * So there are two ways to earn a read, and both require somebody to have said so. Either the vendor
 * labelled the action a read and no reviewed list contradicts them, or the server advertised it and a
 * reviewed list declined to call it a write. Guessing permissively is recoverable only in those two
 * cases; everywhere else the answer is a write.
 */
export function classifyTool(
  entry: CatalogueEntry | null,
  toolName: string,
  advertised: boolean,
  /**
   * What the vendor said about this action when it was listed, or null when nothing did.
   *
   * Consulted AFTER the entry's write list, so it can only agree with review or add to it. It is the
   * only source that can exist for a broker's catalogue — Composio labels every one of Gmail's
   * sixty-three actions, and no reviewed list here could keep pace with several hundred apps that
   * change weekly — so where review said nothing it is the whole answer.
   *
   * PRESENCE, NOT TRUTHINESS, is what makes it consulted, and only the exact string `read` produces a
   * read. A recorded write, an unrecognised value, a different case and the EMPTY STRING are all
   * writes: the empty string is a value the column holds rather than a silence, and reading it as
   * "nothing was recorded" would send an advertised action no reviewed list names down the read
   * branch. Null and undefined are the column saying nothing, and fall through to the reviewed list.
   * So a column somebody typed into by hand, or a label a vendor adds later that this code has never
   * heard of, cannot widen what a Bot may do unasked.
   */
  recorded?: string | null,
): "read" | "write" {
  // A name the server never listed came from a model, and nothing reviewed says it only reads —
  // checked first, so neither later source can rescue a name that was never advertised.
  if (!advertised) return "write";
  // An entry that vouches for no tool as a read: every advertised name is a write, before the
  // recorded column is consulted, because that column may only ever narrow what a Bot may do and
  // never widen it. See `unknownToolsAreWrites` on the entry for when review can say this.
  if (entry?.unknownToolsAreWrites) return "write";
  // The reviewed list outranks the column, and only in this direction: a name a person reviewed as a
  // write stays a write whatever the listing recorded about it.
  if (entry?.writeTools.includes(toolName)) return "write";
  // Anything the column holds settles the rest. `typeof` rather than truthiness so the empty string
  // is treated as the value it is instead of as an absence of one.
  if (typeof recorded === "string")
    return recorded === "read" ? "read" : "write";
  // A server an administrator added by URL has no reviewed tool catalogue behind it, so nothing here
  // can say a tool of theirs only reads. Everything it offers is a write.
  if (!entry) return "write";
  // Advertised, not on the reviewed write list, and nothing recorded. Two sources had the chance to
  // call it a write and neither did.
  return "read";
}

/**
 * Words that make a parameter name a credential, wherever they appear in it.
 *
 * A containment test rather than a list of exact names, because the exact-name version of this rule
 * refused `?token=` and accepted `?auth_token=`, `?api_token=`, `?session_token=` and every other
 * spelling one word away. An operator has no way to know which of those the check happens to hold,
 * so a rule that only refuses the names somebody thought of reads as a guard while behaving like a
 * gap.
 *
 * Not shared with `sensitiveKeys` in `audit.ts`: that module reaches the database and this function
 * deliberately imports nothing that does. The two also want different contents, since audit redacts
 * `content`, `prompt` and `result`, which are payload field names and mean nothing here.
 */
const CREDENTIAL_WORDS = [
  "token",
  "secret",
  "password",
  "passwd",
  "credential",
  "signature",
  "bearer",
];

/**
 * Names that are a credential on their own but are too short to contain safely.
 *
 * `sig` is the reason this list is separate from the one above: "design" contains it. These are
 * compared whole, so an ordinary word carrying the same three letters is left alone.
 */
const CREDENTIAL_NAMES = new Set([
  "auth",
  "authorization",
  "pass",
  "pwd",
  "sig",
]);

/**
 * Does this parameter name say it holds a credential?
 *
 * Names are compared with their separators dropped, so `api_key`, `apiKey` and `x-api-key` are one
 * question rather than three. A name ending in "key" is a credential and a name merely containing it
 * is not, which is what keeps `keyword` and `monkey` apart; "author" is likewise not "auth".
 *
 * It over-refuses in one direction on purpose. A parameter this rule misreads costs an operator a
 * rename, and one it misses is written to an append-only audit row that cannot be deleted.
 */
function readsAsCredential(name: string): boolean {
  const normalized = name.replaceAll(/[^a-zA-Z0-9]/g, "").toLowerCase();
  if (CREDENTIAL_NAMES.has(normalized) || normalized.endsWith("key")) {
    return true;
  }
  return CREDENTIAL_WORDS.some((word) => normalized.includes(word));
}

/**
 * Is this a URL an administrator may point the deployment at?
 *
 * A curated entry is reviewed in code; this is the other path, and it needs its own floor because
 * "add an MCP server" is otherwise a request-forgery primitive aimed at whatever the server can
 * reach: cloud metadata endpoints, databases on the same network, admin panels bound to localhost.
 * The rules are deliberately blunt.
 *
 * HTTPS only, because the credential is a bearer token and plaintext is not negotiable.
 * No address literals, localhost or internal suffixes, because those point at the deployment rather
 * than a vendor service.
 *
 * This is static URL validation: it checks the literal host string and scheme before storage. DNS
 * resolution and per-request network policy are separate deployment controls.
 */
export function customUrlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "That is not a URL.";
  }

  if (url.protocol !== "https:") {
    return "An MCP server must be reached over https.";
  }

  // Userinfo is not part of the host, so none of the host rules below would look at it, and what is
  // typed here is stored verbatim: addCustomServer writes the string into mcp_servers.url and into
  // the configuration.changed audit payload, whose redaction keys on the field name rather than the
  // value. A secret written this way would sit in the trail in clear text. The refusal deliberately
  // does not echo the URL back.
  if (url.username || url.password) {
    return "Put the credential in the token field rather than in the address.";
  }

  /*
   * The query is the other half of the same hole, and the fragment is the half after that.
   *
   * No host rule below reads either one, and both are stored and audited with the rest of the
   * string, so a token written here is as durable and as readable as one written into the userinfo.
   * The fragment never reaches the server at all, which is why it is not a request-forgery concern
   * and is still a disclosure one: what this rule is about is where the string ends up, not where
   * the request goes.
   *
   * The test is on the parameter name rather than on the presence of a query, because vendors
   * legitimately route and version with parameters. A floor that refused every one of them would be
   * one an operator works around rather than with, and an ordinary `#section` is left alone for the
   * same reason.
   */
  const hash = url.hash.replace(/^#/, "");
  const marker = hash.indexOf("?");
  const fragment =
    marker === -1 ? [hash] : [hash.slice(0, marker), hash.slice(marker + 1)];
  const named = [
    ...url.searchParams.keys(),
    ...fragment.flatMap((part) => [...new URLSearchParams(part).keys()]),
  ];
  if (named.some(readsAsCredential)) {
    return "Put the credential in the token field rather than in the address.";
  }

  // A trailing dot is the root-anchored spelling of the same name and resolves to the same place, so
  // they are stripped here rather than added to each comparison below. Without it "localhost."
  // misses the equality test, "vault.internal." misses the suffix tests, and "database." picks up
  // the dot that the single-label test keys on, so the fully qualified form of every name this
  // function refuses walks straight through it.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");

  // Bracketed IPv6 arrives with the brackets already stripped by URL, so the colon test catches it.
  if (host.includes(":") || /^[0-9.]+$/.test(host)) {
    return "Give a hostname rather than an IP address.";
  }
  /*
   * The cloud metadata endpoint, by name rather than by luck.
   *
   * `metadata.goog` is Google's own short alias for it, published beside `metadata.google.internal`,
   * and it carries a dot and none of the suffixes below, so it read as an ordinary vendor name. The
   * long spelling was refused only incidentally, by the `.internal` test.
   *
   * Asked of the list browsing already uses rather than a second copy here. That list holds the
   * aliases somebody has already had to think about, including the ones Alibaba and ECS answer on,
   * and a new alias added there should not have to be remembered here as well.
   */
  if (isNeverAllowedHostname(host)) {
    return "That address holds this deployment's own cloud credentials.";
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "That address is local to the deployment.";
  }
  if (
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    // How a Kubernetes service is addressed from inside the cluster. It carries dots and none of
    // the suffixes above, so without this it reads as an ordinary vendor name.
    host.endsWith(".svc") ||
    !host.includes(".")
  ) {
    return "That address is not reachable from outside this network.";
  }

  return null;
}
