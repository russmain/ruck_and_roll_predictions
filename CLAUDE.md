# Ruck and Roll Predictions — project context

A rugby score-prediction game for a group of friends. Players tip scorelines for
fixtures, points are scored automatically, and a live leaderboard ranks everyone.
It is live now for the 2026 internationals and we are converting it to the United
Rugby Championship (URC).

## Current state

- `index.html` is the whole app: a single static page using the Firebase Web SDK
  (v10, loaded from the gstatic CDN), Firestore for shared data, and anonymous
  Firebase Auth. No build step.
- Hosted on Netlify, deployed from this GitHub repo (pushes auto-deploy).
- Firebase project is live with Firestore and Anonymous sign-in enabled, and the
  security rules below are published.
- Players sign in with no account: they pick a name and set a short PIN.

## Tech stack / architecture

- Frontend: one `index.html`, vanilla JS, no framework, no bundler.
- Data: Firestore. Reads are public; writes are gated by the rules below.
- Auth: Firebase Anonymous Auth gives every visitor a uid. Identity is name + PIN
  (see below), not a real account.
- Hosting: Netlify, continuous deploy from this repo.
- The Firebase web config lives in `index.html` (safe to be public; the rules are
  what protect the data).

## Firestore data model

- `fixtures/{id}`: `{ order:number, day:string, ko:string (ISO UTC),
  koMs:number (kickoff in epoch ms, always derived from `ko`), home:string,
  away:string, venue:string, round:string, extId:string,
  tally:"urc"|"intl", comp:string (sub-competition slug), included:bool }`
  (`koMs` is what the security rules lock picks on, so every fixture must carry it;
  the sync backfills it on any stored fixture where it is missing or stale.
  `tally` is the standings pot; `comp` is the sub-competition (navigation only);
  `included` gates whether players see the game and whether it scores. The client
  treats a fixture with `tally`/`comp`/`included` missing as `urc`/`urc`/included,
  so legacy fixtures keep working until the migration backfills them.)
- `results/{id}`: `{ home:number, away:number }`  (id matches the fixture id)
- `predictions/{fixtureId}__{player}`: `{ player:string, fixtureId:string,
  home:number, away:number, ts:number }`  (no secrets stored here; it is public)
- `players/{name}`: `{ carryIn:number, seasonCorrect:number, seasonPreds:number,
  seasonWins:number }`  (name is the doc id)
- `secrets/{name}`: `{ pinHash:string, uid:string }`  — NEVER client-readable
- `secrets/_admin`: `{ pinHash:string, uid:string }`  — the organiser
- `meta/config`: `{ round:string }`

## Identity model (name + PIN, no accounts)

- A player claims their name by writing `secrets/{name}` with
  `pinHash = SHA-256("ibc:" + name + ":" + pin)` and their current uid.
- Prediction writes are allowed only when `request.auth.uid` equals the uid stored
  in that name's `secrets` doc. The pin hash is never stored in a readable doc.
- Switching devices: re-writing `secrets/{name}` is allowed only if the submitted
  pinHash equals the stored one (proves the PIN), which re-points the uid. So
  whoever last entered the PIN holds the write token. This keeps it cross-device
  without accounts and without leaking anything.
- The organiser unlocks the Admin tab the same way via `secrets/_admin`.

## Published Firestore security rules

