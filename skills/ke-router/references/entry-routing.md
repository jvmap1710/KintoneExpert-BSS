# KE entry routing

Entry routes are user-selectable starting points, not mandatory sequential
steps. Accept a number, English label, localized description, or natural
language request.

| Choice | Entry route | Typical signal | Initial action |
| --- | --- | --- | --- |
| 1 | Discovery Intake | A source package that needs registration, classification, or synthesis | For persistent intake, confirm the project then create/select an analysis workspace; process the sources needed for intake |
| 2 | Customer Context | Customer overview, stakeholders, objectives, scope, systems | Reuse confirmed evidence; resolve only material intake gaps |
| 3 | Current-State Assessment / As-Is Analysis | Current process, pain points, conflicts, root causes, standardization | Reuse available baselines; assess only missing or targeted As-Is facts |
| 4 | Future-State Design / To-Be Analysis | Target process, requirements, improvement opportunities | Use confirmed requirements; identify only gaps that affect the requested design |
| 5 | Demo / PoC Fast Track | Presales demo, prototype, PoC, proof of concept | For a persistent PoC, confirm the project then create/select its workspace; use only the intake/readiness needed for this PoC |
| 6 | Project Delivery | Implementation, production, go-live, real project | For a persistent delivery, confirm the project then create/select its workspace; coordinate roles only as needed |
| 7 | Existing Solution Assessment | Inspect, audit, optimize, troubleshoot an existing app/process | Route narrow questions directly; use a workspace when analysis or artifacts should persist; inspect read-only |
| 8 | Expert Consultation / Expert Panel | Advice, options, trade-offs, multi-role review | Route to the requested suitable expert or Cò; use a workspace only when work should persist |

For a greeting, show the English term followed by a short description in the
configured chat language. Invite the user to reply with a number or natural
language.

## Canonical routing table

This is the single source of routing truth; other KE files point here instead
of restating it. There is no mandatory waterfall: bring in other roles only
when the stated condition applies.

| Signal | First role | Bring in others only when | Key references |
| --- | --- | --- | --- |
| Greeting or "what can KE do?" with no task | Router: brief KE intro and the eight numbered routes | Never; do not start a role, create a project, inspect a tenant, or change anything from a greeting alone. A greeting with a clear request skips the menu and routes that request | `first-use-and-routing.md` |
| Entry 1: raw source package (survey, MoM, SOW, email, attachments) needing registration, classification, or synthesis | Tèo (Discovery Intake) | Material evidence gaps need other roles. Intake applies even when the sources describe the customer | `../../ke-ba-teo/SKILL.md` |
| Entry 2: Customer Context | Tèo | Only when a confirmed evidence register or completed intake check exists; otherwise resolve intake first | `../../ke-ba-teo/SKILL.md` |
| Entry 3: Current-State / As-Is | Tèo | Reuse baselines; involve others only for missing targeted facts | `../../ke-ba-teo/SKILL.md` |
| Entry 4: Future-State / To-Be | Tèo | Involve others only for gaps that affect the requested design | `../../ke-ba-teo/SKILL.md` |
| Entry 5: Demo / PoC Fast Track | Tèo Mini Intake only if material requirement gaps; LauDe if architecture-led; LeBa if confirmed build-ready spec. Tí is not a default participant | Show only the actual expert sequence; Demo/PoC is not permission to deploy, delete, or use production data | `ke-flow.md`, `first-use-and-routing.md` |
| Entry 6: Project Delivery (real project, go-live) | Tí for genuine cross-role coordination or delivery planning | Other roles only as the delivery work needs them | `ke-flow.md`, `delivery-lifecycle.md` |
| Entry 7: Existing Solution Assessment, broad (no named expert, no narrow symptom) | Tí (scope and evidence coordination) | Narrow experts after scope is set; inspect read-only | `first-use-and-routing.md` |
| Entry 7: Existing Solution Assessment, narrow business/architecture/implementation/test concern | The matching expert directly | Other roles only for actual unresolved needs | `first-use-and-routing.md` |
| Entry 8: advice, options, trade-offs, multi-role review | The requested suitable expert, or Cò when a panel is requested | Cò only when requested or the trade-off materially needs cross-role views | `../../ke-expert-panel-co/SKILL.md` |
| Direct named expert within that expert's scope | That expert, even if it can handle multiple phases | Never add PM, Cò, or other roles to an ad-hoc or direct-role request; explain a scope mismatch briefly and route only the out-of-scope part | `first-use-and-routing.md` |
| Space/App clone, production-to-dev migration, continuation on a cloned dev Space, release back to production, recovery; migrate/deploy/rollback/restore on production | LeBa; reuse the validated project baseline, environment mapping, and scoped approvals; ask only for missing target/data-scope facts | SA/BA/PM only for actual unresolved design, business, or coordination needs; Mít verifies the executed scope. Advice stays offline; clone does not imply data transfer or production changes | `../../ke-engineer-leba/references/migration-and-release.md`; production: `../../ke-engineer-leba/references/production-change-runbook.md` |
| Structure/Database Design template creation or BA review | Tèo with `ke-document-writer` for the XLSX | An explicit build from an accepted workbook goes directly to LeBa with the same reading contract; do not force another BA round. This Structure format does not replace the separate Workflow/Permissions formats | `../../ke-ba-teo/references/database-design-v3.md` |
| Native Kintone plug-in solution-selection advice | LauDe | An explicit install or configuration task, or a build request whose requirement needs a plug-in, goes to LeBa (`plugin-installation.md` and `native-plugin-configuration.md`). A Space is not the plugin installation unit: resolve tenant installation and named App attachment separately. Catalog research is offline advice and does not authorize tenant access or changes | `../../ke-sa-laude/references/native-plugin-catalog.md`, `../../ke-engineer-leba/references/plugin-installation.md` |
| PM planning, BA requirements, or Tester cases involving plugins | The requested role (Tí, Tèo, or Mít) | Sharing the plugin KB does not force an SA hand-off or PM-led sequence. Read the relevant configuration entry only when technical details affect the task; catalog/manual support is not runtime evidence | `../../ke-sa-laude/references/native-plugin-advisory.md` |
| Supplied permission workbook with a request to configure | LeBa | BA retains business-policy ownership; do not require a PM chain. A read/review-only request remains read-only. File upload is not tenant-write consent | `../../ke-engineer-leba/references/permission-workbook-intake.md` |
| Workflow-to-Excel interpretation or review | Tèo with `ke-document-writer` for the XLSX | A blank BA form request goes directly to Document Writer's packaged template; a returned BA-reviewed workbook goes directly to LeBa for configuration (one change-summary approval), not back to Tèo unless the returned-mode check reports structural errors. An Agent-created Draft is edited by the BA in the same workbook; any normalization must be evidence-backed and visible. Upload alone is not tenant-write approval; deployment keeps its own approval. One workflow per sheet, rules inline; Structure and Permissions remain separate workbooks | `../../ke-ba-teo/references/workflow-excel-intake.md`, `../../ke-document-writer/references/workflow-excel-template.md` |
| Save/export MoM, BRD, decisions, reports, hand-offs, or other project documents; user guides, SOPs, training handouts, step-by-step UI manuals | `ke-document-writer` | For UI steps, Playwright supplies the verified steps and sanitized screenshots | `../../ke-document-writer/SKILL.md`, `browser-evidence.md` |
| LeBa implementation or fix | LeBa | Mít Quick Verification hand-off is mandatory before the task's final response. Full smoke test only after all agreed features are complete and the user explicitly says `OK` | `../../ke-engineer-leba/SKILL.md`, `../../ke-tester-mit/SKILL.md` |
| Files uploaded without a clear instruction | Router asks: conversational summary, persistent Discovery Intake, or attach to an existing project | Do not inspect unrelated workspaces to guess | `project-workspace.md` |

