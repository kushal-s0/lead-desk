# Lead Desk — Incident Investigation Report

This document records the investigation, root cause, fix, and verification for all six reported bugs in Lead Desk (`v1.4.0`).

> **Note on existing migrations:** Migrations `001_init.sql` through `003_notes_content.sql` are already applied in production and were left completely unmodified. All schema and data fixes were added as new numbered migrations (`004`–`006`).

---

## INC-001: Missing Leads in Morning Summary

### Problem description
Leads submitted late at night were missing from the daily 9:00 AM IST summary email sent to `sales-head@leaddesk.example`.

### Files investigated
- `server/lib/digest.js`
- `server/app.js` (`POST /api/internal/digest`)
- `server/migrations/001_init.sql` (`leads.created_at` storage format)
- `README.md` (production environment notes)

### Actual root cause
In `server/lib/digest.js`, `digestWindow()` constructed the start of yesterday's window **without a timezone offset**:

```js
// Before
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

The comment assumed that AWS Lambda in the Mumbai region (`ap-south-1`) runs with an IST local clock. In reality, AWS Lambda containers run in **UTC**. When `TZ=UTC`, `new Date('2026-12-24T00:00:00')` evaluates to `2026-12-24T00:00:00.000Z` (**05:30:00 IST**), silently dropping every lead submitted between **00:00:00 IST and 05:29:59.999 IST** (i.e., `18:30:00Z`–`23:59:59.999Z` of the previous UTC day). Conversely, on a server with a negative UTC offset (e.g., `America/New_York`), the window shifted too early and pulled in leads from the previous IST evening.

### How the issue was discovered
Code inspection of `server/lib/digest.js` immediately revealed the missing `+05:30` offset on `start`. Reproducing the function in a child process with `TZ=UTC` confirmed the exact failure:

```text
wrong start under TZ=UTC
actual:   '2026-12-24T00:00:00.000Z'
expected: '2026-12-23T18:30:00.000Z'
```

### Technical explanation
All `leads.created_at` values are stored as UTC ISO-8601 strings (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`). Computing `start` and `end` with explicit `+05:30` offsets makes date-window calculation deterministic regardless of the host OS timezone. Using a half-open range (`created_at >= start AND created_at < endExclusive`) avoids any sub-millisecond boundary gaps and pairs directly with the `idx_leads_created_at` covering index.

### Exact fix implemented
- Updated `server/lib/digest.js` to export `istDateString(date)` and `istDayBounds(ymd)`, using explicit `+05:30` offsets for both `start` (`00:00:00.000+05:30`) and `end` (`23:59:59.999+05:30`), plus `endExclusive = start + 24h`.
- Updated `digestWindow()` to reuse those helpers while keeping its `{ ymd, start, end }` return shape intact.
- Updated `runDigest()` to filter with `WHERE created_at >= ? AND created_at < ?` using `start.toISOString()` and `endExclusive.toISOString()`.

### Tests added
- `test/regressions.test.js` — `BUG 1: digest includes leads submitted between 00:00 and 05:29 IST even when OS TZ is UTC` (runs `digestWindow` and `runDigest` under `TZ=UTC`, `TZ=America/New_York`, and `TZ=Asia/Kolkata`, verifying exact boundary inclusion/exclusion).
- `test/regressions.test.js` — `BUG 1: digest handles month/year rollover cleanly` (tests `2025-12-31` → `2026-01-01`).

### Test results
- Before fix: **Failed** under `TZ=UTC` (`2026-12-24T00:00:00.000Z !== 2026-12-23T18:30:00.000Z`).
- After fix: **Passed** across all three timezones (`UTC`, `America/New_York`, `Asia/Kolkata`) and year rollover.

---

## INC-002: Today's Leads Counter Resets on Live Site

### Problem description
The dashboard's "Leads today" counter worked on a single local process but intermittently reset to `0` in production.

### Files investigated
- `server/app.js` (`leadsToday`, `counterDay`, `POST /api/leads`, `GET /api/stats`)
- `web/src/Dashboard.jsx`

### Actual root cause
`server/app.js` kept the counter in module-level JavaScript memory:

```js
// Before
let leadsToday = 0;
let counterDay = clock().toDateString();
```

This caused four defects:
1. **Per-instance state:** In AWS Lambda, multiple concurrent containers run independently and each maintains its own `leadsToday` value.
2. **Cold starts / shutdowns:** Idle Lambda containers are frozen and terminated; the next cold start initializes `leadsToday = 0`.
3. **No rollover check on read:** `GET /api/stats` returned the cached integer without checking whether the day had changed.
4. **Wrong timezone:** `clock().toDateString()` uses the server's local timezone (UTC in Lambda) rather than IST (`Asia/Kolkata`).

