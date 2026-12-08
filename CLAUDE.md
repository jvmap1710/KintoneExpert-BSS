@AGENTS.md

## Claude Code host notes

- AGENTS.md and `skills/` are the shared source of truth for Codex and Claude Code; these notes only map host-specific wording.
- Skills: KE skills are exposed as project skills under `.claude/skills/`; each one loads the full `skills/<name>/SKILL.md`. Where KE text says `$skill-name` (Codex mention syntax), invoke the skill with that name.
- MCP: servers come from `.mcp.json` (kintone, playwright, chrome-devtools). Where KE text says "trust/reload Codex" or "reopen/restart", the Claude Code equivalent is: approve the project MCP servers when prompted, check status with `/mcp`, and restart the session if a server is missing. A listed server alone is not MCP PASS (same rule as AGENTS.md). The Kit's browser MCP is the project server `playwright` (`mcp__playwright__*`); a failing host plugin that is also named Playwright (e.g. `plugin:playwright:playwright`) is unrelated to the Kit.
- Approvals: Codex `default_tools_approval_mode = "writes"` corresponds to Claude Code's per-tool permission prompts. Tool exposure or an allowed permission never grants write, deployment, test-data or deletion approval; AGENTS.md approval gates still apply.
- State: `.codex/ke-*` files (preferences, active project, manifest, backups) are the Kit's shared state directory for both hosts; read/write them the same way under Claude Code.
- Tool restrictions: `enabled_tools`/`disabled_tools` rules in AGENTS.md apply to Codex config; in Claude Code the equivalent user restrictions are permission deny rules / disabled MCP servers. Respect them the same way and never bypass them via REST, browser or shell.