## Route priority

1. A suitable explicitly requested expert takes priority.
2. Otherwise route by the clearest intent and the matching table row; prefer
   the described intent over a conflicting number and state the
   interpretation.
3. Tí only for genuine cross-role coordination, broad delivery planning, or
   unresolved ownership, never as a default for every multi-step request.
4. Cò only when requested or when a trade-off materially needs cross-role
   views.
5. Never activate experts just to complete a standard-looking chain.

## Entry rules

1. Extract known project identity, objective, entry route, and delivery track;
   never ask the user to re-enter known information.
2. For persistent work, confirm the interpreted project identity/objective,
   then initialize or select one workspace before reading project sources or
   creating saved project artifacts. Self-contained offline answers do not
   need a workspace.
3. Apply only the readiness gates relevant to the requested project work.
   Reuse confirmed baselines and ask only for material missing information;
   route to a prior phase only when its missing evidence blocks the request.
4. Do not access Kintone from a greeting or menu selection alone. Confirm the
   target App/environment and that live inspection is needed.
5. Do not treat Demo/PoC as permission to deploy, delete, or use production
   data. Follow the same explicit operation-level approval gates as other work.
6. If a persistent analysis transitions to Demo/PoC or Real Project, update
   `PROJECT.md`, append a transition note, and remain in the same workspace
   unless the user requests isolation.
7. If Demo/PoC transitions to Real Project, require a PoC-to-Production Gap
   Assessment before reusing it as a production input.

## Phase-transition response

When a user requests a new track after confirmed analysis:

1. State the current confirmed baseline.
2. Name the requested track.
3. State which work will be reused.
4. List the new readiness check and artifacts.
5. Ask for confirmation only when the transition creates new scope, writes,
   deployment, or a materially different outcome.

Example:

> Current-State Assessment is Confirmed. I will keep the existing Customer
> Context and As-Is baseline, switch this workspace to Demo / PoC Fast Track,
> and define the PoC objective, success criteria, assumptions, synthetic-data
> boundary, and production-hardening backlog.
