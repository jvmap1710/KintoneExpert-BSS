# Kintone migration, dev continuation and production release

Read for Space/App cloning, cross-tenant migration, continuation on a cloned dev
environment, release back to production, or recovery. This is an execution
contract, not a claim that KE provides a one-click clone/synchronization tool.
Follow AGENTS.md and the existing capability, channel and project-state rules.

## Ownership and intake

LeBa owns technical inventory, migration, mapping, development and release.
Mit verifies the clone and changes at the evidence level actually executed.
Teo resolves business semantics/UAT criteria; LauDe resolves material dependency,
integration or migration-design choices; Ti coordinates broad release schedules
when needed. Do not force a role waterfall or repeat already confirmed answers.

Resolve the validated project, source and target tenant URLs, Space/App IDs,
same-tenant versus cross-tenant, intended environment, private/guest status,
target name/access and configuration-only versus data scope. Ask only for
material unknowns. A Space named Dev does not prove isolation or environment.
Inspect the named source read-only before producing the implementation plan.
Dependencies outside the approved read scope require scope clarification; record
them as unresolved rather than silently inspecting the whole tenant.

Present the observed dependency graph, Create/Reuse/Modify decisions, excluded
items, exact targets, channels/capability gaps, verification and recovery steps.
Obtain approval for this concrete write plan. Existing explicit approval for
the same operation and targets remains valid; do not ask again without a delta.

Authorization boundaries:
- Clone approval permits only the specified target changes. Source remains
  read-only. Configuration-only excludes record export/import and sample data.
- Capture means scoped settings evidence; it does not authorize downloading
  attachments, records, secrets or personal data.
- Dev work, test records/actions, production writes, deploy, deletion and
  cleanup have distinct scopes. Reuse explicit approvals, never infer one
  from another. A full dev smoke-test approval does not allow production tests.
- Same-tenant cloning must not modify shared users/groups, tenant plugins or
  reused masters without explicit scope. Shared resources can affect production.
- Verify the actual connected tenant, target IDs and acting identity before
  each environment switch and write batch. Stop on mismatch. Use the browser
  identity/context rules; never silently repoint a global connection or label
  production as test to satisfy a test-only helper.

## Clone and capture

1. Inventory fields/layouts/views, lookup/related-record/action dependencies,
   process states/actions/assignees, permissions, notifications, plugins,
   JS/CSS and external integrations. Separate live settings from pending edits;
   do not export another editor's pending work as the accepted baseline.
2. Check the currently supported official migration path and active tool
   capabilities. Space templates have size and external-reference limitations;
   App packs may be appropriate for linked Apps. Templates create Apps, not
   update existing production Apps. No blanket API or MCP clone capability is
   assumed. Preserve icons/layout and design exceptions when cloning; new-build
   styling defaults do not authorize redesign of a clone.
3. Capture a timestamped source baseline with IDs, revisions, dependency
   mapping, scoped settings and customization versions/checksums where
   available. Mark missing/unreadable components explicitly. Never label an
   incomplete settings export a full backup.
4. Create/configure the approved target in dependency order. Map references to
   target IDs and explicitly approved shared resources. Allocate required Apps
   before resolving circular references; do not deploy broken placeholder links.
   Reconcile all template exclusions, especially permissions, identity-based
   filters/assignees/actions, plugin configuration, tokens and webhooks.
5. Before exposing the clone or running records, establish approved access and
   isolate automation: notifications, reminders, webhooks, plugin destinations,
   JS URLs/IDs, scheduled/external jobs and credentials. Verify no accidental
   production writes or real-recipient messages. If isolation cannot be verified,
   block activation/testing for that component. Do not disable source automation.
6. Read target settings back, summarize and perform approved deployments; poll
   status. Capture the dev baseline, mapping and verification results. Compare
   semantically with the source, accounting for approved environment differences.
   Screenshots supplement structured settings evidence, not replace it.
7. Hand off to Mit Quick Verification. Report configuration equivalence,
   intentional differences, missing capabilities and runtime NOT RUN/BLOCKED
   separately. Offer bounded synthetic data if none was authorized; do not create
   records merely to declare clone success. Return verified target URLs.

If data migration is requested, define selected records/attachments, masking,
business keys, dependency/load order, duplicate handling and restart checkpoints
before export. Reconcile counts, keys, relations and attachments after import.
System-generated IDs/history are not assumed preserved. On uncertain writes,
read back and reconcile before retry; never blindly duplicate Apps or records.
Partial failure leaves an inventory of created/changed IDs and unresolved work;
cleanup requires its own explicit authorization.

