// Scheduled Netlify function: sync rugby fixtures and results from TheSportsDB into Firestore,
// using the Firebase Admin SDK (which bypasses the security rules).
//
// Covers two standings tallies. "urc" is the United Rugby Championship. "intl" collates every
// international: Six Nations, The Rugby Championship, the Nations Championship, the World Cup and
// (added by hand in Admin) one-off tests. Each competition syncs with included:true — there is no
// curation at sync time; the organiser can toggle a fixture off in Admin and the sync never
// overrides that choice, nor a result entered by hand.
//
// Env vars (set in Netlify, never in the repo):
//   FIREBASE_SERVICE_ACCOUNT  base64-encoded service-account JSON (required)
//   THESPORTSDB_KEY           TheSportsDB API key (optional; falls back to the free test key "123")
//   DRY_RUN=1                 fetch and report only, write nothing (local testing; needs no Firebase key)
//
// Netlify caps scheduled functions at ~30s and the free TheSportsDB key is rate limited, so each run
// works through (competition, round) tasks one request at a time inside a time budget:
//   1. "hot" tasks first: per competition, the earliest round with an unresulted game and the next one
//      (and round 1 of a competition we hold no fixtures for yet, to discover it);
//   2. then the rest, rotating from a cursor stored in meta/sync, so every task is refreshed over a
//      few runs.
//
// Fixtures are upserted by external match id (extId): postponements and venue changes update the
// existing row instead of duplicating it. tally/comp/included are set only when a row is first
// created, so a re-sync never disturbs the organiser's include/exclude choice. Results are written
// only for finished games and never over a manual result (feed results carry src:'feed').

// Each competition: {slug,name,leagueId,season,tally,rounds}. Confirmed on TheSportsDB (Dec 2026);
// bump a season when the feed lists the next edition (e.g. rugby-champ -> '2027' once published).
const COMPETITIONS = [
  { slug: 'urc',           name: 'United Rugby Championship', leagueId: '4446', season: '2026-2027', tally: 'urc',  rounds: 18 },
  { slug: 'six-nations',   name: 'Six Nations',               leagueId: '4714', season: '2027',      tally: 'intl', rounds: 5 },
  { slug: 'rugby-champ',   name: 'The Rugby Championship',    leagueId: '4986', season: '2026',      tally: 'intl', rounds: 6 },
  { slug: 'nations-champ', name: 'Nations Championship',      leagueId: '5852', season: '2026',      tally: 'intl', rounds: 6 },
  { slug: 'world-cup',     name: 'Rugby World Cup',           leagueId: '4574', season: '2027',      tally: 'intl', rounds: 8 },
];

const FINISHED = new Set(['FT', 'AET', 'Match Finished']);
const SPACING_MS = 2000;           // pause between feed requests (free key rate limit)
const BUDGET_MS = 22000;           // stay inside Netlify's 30s scheduled-function limit
const VOLATILE = ['extId', 'round', 'ko', 'koMs', 'home', 'away', 'venue', 'day']; // feed-owned fields; NOT tally/comp/included

export const config = { schedule: '0 */3 * * *' }; // every 3 hours, UTC

// URC: feed club name -> our name. Everything else passes through (trimmed).
const TEAM_MAP = {
  'Sharks': 'The Sharks', 'Cardiff': 'Cardiff Rugby', 'Glasgow Warriors': 'Glasgow',
  'Edinburgh Rugby': 'Edinburgh', 'Benetton Rugby': 'Benetton', 'Zebre Parma': 'Zebre',
  'Emirates Lions': 'Lions', 'Vodacom Bulls': 'Bulls', 'DHL Stormers': 'Stormers',
};
// Internationals: the feed suffixes nations with " Rugby" ("Ireland Rugby"); we drop it so names
// match ours and the Admin tier-1 list. INTL_TEAM_MAP holds any exceptions.
const INTL_TEAM_MAP = {};
function teamFor(name, tally) {
  const t = String(name || '').trim();
  if (tally === 'intl') return INTL_TEAM_MAP[t] || t.replace(/ Rugby$/, '').trim();
  return TEAM_MAP[t] || t;
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : null));
const compOf = (f) => (f && f.comp) || 'urc';

// Pure: one feed event (+ its competition) -> the feed-owned fixture fields (null if unusable).
export function toFixture(e, comp = {}) {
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
    home: teamFor(e.strHomeTeam, comp.tally),
    away: teamFor(e.strAwayTeam, comp.tally),
    venue: String(e.strVenue || '').trim(),
  };
}

// Pure: one feed event -> {home, away} if the game is finished with both scores, else null.
export function toResult(e) {
  if (!FINISHED.has(String(e.strStatus || ''))) return null;
  const home = intOrNull(e.intHomeScore), away = intOrNull(e.intAwayScore);
  return home === null || away === null ? null : { home, away };
}

// Pure: start-of-run repairs across the whole store, so one run covers every fixture:
//  - koMs missing or out of step with ko (the rules lock on koMs);
//  - legacy fixtures with no tally (pre-migration) -> tally/comp/included = urc/urc/true.
// A fixture already carrying tally is left alone, so an organiser's included choice is never reset.
export function startupFixes(fixtureDocs) {
  const out = [];
  fixtureDocs.forEach((f, id) => {
    const patch = {};
    const ms = Date.parse(f && f.ko);
    if (Number.isFinite(ms) && f.koMs !== ms) patch.koMs = ms;
    if (f && f.tally === undefined) { patch.tally = 'urc'; patch.comp = 'urc'; patch.included = true; }
    if (Object.keys(patch).length) out.push({ id, patch });
  });
  return out;
}

