// Scheduled Netlify function: sync URC 2026/27 fixtures and results from TheSportsDB
// into Firestore, using the Firebase Admin SDK (which bypasses the security rules).
//
// Env vars (set in Netlify, never in the repo):
//   FIREBASE_SERVICE_ACCOUNT  base64-encoded service-account JSON (required)
//   THESPORTSDB_KEY           TheSportsDB API key (optional; falls back to the free test key "123")
//   DRY_RUN=1                 fetch and report only, write nothing (local testing; needs no Firebase key)
//
// Netlify caps scheduled functions at ~30s and the free TheSportsDB key is rate limited, so each
// run works through rounds one request at a time inside a time budget:
//   1. "hot" rounds first: the first round with an unresulted game, and the next two;
//   2. then the remaining rounds, rotating from a cursor stored in meta/sync,
//      so every round is refreshed within a few runs.
//
// Fixtures are upserted by external match id (extId), so postponements and venue changes update the
// existing row instead of duplicating it. Results are written only for finished games, and never over
// a result an organiser entered by hand in Admin (feed results carry src:'feed'; manual ones do not).

const LEAGUE_ID = '4446';          // United Rugby Championship
const SEASON = '2026-2027';
const TOTAL_ROUNDS = 18;
const FINISHED = new Set(['FT', 'AET', 'Match Finished']);
const SPACING_MS = 2000;           // pause between feed requests (free key rate limit)
const BUDGET_MS = 22000;           // stay inside Netlify's 30s scheduled-function limit

export const config = { schedule: '0 */3 * * *' }; // every 3 hours, UTC

// Feed team name -> our team name. Everything else passes through unchanged (trimmed).
// Add an entry here if the feed ever labels a club differently from the app.
const TEAM_MAP = {
  'Sharks': 'The Sharks',
  'Cardiff': 'Cardiff Rugby',
  'Glasgow Warriors': 'Glasgow',
  'Edinburgh Rugby': 'Edinburgh',
  'Benetton Rugby': 'Benetton',
  'Zebre Parma': 'Zebre',
  'Emirates Lions': 'Lions',
  'Vodacom Bulls': 'Bulls',
  'DHL Stormers': 'Stormers',
};
const team = (n) => { const t = String(n || '').trim(); return TEAM_MAP[t] || t; };

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : null));

// Pure: one feed event -> the fixture fields we store (null if unusable).
export function toFixture(e) {
  if (!e || !e.idEvent || !e.strTimestamp || !e.strHomeTeam || !e.strAwayTeam) return null;
  const ko = e.strTimestamp.endsWith('Z') ? e.strTimestamp : e.strTimestamp + 'Z'; // feed times are UTC
  const d = new Date(ko);
  if (Number.isNaN(d.getTime())) return null;
  return {
    extId: String(e.idEvent),
    round: String(e.intRound),
    day: `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`,
    ko,
    koMs: d.getTime(),               // always derived from ko; the security rules lock picks on it
    home: team(e.strHomeTeam),
    away: team(e.strAwayTeam),
    venue: String(e.strVenue || '').trim(),
  };
}

// Pure: one feed event -> {home, away} if the game is finished with both scores, else null.
export function toResult(e) {
  if (!FINISHED.has(String(e.strStatus || ''))) return null;
  const home = intOrNull(e.intHomeScore), away = intOrNull(e.intAwayScore);
  return home === null || away === null ? null : { home, away };
}

// Pure: stored fixtures (Map id -> data) whose koMs is missing or does not match ko -> [{id, koMs}].
// A fixture with an unparseable ko is left alone (no koMs means the rules refuse picks on it).
export function koMsFixes(fixtureDocs) {
  const out = [];
  fixtureDocs.forEach((f, id) => {
    const ms = Date.parse(f && f.ko);
    if (Number.isFinite(ms) && f.koMs !== ms) out.push({ id, koMs: ms });
  });
  return out;
}

