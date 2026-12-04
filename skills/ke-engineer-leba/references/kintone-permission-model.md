# Kintone permission model and ORDER rules

Read this before designing, reviewing or changing any permission. A wrong order
means users cannot see (or can wrongly see) records. Audience: LeBa (build),
LauDe (role/permission design), Mít (verification).

Sources (checked read-only 2026-12): help `get.kintone.help/k/en/app/rights/app_rights`,
`.../record_rights`, `.../field_rights`, `.../app_rights_example`; REST
`kintone.dev/en/docs/kintone/rest-api/apps/settings/` pages `get-|update-app-permissions`,
`get-|update-record-permissions`, `get-|update-field-permissions`, and
`kintone.dev/en/docs/kintone/rest-api/records/evaluate-record-permissions/`.
Rules not stated in those pages are marked **unverified**.

## 1. Layers and how they combine

| Layer | Controls | Notes |
| --- | --- | --- |
| Space (Space Apps only) | Who can enter the Space | A private Space blocks non-members regardless of App permissions (help: app_rights). |
| App | View / Add / Edit / Delete records, Manage app, Import, Export | Edit/Delete require View (API). |
| Record | View / Edit / Delete per `filterCond` rule | Edit/Delete require View (API). |
| Field | READ / WRITE / NONE per field | Not settable for Label, Blank space, Border, Record number, table-inner fields (help: field_rights). A field inside a table (SUBTABLE) cannot have a field permission at all: `field-acl:stage` refuses it before any write (live Run 7, F37). Control access to such data through App/record permissions or by moving the field out of the table. |

- Treat effective access as the INTERSECTION: a lower layer can only restrict,
  never grant more than the App layer gives. (**unverified** as one stated
  sentence in the docs; it follows from the per-layer descriptions and is the
  safe design assumption. Confirm by sign-in tests.)
- A Process Management assignee gets no view/edit from being assignee. The user
  needs record View, otherwise cannot view or act on the record (help: record_rights note).
  An "Assignee" entity can be used in record/field rules when Process Management is on.
- Management: Kintone users and system administrators can manage all Apps
  regardless of App permissions; a user with only "Manage app" still needs
  administrative permission to open App settings (help: app_rights_example).
  Each App needs at least one effective "Manage app" entry.

## 2. Order rules (first matching wins, never a union)

- App ACL: entries are in order of priority. If a user matches several entries
  (own USER entry, a GROUP, a DEPARTMENT), the entry highest in the list applies
  to that user; rights are NOT merged across a user's groups/departments
  (help: app_rights; REST: "in order of priority").
- Record ACL: rules are ordered; higher rows take precedence. Per record, the
  first rule whose `filterCond` matches the record applies; within that rule the
  first entity that matches the user applies (help: record_rights; REST: both
  `rights` and `entities` are "in order of priority"). Records that match no rule
  fall back to App permissions (**unverified**; design every record rule set to
  end with an explicit catch-all `filterCond: ""` rule rather than rely on it).
- Field ACL: per field; entities inside a field's list are ordered the same way.
  A field with no rule uses the App-level result (**unverified** wording).
- Everyone: the REST docs say the `GROUP everyone` entry is treated as lowest
  priority wherever it is placed, and if it is omitted Everyone gets no
  permissions. The UI list order is still what users see, so keep Everyone last
  anyway. The same protection does NOT apply to other broad entries (a big
  department, `GROUP all-staff`): a restrictive entry placed below one of them
  never takes effect.
- Therefore: specific USER/GROUP entries ABOVE broad GROUP/DEPARTMENT entries;
  Everyone last.
- `includeSubs: true` on an ORGANIZATION entry applies the same rights to its
  sub-departments (help: "Permissions inheritance"). A user in a sub-department
  therefore matches the parent entry; if that entry sits above a more specific
  entry for the sub-department, the parent wins. Put the sub-department entry first.
- Special entities: `CREATOR` (App ACL, the App creator, no code). `FIELD_ENTITY`
  (record/field ACL) = whoever is in a User/Department/Group selection field,
  or Created by / Updated by / Assignee, per record. Created by is not final on
  the New record screen, so a field writable only by Created by may be
  uneditable while creating (help: field_rights).

## 3. Common mistakes and symptoms

| Mistake | Symptom |
| --- | --- |
| Broad entry above a restrictive/specific one | The specific entry has no effect; users get the broad rights (too much, or too little). |
| Field or record right without App View | User sees nothing: no records, no field. |
| Field set NONE/READ though a lookup, calculation, filter, view or process condition needs it | Lookup/calc empty or save fails, view/condition behaves oddly (**unverified** in docs; observed risk, test it). |
| Removing the last Manage entry, or "Manage" only on an entry that is outranked | Error "no user has application management right"; App cannot be administered. |
| Manage app on a lower entry while the user matches a higher entry without it | The user is treated as not having Manage (help: app_rights). |
| Assignee lacks record View | Assignee cannot open the record or run the action. |
| Department changed later | Record rules refresh only on App update or record add/update (help: record_rights). |

## 4. Design checklist

1. Least privilege: start from View-only, add rights per role.
2. Order specific to broad, Everyone last; avoid `includeSubs` unless wanted.
3. Check management: at least one named admin entry near the top.
4. For each workflow state, list who must View to act (creator, assignee, approver).
5. Add an explicit catch-all record rule; make field rights consistent with lookups, calculations and conditions.
6. Give each role a named test user (Mít) including a user in two groups and one in a sub-department.

## 5. Verification (report the two kinds of evidence separately)

- Configuration evidence: `acl:read --kind app|field|record` (add `--preview`
  for pre-live, omit for live) shows the stored order. Confirm the order and `finalOrder` from staging.
- Effective-access evidence: sign in as each role user and test allowed and
  DENIED cases (list, open, edit, delete, field visibility, workflow action).
  `GET /k/v1/records/acl/evaluate.json?app=&ids[]=` evaluates only the calling
  account (password/session auth, not API token), so it cannot prove other roles.
- State clearly "configured order confirmed" versus "effective access confirmed for roles X, Y".

## 6. How the Kit helpers place entries

- Existing entries keep their relative order; the helper refuses reordering of them.
- A new App entity, or an entity inside a field/record rule, is inserted
  immediately before `GROUP everyone` when present, otherwise appended. Override
  per entry with `"position": "top"` or `"before": {"type":"GROUP","code":"..."}`.
- A new record rule is appended unless it carries `"position": "top"` or
  `"before": "<filterCond of another rule>"`.
- The stage output lists `placed` and `finalOrder`; review them before approval.
- Code: `platform/ke-kintone-mcp/scripts/lib/acl-stage.mjs`. Procedure:
  `permission-workbook-intake.md` section 6a. Default placement is not enough
  when a broad non-Everyone entry exists: set `position`/`before` explicitly.