The full rules also live in `firestore.rules` in the repo (source of truth; the
organiser publishes them from the Firebase console). Prediction writes are gated by
`validPick`: the doc id must be `fixtureId__player`, both scores must be integers in
0–200, the caller must hold the player's name (uid matches `secrets/{player}`), and
`request.time` must be before the fixture's `koMs`, and the fixture's `included`
must be `true` — so the kickoff lock and the include gate are enforced server-side,
not just in the UI. A fixture missing `koMs`, or whose `included` is not `true`
(including legacy fixtures not yet migrated), refuses all picks. Publish the rules
only after the migration has backfilled `included:true` on the live fixtures,
otherwise every pick is refused.

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function signedIn() { return request.auth != null; }
    function adminUid() {
      return exists(/databases/$(database)/documents/secrets/_admin)
        && request.auth.uid == get(/databases/$(database)/documents/secrets/_admin).data.uid;
    }
    match /secrets/{name} {
      allow read: if false;
      allow create: if signedIn()
        && !exists(/databases/$(database)/documents/secrets/$(name))
        && request.resource.data.uid == request.auth.uid
        && request.resource.data.pinHash is string;
      allow update: if signedIn()
        && request.resource.data.pinHash == resource.data.pinHash
        && request.resource.data.uid == request.auth.uid;
      allow delete: if signedIn() && adminUid();
    }
    match /fixtures/{id} { allow read: if true; allow write: if signedIn() && adminUid(); }
    match /players/{id}  { allow read: if true; allow write: if signedIn() && adminUid(); }
    match /results/{id}  { allow read: if true; allow write: if signedIn() && adminUid(); }
    match /meta/{id}     { allow read: if true; allow write: if signedIn() && adminUid(); }
    function validPick(id) {
      let d = request.resource.data;
      let fx = get(/databases/$(database)/documents/fixtures/$(d.fixtureId)).data;
      return id == d.fixtureId + '__' + d.player
        && d.home is int && d.home >= 0 && d.home <= 200
        && d.away is int && d.away >= 0 && d.away <= 200
        && request.auth.uid == get(/databases/$(database)/documents/secrets/$(d.player)).data.uid
        && fx.included == true
        && request.time.toMillis() < fx.koMs;
    }
    match /predictions/{id} {
      allow read: if true;
      allow create, update: if signedIn() && validPick(id);
      allow delete: if false;
    }
  }
}
```

The scheduled helper (below) writes fixtures/results using the Firebase Admin SDK,
which bypasses these rules, so the rules do not need loosening for it.

## Scoring engine (DO NOT change the maths — it was validated against the original
workbook to 98% agreement and the two edge rules were confirmed by the owner)

Per match, for each player who made a prediction, given the actual result:
- Wrong winner: 0 points, UNLESS they are the only one who got the winner wrong
  while every other predictor got it right → Anti Lone Ranger, −1.
- Correct winner: base 2, then:
  - Exact scoreline: 10 in total (workbook row "Perfect Prediction"), in place of the bonuses
    below, plus Lone Ranger +2 if they were the only correct one.
  - Otherwise 2, plus bonuses:
    - aggregate error e = |predHome − actHome| + |predAway − actAway|;
      e ≤ 5 → +2, else e ≤ 10 → +1
    - closest: if e equals the minimum aggregate error among all correct-winner
      predictions → +2 (SHARED, every player tied on the minimum gets it)
    - Lone Ranger: if they are the only correct predictor (and ≥2 predicted) → +2
Round / season bonuses (the point VALUES are unchanged; they are just scoped per tally):
- Grand Slam Weekend: all games in a round-group correct (group of ≥3 games) → +2.
- Anti Grand Slam: in a completed group of ≥3 games, a player who picked EVERY game
  and got EVERY winner wrong → −2. A missed pick in the group means it does not apply.
- Both are computed per round-GROUP, keyed by comp+round (`groupKey`), so round
  numbers never collide between sub-competitions. Knockout/loose games with no round
  number group by the Saturday of their week. `grandSlam`/`antiGrandSlam` share
  `roundSweepFx`, and `season` applies both at the same point, so Table and worm agree.
- Rock Solid: +2 to the highest correct-call percentage, awarded once PER TALLY at
  that tally's season end (all its included fixtures resulted). Percentage = correct
  winners / predictions made across the tally's included fixtures; a tie is broken by
  prediction wins (closest pick). Games without a result do not count.

Standings are per tally: `season(tally)` walks that tally's included finished games
(Internationals sums across all its comps). `leaderboard(tally)` ranks from it, and
the worm draws from the same `season(tally)`, so they always agree. Both the Table and
worm show only the active tally. `scoreDetail` (per-match points) is unchanged and
tally-agnostic. Reuse the maths as-is.

## The task: convert to the URC + fully automatic fixtures and results

1. Round-by-round UI. The URC is a long league (16 teams, ~18 rounds), so the
   Predictions tab must show one round at a time with round navigation, not one
   long list. Group fixtures by their `round` field.
2. Load the full season of URC fixtures, and keep them in sync (fixtures get
   postponed/rescheduled, so a re-sync must update dates and venues).
3. Fully automatic: a scheduled Netlify function (`netlify/functions/sync-urc.mjs`)
   runs every few hours and pulls fixtures and results for all configured
   competitions (URC plus the internationals) from TheSportsDB, upserting them into
   Firestore via the Firebase Admin SDK. It works through (competition, round) tasks
   inside a ~22s budget — hot tasks first, the rest rotating from a cursor in
   meta/sync — so it stays under Netlify's 30s cap and the feed's rate limit. Store
   each fixture's external match id so upserts match the right row.
4. Keep the manual results entry in the Admin tab as a fallback/override.
5. Players: keep the same eleven names and the Admin "Add player" box, but reset
   everyone to zero (carryIn and the season stats all 0) for the new competition.
6. Scoring rules stay exactly as above.

## Admin (organiser-only, behind the PIN)

The Admin tab is scoped by the header tally/sub-competition switcher (same `activeTally`
/`activeComp` as the rest of the app). Its "Results & included games" card lists that
scope from `adminFx()` — which, unlike `viewFx()`, keeps EXCLUDED fixtures visible so
they can be turned back on. Each row has the score inputs (manual result override, wins
over a feed result) and an include/exclude toggle that writes `included` to the fixture
(organiser-only by the rules). Tier-1-vs-tier-1 games are flagged with a "TIER 1" label
and sorted first, using the `TIER1` nations list — a visual hint only, never a gate, and
nothing is auto-excluded. "Add a one-off test" writes a fixture `{tally:'intl',
comp:'test', included:true}` with `koMs` from the entered local kickoff, for
internationals the feed does not carry.

## Data feed: TheSportsDB (league ids and seasons confirmed Dec 2026)

The scheduled function (`netlify/functions/sync-urc.mjs`) pulls from TheSportsDB
`eventsround.php` (the only coverage endpoint the free key "123" serves; set
`THESPORTSDB_KEY` in Netlify for a premium key). The `COMPETITIONS` array in that
file is the single source of truth — `{slug,name,leagueId,season,tally,rounds}`:

| slug | league | id | season | tally |
|------|--------|----|--------|-------|
| urc | United Rugby Championship | 4446 | 2026-2027 | urc |
| six-nations | Six Nations | 4714 | 2027 | intl |
| rugby-champ | The Rugby Championship | 4986 | 2026 | intl |
| nations-champ | Nations Championship | 5852 | 2026 | intl |
| world-cup | Rugby World Cup | 4574 | 2027 | intl |

Every competition syncs with `included:true` (no curation at sync time). URC, Six
Nations and the World Cup return fixtures for the seasons above; the Rugby
Championship and Nations Championship are biennial/seasonal, so their feed "current
season" is 2026 — bump the `season` in the config when the feed lists the next
edition. The feed suffixes international nations with " Rugby" ("Ireland Rugby"),
which `teamFor` strips for `intl`; URC club names use `TEAM_MAP`. Each fixture stores
its `extId` (TheSportsDB event id) so re-syncs update rather than duplicate, and
`tally`/`comp`/`included` are written only when a row is created, so a re-sync never
disturbs the organiser's include/exclude choice or a manual result.

## Secrets / deploy notes

- The scheduled function needs a Firebase service account key. Create one in the
  Firebase console (Project settings → Service accounts → Generate new private key)
  and store it as a Netlify environment variable (e.g. base64-encoded JSON), never
  in the repo.
- Netlify scheduled functions consume a little Netlify credit; a light schedule
  (every few hours) should stay inside the free monthly allowance. Keep an eye on it.
- Everything deploys on push to this repo.

## Gotchas

- Free data feeds occasionally mislabel or miss a game, and team names must be
  matched to ours — hence the manual override and the name map.
- Kickoff times are stored in UTC and shown in each viewer's local time with London
  time in brackets.
- Test the function locally with `netlify dev` before pushing.
