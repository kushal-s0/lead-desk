import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT, 'server', 'migrations');

// ---------------------------------------------------------------------------
// BUG 1: Missing leads in morning summary (IST vs UTC midnight boundary)
// ---------------------------------------------------------------------------
test('BUG 1: digest includes leads submitted between 00:00 and 05:29 IST even when OS TZ is UTC', () => {
  const script = `
    import { openDb, migrate } from ${JSON.stringify(pathToFileURL(join(ROOT, 'server/db.js')).href)};
    import { runDigest, digestWindow } from ${JSON.stringify(pathToFileURL(join(ROOT, 'server/lib/digest.js')).href)};
    import { createMailer } from ${JSON.stringify(pathToFileURL(join(ROOT, 'server/lib/mailer.js')).href)};

    const db = openDb(':memory:');
    migrate(db);

    const ins = db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
    // Target summary date: 2026-12-24 IST (triggered at 9:00 AM IST on 2026-12-25 = 03:30 UTC).
    // 2026-12-24 IST spans [2026-12-23T18:30:00.000Z, 2026-12-24T18:29:59.999Z].
    ins.run('Too Early', 'early@mail.example', 'msg', 'sales', '2026-12-23T18:29:59.999Z');   // 23:59:59.999 IST Dec 23 (exclude)
    ins.run('Midnight IST', 'mid@mail.example', 'msg', 'sales', '2026-12-23T18:30:00.000Z');   // 00:00:00.000 IST Dec 24 (include)
    ins.run('Late Night IST', 'late@mail.example', 'msg', 'sales', '2026-12-23T22:15:00.000Z'); // 03:45:00.000 IST Dec 24 (include)
    ins.run('End Of IST Day', 'end@mail.example', 'msg', 'sales', '2026-12-24T18:29:59.999Z');  // 23:59:59.999 IST Dec 24 (include)
    ins.run('Next Day IST', 'next@mail.example', 'msg', 'sales', '2026-12-24T18:30:00.000Z');   // 00:00:00.000 IST Dec 25 (exclude)

    const now = new Date('2026-12-25T03:30:00.000Z');
    const win = digestWindow(now);
    const result = await runDigest(db, createMailer(db, { delayMs: 0 }), now);
    console.log(JSON.stringify({
      date: result.date,
      start: win.start.toISOString(),
      end: win.end.toISOString(),
      names: result.leads.map((l) => l.name),
    }));
  `;

  for (const tz of ['UTC', 'America/New_York', 'Asia/Kolkata']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out.trim().split('\n').at(-1));
    assert.equal(parsed.date, '2026-12-24', `wrong date under TZ=${tz}`);
    assert.equal(parsed.start, '2026-12-23T18:30:00.000Z', `wrong start under TZ=${tz}`);
    assert.equal(parsed.end, '2026-12-24T18:29:59.999Z', `wrong end under TZ=${tz}`);
    assert.deepEqual(
      parsed.names,
      ['Midnight IST', 'Late Night IST', 'End Of IST Day'],
      `wrong leads under TZ=${tz}`,
    );
  }
});

test('BUG 1: digest handles month/year rollover cleanly', async () => {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'NYE Late',
    'nye@mail.example',
    'Happy new year',
    'sales',
    '2025-12-31T18:20:00.000Z', // 23:50 IST on 2025-12-31
  );
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'New Year Early',
    'ny@mail.example',
    'First lead',
    'sales',
    '2025-12-31T18:35:00.000Z', // 00:05 IST on 2026-01-01
  );
  // Scheduler runs 9:00 AM IST on 2026-01-01 = 2026-01-01T03:30:00.000Z
  const result = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2026-01-01T03:30:00.000Z'));
  assert.equal(result.date, '2025-12-31');
  assert.deepEqual(result.leads.map((l) => l.name), ['NYE Late']);
});

