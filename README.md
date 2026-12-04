# Ruck and Roll Predictions (URC 2026/27)

Static page (`index.html`, Firebase + Firestore) plus one scheduled Netlify function.

## Automatic fixtures and results: `netlify/functions/sync-urc.mjs`

Runs every 3 hours, pulls the URC from TheSportsDB (league 4446) and upserts into Firestore with the
Firebase Admin SDK. Fixtures are matched on their external id (`extId`), so reschedules update in place.
Results are written for finished games only, and never over a result entered by hand in the Admin tab.
Each run is time-boxed (Netlify caps scheduled functions at ~30s): the current round and the next two
first, then the other rounds in rotation.

### Netlify environment variables

| Name | Value |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | base64 of the service-account JSON (Firebase console → Project settings → Service accounts → Generate new private key). Windows PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("key.json"))` |
| `THESPORTSDB_KEY` | optional; the free test key `123` is used if unset |

### Test locally

```
npm install
DRY_RUN=1 node -e "import('./netlify/functions/sync-urc.mjs').then(m=>m.runSync({dryRun:true})).then(r=>console.log(r))"
```

`DRY_RUN` reads the live feed and writes nothing. With `FIREBASE_SERVICE_ACCOUNT` set it also compares
against Firestore. Use `netlify dev` and `netlify functions:invoke sync-urc` for the real thing.

## First-time data load

Admin tab → unlock with the organiser PIN → "Load URC season & reset players". Then the first sync run
fills in the results of games already played (they show their score and are locked).