async function fetchRound(key, round) {
  const url = `https://www.thesportsdb.com/api/v1/json/${encodeURIComponent(key)}/eventsround.php?id=${LEAGUE_ID}&r=${round}&s=${SEASON}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const text = await res.text();
      if (text.trim().startsWith('{')) return JSON.parse(text).events || []; // null events = empty round
      // non-JSON body is the feed's rate limiter ("error code: 1015") or a key error
      if (attempt === 0) await sleep(4000);
    } catch (err) {
      if (attempt === 0) await sleep(2000);
    }
  }
  return null; // failed; caller skips this round and keeps what is already stored
}

async function openDb() {
  const { initializeApp, cert, getApps } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!b64) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const sa = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  if (!getApps().length) initializeApp({ credential: cert(sa) });
  return getFirestore();
}

export async function runSync({ dryRun = false } = {}) {
  const started = Date.now();
  const key = process.env.THESPORTSDB_KEY || '123';
  const log = { dryRun, koMsFixed: 0, fixturesWritten: 0, resultsWritten: 0, resultsSkippedManual: 0, roundsSynced: [], roundsFailed: [], unknownTeams: [] };

  let db = null, fixtureDocs = new Map(), resultDocs = new Map(), cursor = 1;
  if (!dryRun || process.env.FIREBASE_SERVICE_ACCOUNT) {
    db = await openDb();
    const [fs, rs, sync] = await Promise.all([
      db.collection('fixtures').get(), db.collection('results').get(), db.doc('meta/sync').get(),
    ]);
    fs.forEach((d) => fixtureDocs.set(d.id, d.data()));
    rs.forEach((d) => resultDocs.set(d.id, d.data()));
    cursor = (sync.exists && sync.data().cursor) || 1;
  }

  // Backfill koMs across the whole stored season first, so one run covers every fixture,
  // not just the rounds fetched below.
  const fixes = koMsFixes(fixtureDocs);
  for (let i = 0; i < fixes.length; i += 400) {
    const part = fixes.slice(i, i + 400);
    if (db && !dryRun) {
      const b = db.batch();
      part.forEach(({ id, koMs }) => b.update(db.collection('fixtures').doc(id), { koMs }));
      await b.commit();
    }
    part.forEach(({ id, koMs }) => fixtureDocs.set(id, { ...fixtureDocs.get(id), koMs }));
  }
  log.koMsFixed = fixes.length;
  const byExt = new Map();
  fixtureDocs.forEach((v, id) => { if (v.extId) byExt.set(String(v.extId), id); });

  // Round order: hot rounds, then the rest rotating from the cursor.
  let firstOpen = 1;
  const open = [...fixtureDocs.entries()].filter(([id, f]) => !resultDocs.has(id)).map(([, f]) => parseInt(f.round, 10)).filter(Number.isFinite);
  if (open.length) firstOpen = Math.min(...open);
  const hot = [firstOpen, firstOpen + 1, firstOpen + 2].filter((r) => r >= 1 && r <= TOTAL_ROUNDS);
  const cold = [];
  for (let i = 0; i < TOTAL_ROUNDS; i++) { const r = ((cursor - 1 + i) % TOTAL_ROUNDS) + 1; if (!hot.includes(r)) cold.push(r); }
  const order = [...hot, ...cold];

  const knownTeams = new Set([...fixtureDocs.values()].flatMap((f) => [f.home, f.away]));
  let lastColdDone = null;

  for (const round of order) {
    if (Date.now() - started + SPACING_MS + 8000 > BUDGET_MS && log.roundsSynced.length) break;
    const events = await fetchRound(key, round);
    if (events === null) { log.roundsFailed.push(round); await sleep(SPACING_MS); continue; }
    log.roundsSynced.push(round);
    if (!hot.includes(round)) lastColdDone = round;

    const batch = db && !dryRun ? db.batch() : null;
    let ops = 0;
    for (const e of events) {
      const fx = toFixture(e);
      if (!fx) continue;
      if (knownTeams.size && (!knownTeams.has(fx.home) || !knownTeams.has(fx.away))) {
        for (const t of [fx.home, fx.away]) if (!knownTeams.has(t) && !log.unknownTeams.includes(t)) log.unknownTeams.push(t);
      }
      const id = byExt.get(fx.extId) || 'u' + fx.extId;
      const have = fixtureDocs.get(id);
      const changed = !have || ['extId', 'round', 'ko', 'koMs', 'home', 'away', 'venue', 'day'].some((k) => have[k] !== fx[k]);
      if (changed) {
        const doc = have ? fx : { ...fx, order: Math.floor(new Date(fx.ko).getTime() / 1000) }; // new rows only; client sorts by ko
        if (batch) batch.set(db.collection('fixtures').doc(id), doc, { merge: true });
        fixtureDocs.set(id, { ...(have || {}), ...doc }); byExt.set(fx.extId, id);
        log.fixturesWritten++; ops++;
      }
      const res = toResult(e);
      if (res) {
        const cur = resultDocs.get(id);
        if (cur && cur.src !== 'feed') log.resultsSkippedManual++;                 // organiser override wins
        else if (!cur || cur.home !== res.home || cur.away !== res.away) {
          if (batch) batch.set(db.collection('results').doc(id), { ...res, ts: Date.now(), src: 'feed' });
          resultDocs.set(id, { ...res, src: 'feed' });
          log.resultsWritten++; ops++;
        }
      }
    }
    if (batch && ops) await batch.commit();
    await sleep(SPACING_MS);
  }

  if (db && !dryRun && lastColdDone) await db.doc('meta/sync').set({ cursor: (lastColdDone % TOTAL_ROUNDS) + 1, ts: Date.now() }, { merge: true });
  log.ms = Date.now() - started;
  return log;
}

export default async () => {
  try {
    const log = await runSync({ dryRun: process.env.DRY_RUN === '1' });
    console.log('sync-urc', JSON.stringify(log));
    return new Response(JSON.stringify(log), { status: 200, headers: { 'content-type': 'application/json' } });
  } catch (err) {
    console.error('sync-urc failed:', err && err.message);
    return new Response('sync-urc failed: ' + (err && err.message), { status: 500 });
  }
};
