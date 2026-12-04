# Workflow and Business Rules intake

Support either entry without requiring a PM/SA or tenant connection:

- **Agent draft:** read the authorized diagram or description and create a
  **Draft for BA Review** from the shared workbook template.
- **BA completion:** provide a project-local copy of the blank template. The
  BA edits that same workbook/template. On return, review the BA-edited copy
  against the prior version when available and preserve the submitted versions.

Use the asset, sheet, and exact column contract in
`../../ke-document-writer/references/workflow-excel-template.md`. Keep one
canonical BA-review style for blank forms, Agent drafts and BA final versions;
copy the packaged asset and preserve its formatting rather than rebuilding it.
Keep one
workflow per workflow sheet, with multiple workflows allowed in one workbook.
Keep Structure and Permissions in separate workbooks. Rules belong inline in
the applicable workflow row; do not create a separate Business Rules sheet.
IDs and codes are optional and must not be required to use the form.

## Source interpretation

Read diagrams visually as well as through extracted text. Trace connectors,
arrow direction, branches, waiting states, returns, reassignment loops, and
cross-App conditions. Inspect unclear connections at higher resolution before
asking a question. Do not declare a path missing solely because it is absent
from text extraction. Distinguish source statements from BA-confirmed
clarifications; neither alone proves live implementation. Preserve concise
source/version information.

Describe the business process in plain language: who is assigned, the status
before acting, conditions for the action, the action, the resulting status,
and any relevant business rule or desired behavior. Do not invent an actor,
missing-value behavior, automation trigger, or policy to remove an unknown.
Step IDs, rule IDs, and field codes are optional references, not a requirement.
Do not ask speculative questions about reopening or hypothetical cardinality.

Normalize only clear, evidence-backed errors. Make each correction visible to
the BA in a concise change note containing the original wording, normalized
wording, and supporting evidence. Do not silently change uncertain meaning or
resolve a conflict by assumption. Ask only about unresolved material
ambiguity; name the affected workflow row and show the relevant source evidence.

The native Kintone/plugin and JavaScript columns express implementation
proposals only. Do not present a classification as verified until LeBa checks
the actual Kintone/plugin capability and approved scope. If the implementation
approach is unknown, leave those columns blank; the BA may state desired
behavior in the business-rule cell without selecting an approach. Keep
technical capability questions for the LeBa hand-off, not as mandatory BA
questions.

## Review and return

Run `node scripts/workbook-check.mjs --type workflow <returned.xlsx>` on a BA-returned
workbook first. Turn each finding into a question for the BA; never auto-fix
or overwrite the returned file.

Check that each workflow is on its own sheet and the eight column meanings and
order match the template. Use the packaged template matching the document language (Vietnamese or English, see `workflow-excel-template.md`) unless the
requested/configured output language calls for translated labels; do not add
columns. Confirm that status/action transitions are understandable, branch
conditions and assignees are clear where the source establishes them, and
initial/end states are identifiable without fictitious actions. Check that
business rules remain inline with the relevant workflow and that no separate
rule or Structure/Permissions workbook has been folded in. Show unresolved
material gaps without claiming build-ready.

The Agent creates a Draft for BA Review; the BA edits that same workbook and
sends it back. The returned workbook is the final workflow input and goes
directly to LeBa for configuration: do not start another BA review round and
do not ask again for the hand-off. Run
`node scripts/workbook-check.mjs --type workflow --returned <returned.xlsx> --baseline <draft.xlsx>`
(drop `--baseline` if no draft exists). Tèo intervenes only if that check
reports errors (structural); then ask the BA concise questions citing cells.
Warnings (style, labels, placeholders) never block the hand-off. File upload
alone is not tenant-write approval; LeBa's single change-summary approval is
the gate before configuring. Preserve prior versions; do not silently
overwrite them.

## Target App and Kintone-configurability rules

The returned workbook may target an existing App or an App that does not exist
yet. For a new App, LeBa first creates it in a confirmed `test` Space (Structure
before Workflow; record the App in the Environment targets table), then
configures Process Management. A never-enabled App returns `states: null`; that
is normal and needs no special handling beyond the rules in
`../../ke-engineer-leba/references/process-management.md`.

LeBa's single approval covers the change summary only. Before `process:stage`,
LeBa also creates the hash-bound runtime authorization record
(`npm --prefix platform/ke-kintone-mcp run authorize:write`, see
`../../ke-engineer-leba/references/runtime-authorization.md`) from the approved
project, tenant, environment, App, operation and config file.

List these as non-configurable (report them to the BA; never "fix" silently):

- an initial status assignee other than blank or the record creator (FIELD_ENTITY on the App's Created by field code; plain CREATOR is rejected there);
- an action condition (`filterCond`) that uses `LOGINUSER()` (`GAIA_IQ04`);
- the Status field inside an action condition (rejected offline by `authorize:write` and `process:stage`);
- a transition by API/automation into a single-assignee (`ONE`) status without
  naming an assignee (`GAIA_SA01`; runtime behavior, verify after deploy).