async function fetchRound(key, leagueId, season, round) {
  const url = `https://www.thesportsdb.com/api/v1/json/${encodeURIComponent(key)}/eventsround.php?id=${leagueId}&r=${round}&s=${encodeURIComponent(season)}`;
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
  return null; // failed; caller skips this task and keeps what is already stored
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

// Every (competition, round) the sync can fetch, in a stable order the cursor rotates through.
const ALL_TASKS = COMPETITIONS.flatMap((c) =>
  Array.from({ length: c.rounds }, (_, i) => ({ c, r: i + 1, key: c.slug + '#' + (i + 1) })));

// The tasks to do first: per competition, the earliest unresulted round and the next, plus round 1
// of any competition we hold no fixtures for yet.
function hotTaskKeys(fixtureDocs, resultDocs) {
  const hot = new Set();
  for (const c of COMPETITIONS) {
    const mine = [...fixtureDocs.entries()].filter(([, f]) => compOf(f) === c.slug);
    if (!mine.length) { hot.add(c.slug + '#1'); continue; }
    const open = mine.filter(([id]) => !resultDocs.has(id)).map(([, f]) => parseInt(f.round, 10)).filter(Number.isFinite);
    if (!open.length) continue;
    const minOpen = Math.min(...open);
    [minOpen, minOpen + 1].forEach((r) => { if (r >= 1 && r <= c.rounds) hot.add(c.slug + '#' + r); });
  }
  return hot;
}

export async function runSync({ dryRun = false } = {}) {
  const started = Date.now();
  const key = process.env.THESPORTSDB_KEY || '123';
  const log = { dryRun, startupFixed: 0, fixturesWritten: 0, resultsWritten: 0, resultsSkippedManual: 0, synced: [], failed: [], unknownTeams: [] };

  let db = null, fixtureDocs = new Map(), resultDocs = new Map(), cursor = 0;
  if (!dryRun || process.env.FIREBASE_SERVICE_ACCOUNT) {
    db = await openDb();
    const [fs, rs, sync] = await Promise.all([
      db.collection('fixtures').get(), db.collection('results').get(), db.doc('meta/sync').get(),
    ]);
    fs.forEach((d) => fixtureDocs.set(d.id, d.data()));
    rs.forEach((d) => resultDocs.set(d.id, d.data()));
    cursor = (sync.exists && Number(sync.data().cursor)) || 0;
  }

  // Start-of-run repairs (koMs + legacy migration) across the whole store, batched.
  const fixes = startupFixes(fixtureDocs);
  for (let i = 0; i < fixes.length; i += 400) {
    const part = fixes.slice(i, i + 400);
    if (db && !dryRun) {
      const b = db.batch();
      part.forEach(({ id, patch }) => b.update(db.collection('fixtures').doc(id), patch));
      await b.commit();
    }
    part.forEach(({ id, patch }) => fixtureDocs.set(id, { ...fixtureDocs.get(id), ...patch }));
  }
  log.startupFixed = fixes.length;

  const byExt = new Map();
  fixtureDocs.forEach((v, id) => { if (v.extId) byExt.set(String(v.extId), id); });
  const urcTeams = new Set([...fixtureDocs.values()].filter((f) => compOf(f) === 'urc').flatMap((f) => [f.home, f.away]));

  // Task order: hot first, then the rest rotating from the cursor.
  const hot = hotTaskKeys(fixtureDocs, resultDocs);
  const hotTasks = ALL_TASKS.filter((t) => hot.has(t.key));
  const cold = [];
  for (let i = 0; i < ALL_TASKS.length; i++) { const t = ALL_TASKS[(cursor + i) % ALL_TASKS.length]; if (!hot.has(t.key)) cold.push(t); }
  const order = [...hotTasks, ...cold];

  let coldDone = 0;
  for (const task of order) {
    if (Date.now() - started + SPACING_MS + 8000 > BUDGET_MS && log.synced.length) break;
    const events = await fetchRound(key, task.c.leagueId, task.c.season, task.r);
    if (events === null) { log.failed.push(task.key); await sleep(SPACING_MS); continue; }
    log.synced.push(task.key);
    if (!hot.has(task.key)) coldDone++;

    const batch = db && !dryRun ? db.batch() : null;
    let ops = 0;
    for (const e of events) {
      const base = toFixture(e, task.c);
      if (!base) continue;
      if (task.c.tally === 'urc' && urcTeams.size && (!urcTeams.has(base.home) || !urcTeams.has(base.away))) {
        for (const t of [base.home, base.away]) if (!urcTeams.has(t) && !log.unknownTeams.includes(t)) log.unknownTeams.push(t);
      }
      const id = byExt.get(base.extId) || 'u' + base.extId;
      const have = fixtureDocs.get(id);
      const changed = !have || VOLATILE.some((k) => have[k] !== base[k]);
      if (changed) {
        // New rows get tally/comp/included; existing rows get only the feed-owned fields (merge),
        // so the organiser's include/exclude choice is preserved.
        const doc = have ? base : { ...base, order: Math.floor(base.koMs / 1000), tally: task.c.tally, comp: task.c.slug, included: true };
        if (batch) batch.set(db.collection('fixtures').doc(id), doc, { merge: true });
        fixtureDocs.set(id, { ...(have || {}), ...doc }); byExt.set(base.extId, id);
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

  if (db && !dryRun && coldDone) await db.doc('meta/sync').set({ cursor: (cursor + coldDone) % ALL_TASKS.length, ts: Date.now() }, { merge: true });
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