### How the issue was discovered
Reading `server/app.js` showed `leadsToday` was never read from SQLite. A regression test launching two `createApp` instances sharing one SQLite database confirmed Instance B returned `0` after Instance A created leads, and advancing the clock past IST midnight left the counter stuck at `1`.

### Technical explanation
Stateless serverless handlers must derive aggregate counts from the shared database rather than process memory. Storing an explicit UTC ISO timestamp (`clock().toISOString()`) on insert and counting rows within the current IST day window `[start, endExclusive)` guarantees every instance, cold start, and timezone sees the exact same count.

### Exact fix implemented
- Removed `leadsToday` and `counterDay` from `server/app.js`.
- Updated `POST /api/leads` to pass `clock().toISOString()` as `created_at` (matching SQLite's ISO-8601 UTC millisecond format and keeping injected test clocks consistent).
- Updated `GET /api/stats` to execute:
  ```sql
  SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?
  ```
  using `istDayBounds(istDateString(clock()))`.
- Added index `idx_leads_created_at` in `server/migrations/006_add_indexes.sql`.

### Tests added
- `test/regressions.test.js` — `BUG 2: leadsToday is database-backed and consistent across multiple app instances`.
- `test/regressions.test.js` — `BUG 2: leadsToday resets automatically when the IST day rolls over`.

### Test results
- Before fix: **Failed** (`0 !== 2` on second instance; `1 !== 0` after IST midnight rollover).
- After fix: **Passed**. `EXPLAIN QUERY PLAN` confirms `SEARCH leads USING COVERING INDEX idx_leads_created_at (created_at>? AND created_at<?)`.

---

## INC-003: Slow Leads List

### Problem description
Loading the leads list took several seconds with hundreds of records in production (where each SQL query incurs ~10 ms network latency to the hosted SQLite service).

### Files investigated
- `server/app.js` (`GET /api/leads`)
- `server/seed.js`
- `server/migrations/001_init.sql`, `server/migrations/002_notes.sql`

### Actual root cause
`GET /api/leads` had a textbook **N+1 query problem**:
1. 1 query to load all matching leads.
2. Up to 1 query **per lead** to look up `users.name` for `owner_id`.
3. 1 query **per lead** to compute `COUNT(*) FROM notes WHERE lead_id = ?`.

For the 400 seeded records (~267 with an `owner_id`), a single page load executed ~668 sequential SQL queries (~6.7 seconds at 10 ms/query). There were also no secondary indexes on `notes(lead_id)` or `leads(created_at)`.

### How the issue was discovered
Inspecting `server/app.js` lines 66–80 revealed `db.prepare(...).get(...)` inside `leads.map(...)`. Wrapping `db.prepare` in a regression test with 150 leads (75 with owners) recorded **227 SQL queries** for a single `GET /api/leads` call.

### Technical explanation
Joining `users` and pre-aggregating `notes` in a grouped subquery collapses `1 + 2N` database round trips into **1 query** (2 total including the `requireUser` lookup), regardless of table size. The JSON payload returned to the React frontend remains 100% identical (preserving array format, `owner_name`, and `notes_count`).

Pagination was intentionally **not** added because `web/src/LeadList.jsx` and the existing test suite expect an array response (`res.body.length`), and the assignment specifies the smallest effective change without altering existing functionality. If leads grow into the tens of thousands, cursor-based pagination should be added as a follow-up.

### Exact fix implemented
- Replaced the N+1 loop in `server/app.js` `GET /api/leads` with a single SQL query using `LEFT JOIN users` and `LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id) AS note_counts`.
- Added `server/migrations/006_add_indexes.sql` with:
  - `idx_notes_lead_id` on `notes (lead_id)`
  - `idx_leads_created_at` on `leads (created_at DESC)`
  - `idx_leads_team_owner_created` on `leads (team, owner_id, created_at DESC)`

### Tests added
- `test/regressions.test.js` — `BUG 3: GET /api/leads avoids N+1 queries and returns identical fields` (inserts 150 leads with notes and asserts `prepareCount <= 2` plus exact `owner_name` and `notes_count` values).

### Test results
- Before fix: **Failed** (`expected <= 2 SQL queries, got 227`).
- After fix: **Passed** (2 SQL queries total: 1 auth + 1 list).
- `EXPLAIN QUERY PLAN` verified against a 400-lead seeded database:
  - `note_counts`: `SCAN notes USING COVERING INDEX idx_notes_lead_id`
  - Admin list: `SCAN leads USING INDEX idx_leads_created_at` (no temp B-tree sort)
  - Manager list: `SEARCH leads USING INDEX idx_leads_team_owner_created (team=?)`

---

## INC-004: Cross-Team Data Visibility

### Problem description
A sales manager could see leads belonging to the Accounts team.

### Files investigated
- `server/lib/access.js`
- `server/app.js` (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`)

### Actual root cause
There were **three** backend authorization bugs:
1. **`server/lib/access.js`:** `leadScope()` treated `manager` identically to `admin`, returning `{ where: '1 = 1', params: [] }` instead of restricting managers to their own team (`leads.team = ?`).
2. **`server/app.js` `GET /api/leads/:id`:** Queried `SELECT * FROM leads WHERE id = ?` with **no** `leadScope(req.user)` check (Insecure Direct Object Reference / IDOR).
3. **`server/app.js` `POST /api/leads/:id/notes`:** Checked `SELECT id FROM leads WHERE id = ?` with **no** `leadScope(req.user)` check, allowing any authenticated user to attach notes to unauthorized leads.

### How the issue was discovered
Reading `server/lib/access.js` line 6 exposed the `user.role === 'manager'` condition returning `1 = 1`. Auditing every route using `requireUser` in `server/app.js` revealed both `:id` routes omitted `leadScope` altogether.

### Technical explanation
Authorization must always be enforced on the server for **every** resource endpoint (both collection listings and individual read/write routes). Applying `leadScope(req.user)` inside SQL `WHERE` clauses guarantees consistent enforcement and fails closed (`1 = 0`) if an unrecognized role is encountered. Returning HTTP `404` instead of `403` for out-of-scope IDs avoids confirming whether a lead ID exists in another team.

### Exact fix implemented
- Updated `server/lib/access.js` so:
  - `admin` → `1 = 1`
  - `manager` → `leads.team = ?` (`[user.team]`)
  - `member` → `leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)` (`[user.team, user.id]`)
  - Any unknown role → `1 = 0` (fail closed)
- Added `findScopedLead(user, rawId, columns)` in `server/app.js` (also validating that `leadId` is a positive integer) and used it in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`.

### Tests added
- `test/regressions.test.js` — `BUG 4: managers and members cannot list, read, or annotate unauthorized leads` (covers admin, sales manager, accounts manager, two sales members, unassigned leads, direct `GET /api/leads/:id`, `POST /api/leads/:id/notes`, and non-numeric lead IDs).

### Test results
- Before fix: **Failed** (`4 !== 3` — sales manager could list the accounts lead).
- After fix: **Passed** (all unauthorized list/read/write attempts blocked; authorized reads and admin access preserved).

---

## INC-005: Lead Notes Disappear After Migration

### Problem description
Existing lead notes rendered empty after applying migration `003_notes_content.sql`.

### Files investigated
- `server/migrations/002_notes.sql`
- `server/migrations/003_notes_content.sql`
- `server/app.js` (`GET /api/leads/:id`, `POST /api/leads/:id/notes`)
- `server/seed.js`

### Actual root cause
1. `server/migrations/003_notes_content.sql` has an inverted `WHERE` clause:
   ```sql
   ALTER TABLE notes ADD COLUMN content TEXT;
   UPDATE notes SET content = body WHERE content IS NOT NULL;
   ```
   Immediately after adding the nullable `content` column, every existing row has `content = NULL`, so `WHERE content IS NOT NULL` matched **0 rows** and left `content` empty everywhere.
2. `GET /api/leads/:id` selected `notes.content AS text`, so every pre-migration note returned `null`.
3. `server/seed.js` ran `migrate()` (applying `003`) and then inserted notes into `body` only (`INSERT INTO notes (lead_id, author_id, body, created_at)`), leaving `content = NULL` on every seeded note as well.

### How the issue was discovered
Reading `server/migrations/003_notes_content.sql` immediately showed the inverted condition. A regression test that applied migrations `001`–`002`, inserted a note, and then applied the remaining migrations reproduced `content === null` directly.

### Technical explanation
Because `003_notes_content.sql` is recorded in `schema_migrations` as already applied in production, it **must not** be edited (doing so would have no effect on production databases and would break migration history integrity). Instead, a new idempotent migration backfills `content = body` strictly where `content IS NULL`, preserving any newer non-null `content` values written after `003`.

### Exact fix implemented
- Left `server/migrations/003_notes_content.sql` untouched.
- Added `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL;
  ```
- Updated `server/seed.js` to insert note text into both `body` and `content`.
- Updated `GET /api/leads/:id` in `server/app.js` to select `COALESCE(notes.content, notes.body) AS text` as safe defense-in-depth during rolling deployments.

### Tests added
- `test/regressions.test.js` — `BUG 5: upgrading from migration 002 preserves existing note text` (simulates a production database on migration `002`, inserts a note, runs remaining migrations including `003` and `004`, and verifies both the SQL column and `GET /api/leads/:id` preserve the text).
- Also verified `server/seed.js` against a fresh temporary SQLite DB: `totalNotes: 399`, `nullContent: 0`.

### Test results
- Before fix: **Failed** (`actual: null`, `expected: 'Important pre-migration note'`).
- After fix: **Passed**.

---

## INC-006: Duplicate Leads and Thank-You Messages

### Problem description
Users on slow connections who tapped Send more than once created duplicate leads and received duplicate thank-you emails.

### Files investigated
- `server/app.js` (`POST /api/leads`)
- `server/migrations/001_init.sql` (`leads.submission_id`)
- `web/src/EnquiryForm.jsx`

### Actual root cause
1. `leads.submission_id` had **no `UNIQUE` constraint** or index in SQLite, even though `web/src/EnquiryForm.jsx` already generates and submits a UUID per form session.
2. `POST /api/leads` called `await mailer.send(...)` **before** inserting the lead into the database. Concurrent or retried requests both sent thank-you emails before database state could reject duplicates (and a failed insert would still send an email).
3. There was no idempotency handling for duplicate `submission_id` values.
4. `web/src/EnquiryForm.jsx` did not disable the submit button while a request was in flight.

### How the issue was discovered
Inspecting `server/app.js` lines 35–60 and `server/migrations/001_init.sql` confirmed both the missing constraint and the inverted mail-before-insert ordering. Firing 5 concurrent `POST /api/leads` requests with the same `submission_id` produced **5 HTTP `201` responses, 5 leads, and 5 emails**.

### Technical explanation
In-memory locks or "SELECT then INSERT" checks fail under concurrency and across multiple Lambda instances. The reliable fix enforces uniqueness inside SQLite itself via a partial `UNIQUE INDEX` (`WHERE submission_id IS NOT NULL`), inserts atomically with `ON CONFLICT ... DO NOTHING`, and sends the thank-you email **only** when `result.changes === 1`. Multiple submissions without a `submission_id` remain unaffected because `NULL` values are excluded from the partial index.

> **Production rollout note:** Before applying `005_unique_submission_id.sql` to a production database that may already contain duplicate non-null `submission_id` rows, verify with:
> ```sql
> SELECT submission_id, COUNT(*) FROM leads
> WHERE submission_id IS NOT NULL
> GROUP BY submission_id HAVING COUNT(*) > 1;
> ```
> No rows are silently deleted by the migration itself.

### Exact fix implemented
- Added `server/migrations/005_unique_submission_id.sql`:
  ```sql
  CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
    ON leads (submission_id)
    WHERE submission_id IS NOT NULL;
  ```
- Updated `POST /api/leads` in `server/app.js`:
  - Normalizes `submission_id` (blank/whitespace treated as `null`) and trims `name`, `email`, and `message`.
  - Executes `INSERT ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING` **before** sending email.
  - On `result.changes === 0`, queries the existing lead ID and returns `200 { id, duplicate: true }` without calling `mailer.send()`.
  - On `result.changes === 1`, sends the thank-you email and returns `201 { id }`.
- Updated `web/src/EnquiryForm.jsx` to track `submitting` state, guard against re-entrant submits, disable the Send button while sending, and retain `submissionId` across failed requests so retries stay idempotent.

### Tests added
- `test/regressions.test.js` — `BUG 6: repeated and concurrent submissions with the same submission_id create one lead and one email` (5 concurrent requests + 1 sequential retry).
- `test/regressions.test.js` — `BUG 6: submissions without submission_id still create separate leads`.

### Test results
- Before fix: **Failed** (`5 !== 1` — 5 duplicate leads and 5 thank-you emails created).
- After fix: **Passed** (1 HTTP `201`, 4 HTTP `200` duplicates, 1 sequential HTTP `200` retry, all returning the same lead ID, 1 lead row, 1 outbox row).

---

## Additional Environment Finding

- **`package.json` test script on Windows + Node.js v22.16.0:** The original `"test": "node --test test/"` failed with `MODULE_NOT_FOUND` on directory `test/`. Updating it to `"test": "node --test \"test/*.test.js\""` makes `npm test` work cleanly on Node 22 across Windows, macOS, and Linux.
