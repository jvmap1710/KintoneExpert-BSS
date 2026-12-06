# Host compatibility (Codex and Claude Code)

The KE Kit runs unchanged on two hosts. Rules in `AGENTS.md` and skills are
host-neutral; this table maps the host-specific mechanics.

| Topic | OpenAI Codex | Claude Code |
| --- | --- | --- |
| MCP config file | `.codex/config.toml` | `.mcp.json` |
| Skill registration | `[[skills.config]]` entries | `.claude/skills/` adapters that load `skills/<name>/SKILL.md` |
| Mention a skill | `$ke-xxx` | Invoke the skill by name |
| Load MCP after setup | Trust the project, then reload Codex once | Approve the project MCP servers, check `/mcp`, restart the session |
| Write approval | `default_tools_approval_mode = "writes"` | Per-tool permission prompts |
| User tool restrictions | `enabled_tools` / `disabled_tools` | Permission deny rules / disabled MCP servers |
| Shared state | `.codex/ke-*` | `.codex/ke-*` (same directory, used by both hosts) |
| Readiness check (`doctor`) | `node scripts/ke-readiness.mjs` | `node scripts/ke-readiness.mjs` (same command) |
| Production profiles + guard hooks (1.1.0) | Not supported: no PreToolUse hook enforcement, use test profiles only | Supported (`scripts/hooks/ke-guard.mjs`) |
| Live eval | `node scripts/eval-agent-live.mjs --confirm-live` (`codex exec`) | `node scripts/eval-agent-live.mjs --host claude --confirm-live` |

## Rules that apply on both hosts

- Codex trust: Codex loads the project `.codex/config.toml` (MCP servers) only
  when the project is **trusted**, and `codex exec` has no trust step. Open the
  install directory in the interactive Codex app or CLI, trust it, then check
  `/mcp`. MCP on the Codex app is not yet verified live in this release.
- Codex sandbox network: the Kit's REST helpers need network access to the
  tenant, and Codex's default sandbox has network off. Codex will ask to run the
  command outside the sandbox; the user approves it, still under the Kit's
  approval rules. Do not recommend enabling network access by default, and do
  not change the `.codex/config.toml` defaults to work around it.

- If the kintone MCP server shows `CONNECTION_CLOSED` or a failed status
  (Claude Code only shows that text when the launcher refuses to start), run
  `node scripts/ke-readiness.mjs` and report its reason. The launcher also writes
  the secret-free refusal reason to `.tmp/ke-mcp-start-error.txt`, which readiness
  prints when recent. Do not make the launcher or config silently strip
  `NODE_TLS_REJECT_UNAUTHORIZED`; fix the variable at its reported source and
  fully restart the host app.

- Channel priority is the same in both hosts: MCP, then official REST via the
  Kit's guarded helpers, then Playwright (AGENTS.md "Channel priority").
- Browser work (tier 3) uses only the project `playwright` MCP server declared in
  `.mcp.json` (Codex: `.codex/config.toml`), which starts KE's isolated-session
  launcher `platform/ke-browser-mcp/scripts/launch-playwright.mjs`. A host or
  plugin may also expose its own Playwright server (for example
  `mcp__plugin_playwright_playwright__*` or a built-in browser pane); do not use
  it for KE evidence or flows, because it bypasses KE's isolated profile,
  project/role binding and evidence rules. If the project `playwright` server is
  not loaded, report browser work blocked and ask for the host's load/restart
  step instead of switching servers.

- Host write approval (Codex `writes` mode or Claude Code permission prompts)
  is a host safeguard only. It is never tenant authorization: every write
  still needs current user approval for its exact operation, target, and data
  scope, with separate gates for deployment, deletion, and synthetic test data.
- User tool restrictions (Codex `enabled_tools`/`disabled_tools`, Claude Code
  deny rules or disabled MCP servers) must be respected. Never bypass them
  through REST, browser/UI, or shell. A restriction is not an upstream
  capability gap and is not App/account authorization.
- `--enable-all-tools` only concerns KE-managed Codex tool filters. Review
  `upgrade --dry-run --enable-all-tools` first and pass it only with the
  user's explicit choice; `--force` alone does not override those filters. It
  does not override host-level rules. See
  `first-use-and-routing.md`.
- A server configured for exposure is not proof it is loaded in the active
  session. Plan one consolidated host load/restart step after installation,
  dependencies, MCP config, and local credentials are ready; do not request
  stage-driven reloads or claim the agent can hot-load tools.
- If the server is missing, report MCP blocked and ask only for the host's
  load/restart step from the table above.
