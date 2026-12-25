const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SALES_HEAD = 'sales-head@leaddesk.example';

// Returns the YYYY-MM-DD calendar date in IST (UTC+05:30) for a given instant.
export function istDateString(date = new Date()) {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// Returns explicit IST day boundaries as UTC Date objects (safe regardless of server TZ).
export function istDayBounds(ymd) {
  const start = new Date(`${ymd}T00:00:00.000+05:30`);
  const end = new Date(`${ymd}T23:59:59.999+05:30`);
  const endExclusive = new Date(start.getTime() + DAY_MS);
  return { ymd, start, end, endExclusive };
}

// The daily summary covers "yesterday" in India (IST).
export function digestWindow(now = new Date()) {
  const ymd = istDateString(new Date(now.getTime() - DAY_MS));
  const { start, end } = istDayBounds(ymd);
  return { ymd, start, end };
}

export async function runDigest(db, mailer, now = new Date()) {
  const { ymd, start } = digestWindow(now);
  const { endExclusive } = istDayBounds(ymd);
  const leads = db
    .prepare('SELECT id, name, email, team, created_at FROM leads WHERE created_at >= ? AND created_at < ? ORDER BY created_at')
    .all(start.toISOString(), endExclusive.toISOString());

  const lines = leads.map((l) => `- ${l.name} (${l.email}), ${l.team}`);
  const body = leads.length ? `${leads.length} new leads on ${ymd}:\n${lines.join('\n')}` : `No new leads on ${ymd}.`;
  await mailer.send({ to: SALES_HEAD, subject: `Lead summary for ${ymd}`, body });

  return { date: ymd, count: leads.length, leads };
}
