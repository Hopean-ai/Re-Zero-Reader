# Re:Zero Reader

Personal PWA that reads the Witch Cult Translations Re:Zero web novel aloud. Vanilla JS (ES modules,
no build step) in `public/`, Cloudflare Pages Functions in `functions/` + `shared/`, KV (chapter cache),
D1 (`sync` table: synced settings), R2 (generated audio), Google Cloud TTS. See README.md for details.

- **Deploy**: pushing to `main` deploys to Cloudflare Pages (`.github/workflows/deploy.yml`). Changes go
  straight to `main`; no review step. Bump `APP_VERSION` in `public/js/app.js` (`YYYY-MM-DD.N`) with
  user-visible changes.
- **Synced settings**: one D1 row per (hash of sync code, field). Fields: `progress`, `rules`, `prefs`,
  `cloud` (cloud voice cast `{roles, cast}`; cast entries `{voice, pitch (semitones), rate, aliases?, auto?}`).
  Last write wins by `updatedAt`. Read/write them with `scripts/reader-api.mjs` (uses `REZERO_SYNC_CODE`),
  never by hand-hashing the code. Never print or commit a sync code.
- **Preset cast**: `PRESET_CAST` in `public/js/presets.js`, applied by Voices → Cloud voices → Apply preset cast.
- Voices: WaveNet by default (cheapest); avoid `en-US-Wavenet-B` (no Neural2 twin). Chirp 3: HD voices have no pitch.
- Local dev: `node dev/server.mjs` (port 8787). Scratch files go in `.routine/` (gitignored).