// ---------------------------------------------------------------------------
// BUG 2: Today's leads counter resets across instances / cold starts
// ---------------------------------------------------------------------------
test('BUG 2: leadsToday is database-backed and consistent across multiple app instances', async () => {
  const { createApp } = await import('../server/app.js');
  const db = openDb(':memory:');
  migrate(db);

  // 10:00 AM IST on 2026-12-25 = 2026-12-25T04:30:00.000Z
  const fixedNow = new Date('2026-12-25T04:30:00.000Z');
  const clock = () => fixedNow;

  // Insert one lead from yesterday (23:59:59 IST on Dec 24) and one from early today (00:01 IST on Dec 25).
  const ins = db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
  ins.run('Yesterday', 'y@mail.example', 'old', 'sales', '2026-12-24T18:29:59.000Z');
  ins.run('Early Today', 'e@mail.example', 'new', 'sales', '2026-12-24T18:31:00.000Z');

  const appA = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
  const appB = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });

  const srvA = await new Promise((r) => {
    const s = appA.listen(0, () => r(s));
  });
  const srvB = await new Promise((r) => {
    const s = appB.listen(0, () => r(s));
  });
  const baseA = `http://127.0.0.1:${srvA.address().port}`;
  const baseB = `http://127.0.0.1:${srvB.address().port}`;

  try {
    // Submit a new lead on instance A.
    const postRes = await fetch(`${baseA}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Instance A Lead', email: 'a@mail.example', message: 'Hi' }),
    });
    assert.equal(postRes.status, 201);

    // Cold/separate instance B must see BOTH "Early Today" and "Instance A Lead" = 2.
    const statsB = await fetch(`${baseB}/api/stats`).then((r) => r.json());
    assert.equal(statsB.leadsToday, 2);

    const statsA = await fetch(`${baseA}/api/stats`).then((r) => r.json());
    assert.equal(statsA.leadsToday, 2);
  } finally {
    await new Promise((r) => srvA.close(r));
    await new Promise((r) => srvB.close(r));
  }
});

test('BUG 2: leadsToday resets automatically when the IST day rolls over', async () => {
  const { createApp } = await import('../server/app.js');
  const db = openDb(':memory:');
  migrate(db);

  let now = new Date('2026-12-24T18:20:00.000Z'); // 23:50 IST Dec 24
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now });
  const srv = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    await fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Before Midnight', email: 'bm@mail.example', message: 'Hi' }),
    });
    assert.equal((await fetch(`${base}/api/stats`).then((r) => r.json())).leadsToday, 1);

    // Advance 20 minutes to 00:10 IST Dec 25 (still Dec 24 in UTC!).
    now = new Date('2026-12-24T18:40:00.000Z');
    assert.equal((await fetch(`${base}/api/stats`).then((r) => r.json())).leadsToday, 0);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// ---------------------------------------------------------------------------
// BUG 3: Slow leads list (N+1 queries)
// ---------------------------------------------------------------------------
test('BUG 3: GET /api/leads avoids N+1 queries and returns identical fields', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

  const insLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

  const baseMs = Date.parse('2026-12-20T00:00:00.000Z');
  for (let i = 0; i < 150; i++) {
    const owner = i % 2 === 0 ? 2 : null;
    const created = new Date(baseMs + i * 60_000).toISOString();
    const { lastInsertRowid } = insLead.run(`Lead ${i}`, `l${i}@mail.example`, 'msg', 'sales', owner, created);
    for (let n = 0; n < i % 4; n++) {
      insNote.run(lastInsertRowid, 2, `note ${n}`, `note ${n}`);
    }
  }

  let prepareCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    prepareCount += 1;
    return origPrepare(sql);
  };

  try {
    const res = await t.request('/api/leads', { userId: 1 });
    t.db.prepare = origPrepare;

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 150);
    // 1 query for auth (requireUser) + 1 query for leads list = 2 total (NOT 1 + 1 + 75 + 150).
    assert.ok(prepareCount <= 2, `expected <= 2 SQL queries, got ${prepareCount}`);

    // Newest lead is i = 149 (owner null, 149 % 4 = 1 note).
    assert.equal(res.body[0].name, 'Lead 149');
    assert.equal(res.body[0].owner_name, null);
    assert.equal(res.body[0].notes_count, 1);

    // Second newest is i = 148 (owner 2 = 'User 2', 148 % 4 = 0 notes).
    assert.equal(res.body[1].name, 'Lead 148');
    assert.equal(res.body[1].owner_name, 'User 2');
    assert.equal(res.body[1].notes_count, 0);
  } finally {
    t.db.prepare = origPrepare;
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// BUG 4: Cross-team data visibility (manager scope + IDOR on :id and :id/notes)
// ---------------------------------------------------------------------------
test('BUG 4: managers and members cannot list, read, or annotate unauthorized leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });

  const ins = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)');
  const salesLeadFor4 = Number(ins.run('Sales 4', 's4@mail.example', 'm', 'sales', 4).lastInsertRowid);
  const salesLeadFor5 = Number(ins.run('Sales 5', 's5@mail.example', 'm', 'sales', 5).lastInsertRowid);
  const salesUnassigned = Number(ins.run('Sales Open', 'so@mail.example', 'm', 'sales', null).lastInsertRowid);
  const accountsLead = Number(ins.run('Accounts 1', 'a1@mail.example', 'm', 'accounts', 3).lastInsertRowid);

  try {
    // Admin sees all 4.
    assert.equal((await t.request('/api/leads', { userId: 1 })).body.length, 4);

    // Sales manager sees ONLY sales leads (3), NOT accountsLead.
    const salesMgrList = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesMgrList.status, 200);
    assert.equal(salesMgrList.body.length, 3);
    assert.ok(salesMgrList.body.every((l) => l.team === 'sales'));

    // Accounts manager sees ONLY accounts leads (1).
    const accMgrList = await t.request('/api/leads', { userId: 3 });
    assert.equal(accMgrList.status, 200);
    assert.deepEqual(accMgrList.body.map((l) => l.id), [accountsLead]);

    // Direct GET /api/leads/:id must block cross-team access for sales manager.
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 2 })).status, 404);
    assert.equal((await t.request(`/api/leads/${salesLeadFor4}`, { userId: 2 })).status, 200);

    // Direct POST /api/leads/:id/notes must block cross-team writes for sales manager.
    assert.equal(
      (await t.request(`/api/leads/${accountsLead}/notes`, { userId: 2, method: 'POST', body: { text: 'Sneaky' } })).status,
      404,
    );
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(accountsLead).n, 0);

    // Member 4 can see their own and unassigned sales leads, NOT member 5's or accounts.
    assert.equal((await t.request(`/api/leads/${salesLeadFor4}`, { userId: 4 })).status, 200);
    assert.equal((await t.request(`/api/leads/${salesUnassigned}`, { userId: 4 })).status, 200);
    assert.equal((await t.request(`/api/leads/${salesLeadFor5}`, { userId: 4 })).status, 404);
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 4 })).status, 404);
    assert.equal(
      (await t.request(`/api/leads/${salesLeadFor5}/notes`, { userId: 4, method: 'POST', body: { text: 'No' } })).status,
      404,
    );

    // Admin can still read and annotate any lead.
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 1 })).status, 200);

    // Invalid lead id returns 404 safely.
    assert.equal((await t.request('/api/leads/not-a-number', { userId: 1 })).status, 404);
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// BUG 5: Lead notes disappear after migration 003
// ---------------------------------------------------------------------------
test('BUG 5: upgrading from migration 002 preserves existing note text', async () => {
  const { mkdtempSync, cpSync, rmSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  const tmpDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  try {
    // Copy only 001 and 002 to simulate production DB before 003.
    const preDir = join(tmpDir, 'pre');
    cpSync(MIGRATIONS_DIR, preDir, {
      recursive: true,
      filter: (src) => src === MIGRATIONS_DIR || readdirSync(MIGRATIONS_DIR).some((f) => src.endsWith(f) && f <= '002_notes.sql'),
    });

    const db = openDb(':memory:');
    migrate(db, preDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run('L', 'l@mail.example', 'm', 'sales').lastInsertRowid,
    );
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Important pre-migration note');

    // Now run all migrations including 003 and the new backfill migration.
    migrate(db, MIGRATIONS_DIR);

    const row = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
    assert.equal(row.body, 'Important pre-migration note');
    assert.equal(row.content, 'Important pre-migration note');

    // Also verify GET /api/leads/:id returns the preserved text.
    const { createApp } = await import('../server/app.js');
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
    const srv = await new Promise((r) => {
      const s = app.listen(0, () => r(s));
    });
    try {
      const detail = await fetch(`http://127.0.0.1:${srv.address().port}/api/leads/${leadId}`, {
        headers: { 'x-user-id': '1' },
      }).then((r) => r.json());
      assert.equal(detail.notes.length, 1);
      assert.equal(detail.notes[0].text, 'Important pre-migration note');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// BUG 6: Duplicate leads and thank-you messages
