# Re:Zero Reader

Personal PWA that reads the Witch Cult Translations Re:Zero web novel aloud. Vanilla JS (ES modules,
no build step) in `public/`, Cloudflare Pages Functions in `functions/` + `shared/`, KV (chapter cache),
D1 (`sync` table: synced settings), R2 (generated audio; downloaded chapter pages, so a `PARSER_VERSION` bump re-parses without re-downloading), Google Cloud TTS. See README.md for details.

- **Witch Cult closed (Dec 2026)**: its TOC is frozen in `shared/wct-toc.js`; its chapters exist only as the pages
  saved in R2 `pages/` plus the backup `archive/wct-2026-12-19/pages/`. Never delete or overwrite them (README "Source coverage").
- **Deploy**: pushing to `main` deploys to Cloudflare Pages (`.github/workflows/deploy.yml`). Changes go
  straight to `main`; no review step. Bump `APP_VERSION` in `public/js/app.js` (`YYYY-MM-DD.N`) with
  user-visible changes.
- **Synced settings**: one D1 row per (hash of sync code, field). Fields: `progress`, `rules`, `prefs`,
  `cloud` (cloud voice cast `{roles, cast}`; cast entries `{voice, pitch (semitones), rate, aliases?, auto?, traits?}`),
  `casting` (the speaker casting page's pass: mode, order, skipped/re-examined labels, blank-slate backup).
  Last write wins by `updatedAt`. Read/write them with `scripts/reader-api.mjs` (uses `REZERO_SYNC_CODE`),
  never by hand-hashing the code. Never print or commit a sync code.
- **Preset cast**: `PRESET_CAST` in `public/js/presets.js`, applied by Voices → Cloud voices → Apply preset cast.
- **Speaker casting** (`public/casting.html`, README "Speaker casting"): every speaker label one at a time → alias or
  a traits-based voice profile (`pickVoice` in `public/js/casting-core.js`). Its data (label counts + a few lines each)
  is pre-gathered by `node scripts/speakers.mjs` into R2 `speakers/`, served owner-only by `shared/speakers.js`;
  rerun it after new chapters. Tests: `node --test scripts/casting-test.mjs`.
- **Machine translation** (README Phase 6): chapters missing in English are translated from the Japanese web novel
  (syosetu n2267be) by Claude Sonnet 5.5: `shared/syosetu.js` (gaps), `shared/mtl.js` (translation),
  `shared/mtl-guide.js` (WCT style guide, regenerate with `node scripts/mtl-guide.mjs`). Engine: DeepL
  (`shared/deepl.js`) when the `DEEPL_API_KEY` Pages secret is set: Claude first reads the Japanese (`shared/labels.js`;
  replies with line numbers, speaker names and pronouns only; needs `ANTHROPIC_API_KEY`), then DeepL translates with that
  as context, then Claude checks names and pronouns against the Japanese (`shared/checks.js`; small corrections only); else Claude (`ANTHROPIC_API_KEY`). No fallback model and no retry after a Claude decline. When DeepL's free characters run out, parts fall through to Google, Azure, then Amazon
  free tiers (`shared/mt-others.js`, README "When DeepL runs out"). DeepL API Free
  allows one glossary per account. Locked behind cloud voice access (same `OWNER_NS` check as audio).
  CLI `node scripts/mtl.mjs` (status / translate / relabel / reassemble / sources / eval / eval-set against WCT through
  the server's keys). syosetu blocks the server: `sources` hands it the Japanese from here;
  offline tests `node scripts/mtl-test.mjs`. Eval output and `.r2/` hold chapter text: never commit them.
- **Desktop program** (`desktop/`, Windows, README "Desktop program"): any change to `desktop/` must bump the version in
  `desktop/package.json`, or installed copies won't update themselves (electron-updater reads `/api/desktop/latest.yml`).
- Voices: WaveNet by default (cheapest); avoid `en-US-Wavenet-B` (no Neural2 twin). Chirp 3: HD voices have no pitch.
- **Parser changes** (README "Changing the parser"): `node scripts/parse-test.mjs`, then `node scripts/parse-check.mjs`
  (offline re-parse of every chapter, before vs after, counts only) and after deploying `node scripts/parse-check.mjs clear`
  (drops the changed chapters' cached parses instead of bumping `PARSER_VERSION`). Rerun `node scripts/speakers.mjs` after.
- Local dev: `node dev/server.mjs` (port 8787). Scratch files go in `.routine/` (gitignored).