## Project artifacts and resume

Keep raw snapshots and sensitive mappings in
`projects/<slug>/private/migration/<run-id>/`. Create only needed artifacts:
- source-baseline and dev-baseline: timestamp, tenant/Space/App identity,
  live/pending revisions, captured scope, omissions and evidence paths;
- environment-map: logical component, source/target IDs, field codes and
  identity mappings, Create/Reuse/Modify decision, approved shared dependency;
- execution-log: operation, environment/target, approval reference and scope,
  before/after revision, result, created IDs, read-back and next action;
- verification report and, for release, approved change list/recovery plan.

Use versioned files; preserve the original source baseline. No credentials in
artifacts, notes, screenshots, shared KB or Git. Store only secret references.
Publish sanitized review reports under output/ using Document Writer when a
saved report is requested. Link artifacts and current dev target in PROJECT.md;
use the existing state manager for notes/transitions with explicit --project.
Do not invent migration enum values or manually extend .ke-project.json.

On "continue dev", read these artifacts and current scoped dev settings,
confirm the target in the response, and implement only the requested changes.
Keep a change list against the dev baseline. Stop affected work if mapping,
approval or target is ambiguous; continue independent offline work. Do not
reclone, overwrite baselines or switch to production because the default
connection points there. Mit Quick Verification follows each implementation;
full smoke/UAT follows the existing completion and approval gates.

## Release to existing production

For a production target, run the fixed step order in `production-change-runbook.md` (snapshot, `app:migrate-plan` with a mapping file, ticket, preview, deploy, rollback).

1. Compare three inputs: source baseline at clone time, current production,
   and accepted dev changes. Classify intended changes, environment-only
   differences and production drift. Resolve overlapping drift with the owner;
   do not overwrite it or treat dev data/IDs as production payloads.
2. Check existing records and in-flight workflows against changed fields,
   required values, statuses, assignees and permissions. Destructive field or
   status changes need impact analysis and explicit approval; prefer additive
   changes/backfill where appropriate. Backfill is separately scoped data work.
3. Prepare an exact release manifest: targets, versions/checksums, expected
   revisions, full settings payloads where APIs replace collections, dependency
   order, affected users/integrations, test scope, maintenance/write-freeze needs,
   stop conditions and owner. Preserve unrelated live AND pending settings.
   Never merge another editor's pending changes into this release implicitly.
   If pre-existing pending edits exist, block staging/deploy for the affected
   App until the owner resolves them (separate release, explicit inclusion in
   the reviewed manifest, or explicitly approved discard). Merely retaining
   them does not isolate them from the next deployment.
4. Prepare a fresh scoped backup and recovery procedure. State recoverable and
   non-recoverable items, recovery time/data-loss expectations agreed with the
   owner, restore/forward-fix steps and rehearsal evidence. An untested backup
   is not proven recovery. Block risky irreversible changes if no acceptable
   recovery or explicitly accepted limitation exists.
5. Present this concrete plan for production approval. Revalidate revisions
   just before staging/deploy; on drift stop affected writes and replan. Use
   optimistic revision checks where supported. Existing approval covers only
   unchanged scope, not a newly discovered destructive operation.
6. Stage approved changes in existing production Apps, read back, summarize
   pending changes and follow deployment approval. Poll to terminal SUCCESS;
   timeout/unknown is not success. A failed or partial operation requires
   reconciliation, not blind retry or automatic cleanup.
7. Mit verifies actual deployed versions/settings, representative allowed and
   denied roles, key journeys, existing/in-flight records and integrations within
   approved test scope. Do not use admin-only success as permission evidence.
   Write-based production checks need explicit bounded permission. Report
   unexecuted cases and observation owner/window before calling release ready.

`revert: true` discards pending settings; it does not restore a past deployed
release. A multi-App deploy API failure rollback is limited to that call, not
record updates, plugin tenant installation or external side effects. Recovery
after release is a new scoped change/restore with authorization and verification.
Never delete/recreate production Apps as an implicit rollback strategy.

## Source basis

Reviewed 2026-11-20. Recheck current limits and chosen operation before execution.
- [Official migration guide](https://kintone.dev/en/tutorials/data-backup/kintone-backup-and-migration-guide/)
- [Template exclusions](https://us.kintone.help/k/en/id/04021)
- [Space templates](https://us.kintone.help/k/en/space/manage_spacetemplate/add_spacetemplate)
- [App templates](https://us.kintone.help/k/en/app/setup/template/add_template)
- [Deploy semantics and revisions](https://kintone.dev/en/docs/kintone/rest-api/apps/settings/deploy-app-settings/)
