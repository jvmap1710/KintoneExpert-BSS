# App build details

Moved from `SKILL.md`; every rule here still binds LeBa.

## Web form layout and expanded field groups

For a faithful clone, preserve the observed source layout and group expansion
settings as the design baseline. The defaults below apply to new designs or
explicitly authorized layout changes, not incidental migration redesign.

For new builds and authorized form-layout changes, use horizontal space where
it improves readability and reduces unnecessary vertical scrolling. Place
related short fields on the same native form row with sensible widths; keep
the business reading order and section hierarchy. Give long text, rich text,
attachments, and wide tables enough room. Do not impose a fixed column count,
squeeze labels/inputs, or trade vertical scrolling for horizontal overflow.
Respect explicit design requirements and check the intended web viewport;
check narrower/mobile views when they are in scope. Prefer native layout,
not custom CSS/JavaScript merely to compact the form. Do not redesign reused
Apps outside the approved scope.

For every Field Group (`GROUP`) created or configured in scope, explicitly
enable **Show fields in this group** so it is expanded by default. For field
settings, this is `openGroup: true`; verify the active tool schema rather
than guessing parameters. Collapse a group only when the supplied design file
explicitly documents that exception; cite the file/section and affected group.
No note means expanded, including groups containing less frequently used
fields. Collapsed is not hidden or access-controlled: preserve permissions and
any documented conditional visibility separately. Do not confuse Field Group
with Group Selection (`GROUP_SELECT`).
See the official [Update Form Fields](https://kintone.dev/en/docs/kintone/rest-api/apps/form/update-form-fields/)
reference for `openGroup`; this mapping does not authorize switching channels.

Read back both layout rows/widths and GROUP field settings before deployment;
`openGroup` belongs to field settings, not a guessed layout property. Include
these choices and exceptions in the pending-change summary. After approved
deployment, use Playwright to check the affected form's initial group state,
label readability and scroll/overflow at the agreed viewport. Do not claim UI
PASS from configuration alone, and do not save synthetic records without the
separate sample/test-data authorization below.

## New-App icons and optional sample records

For cloned Apps, preserve the captured source icon unless a change is included
in the approved migration plan. Creating the clone does not trigger redesign.

Keep the default preset icon Kintone assigns to each newly created App unless
the user provides an icon key (for example the `icon.key` value in App general
settings, such as `APP72`) or branding to apply. The Kit ships no verified list
of preset icon keys and none is published as a complete enumeration in the
Kintone REST documentation, so never guess or invent a key, and do not pick an
icon "that fits the business purpose" on your own. Do not change icons of reused
Apps unless explicitly included in scope. No external images, paid assets, or
custom uploads are implied by this default.

When the user supplies a key, inspect the published general-settings tool schema
or the approved UI path (never assume an icon-setting tool is available), stage
it before the initial deployment when possible, read it back, and include it in
the pending-change summary. If it requires a later settings change, retain the
normal read-back/deploy gates. If the approved channel cannot set a requested
icon, report icon selection `BLOCKED`, not complete, and offer a supported path
without bypassing policy. With no user-provided key, report "default preset
icon kept" as the outcome; this is not a blocker. Verify a released custom icon
using settings evidence and Playwright when the claim depends on its appearance.

Sample records may only go to targets classified `test` (see "Environment
safety" in `AGENTS.md`); unknown is production.

Never create sample/demo/seed records merely because the user requested a
build, Demo/PoC, icon selection, or release. Create records only on an explicit
request or acceptance of a concrete sample-data proposal, with the named
Apps, environment, quantity, and purpose resolved. An explicitly approved
scoped smoke test may already authorize its required synthetic records; do
not ask the same approval again. Quick Verification does not implicitly
authorize record creation. Use synthetic data, respect dependencies and
automation side effects, and do not delete records without separate approval.

After deployment reaches `SUCCESS`, icons are verified, and required Quick
Verification is reported, proactively offer sample data once if no prior
request/decision exists. For example: "Would you like synthetic sample
records? I can propose the Apps, counts, and scenarios before creating them."
Wait for an explicit request/acceptance; silence or general release approval
is not consent. Keep the released App usable with no sample data, report
whether records were not requested, declined, or created under approval, and
do not claim an unrun smoke test passed.

## Troubleshooting MCP `400 CB_VA01` without field detail

`CB_VA01` (validation error) sometimes comes back with no per-field message.
Common causes, check these first:

- the `properties` object key is not equal to the field's `code`;
- select/radio/checkbox option keys not equal to the option `label`, or
  duplicate/missing `index`;
- lookup or related-records mapping: wrong `fieldMappings` types (the mapped
  source and target fields must have compatible types), a `relatedApp` that is
  missing/unreachable, or a lookup key that is not a unique/supported type;
- add-records: a required field missing or empty, or a value of the wrong
  shape for the field type.

Isolation approach: do not resend the whole definition. Add fields one at a
time (or the smallest failing group), read the form back after each success,
and bisect until the failing field is found; fix that one field and then add
the rest. Report the failing field and cause rather than retrying blindly.

## Lookup filters do not enforce data integrity

A lookup's filter (`filterCond`) only limits what the picker shows in the UI. API/import writes can
bypass it, and so can JavaScript or plug-in rules. During design ask whether
server-side enforcement (e.g. validation on import, restricted API token
permissions, a process-level check) is needed, and record the decision.
See LauDe's data-model guidance in `ke-sa-laude`.
