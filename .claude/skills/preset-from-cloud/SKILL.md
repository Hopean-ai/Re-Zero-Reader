---
name: preset-from-cloud
description: Make the app's default (preset) cloud cast match the cloud cast synced for the sync code in REZERO_SYNC_CODE, then commit and deploy. Use when asked to update, refresh or sync the preset/default cast from the cloud settings.
disable-model-invocation: true
---

# Update the preset cast from the account's cloud cast

The preset cast is `PRESET_CAST` in `public/js/presets.js` (what **Apply preset cast** applies).
The account's cloud cast is the `cloud` field stored in D1 under the hash of the sync code.
`scripts/reader-api.mjs` reads it through the live app's `/api/sync`, which does the hashing.
Never print, log or commit the sync code.

## Steps

1. Get the latest code: `git fetch origin main && git checkout main && git reset --hard origin/main`.
2. `node scripts/reader-api.mjs check`
   - If it fails, stop and report the error (missing `REZERO_SYNC_CODE`, blocked network, bad code).
   - If `cloud` is "not stored", stop and report that this account has no cloud cast.
3. Safety check before overwriting: `node scripts/reader-api.mjs get cloud --out .routine/cloud.json`
   and count its cast profiles. If the cloud cast has fewer than half as many profiles as the
   current preset (141 at the time of writing; count `PRESET_CAST.cast` in `public/js/presets.js`),
   it was probably reset in the app. Stop without changing anything and report the two counts.
4. `node scripts/reader-api.mjs write-preset --bump-version`
   - "Nothing to change": stop and report that the preset already matches.
   - Otherwise it rewrites `PRESET_CAST` (roles the account never set keep the preset's), bumps
     `APP_VERSION` in `public/js/app.js`, and prints what was added, removed and changed.
5. Verify: `node --check public/js/presets.js` and
   `node -e "import('./public/js/presets.js').then(m => console.log(Object.keys(m.PRESET_CAST.cast).length))"`.
   `git diff --stat` must show only `public/js/presets.js` and `public/js/app.js`.
6. Commit directly to `main` and push (a push to `main` deploys the site):
   message `Update preset cast from cloud cast` with a short body listing the added, removed and
   changed profiles from step 4. If the push is rejected, `git pull --rebase origin main` and push again.

## Report

One short paragraph: the new APP_VERSION, profile count, and the added/removed/changed names.