// ---------------------------------------------------------------------------
test('BUG 6: repeated and concurrent submissions with the same submission_id create one lead and one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Repeat Visitor',
    email: 'repeat@mail.example',
    message: 'Please call me',
    submission_id: 'sub-uuid-1234',
  };

  try {
    // Fire 5 concurrent requests simulating rapid double-taps across connections.
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => t.request('/api/leads', { method: 'POST', body: payload })),
    );

    const created = concurrent.filter((r) => r.status === 201);
    const duplicates = concurrent.filter((r) => r.status === 200);
    assert.equal(created.length, 1, `expected exactly 1 HTTP 201, got ${JSON.stringify(concurrent)}`);
    assert.equal(duplicates.length, 4, `expected 4 HTTP 200 duplicates, got ${JSON.stringify(concurrent)}`);

    // All responses should reference the same lead ID.
    const leadId = created[0].body.id;
    assert.ok(duplicates.every((r) => r.body.id === leadId));

    // Sequential retry with the same submission_id must also be idempotent.
    const retry = await t.request('/api/leads', { method: 'POST', body: payload });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, leadId);

    // Database must contain exactly 1 lead and 1 thank-you email.
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('BUG 6: submissions without submission_id still create separate leads', async () => {
  const t = await startTestServer();
  const r1 = await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: '1' } });
  const r2 = await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: '2' } });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.notEqual(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  await t.close();
});
