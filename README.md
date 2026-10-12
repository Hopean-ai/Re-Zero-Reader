# Re:Zero Web Novel Reader — Phases 1, 2, 4 & 5

Phase 1 turns the Witch Cult Translations table of contents and chapters into clean, structured JSON
that later phases (reader, TTS, progress sync, generated audio) consume.

## Phase 2: the reader (public/index.html)

Installable PWA (Safari → Share → Add to Home Screen; Chrome/Edge → Install). Device voices via the Web Speech API — $0.

- Read-aloud with line highlighting, follow-along scrolling, tap any paragraph to jump there
- Character voices: narrator, unnamed dialogue, "???" voices, and one voice + pitch + speed per named character.
  New characters are auto-cast (least-used voice of the right gender, distinct pitch); any edit sticks.
- Pronunciation list (editable, testable) applied only to spoken text
- Auto-advance into the next chapter (next chapter prefetched at 70%), chapter titles read aloud
- Speed control, themes (dark/sepia/light), text size, screen wake lock, keyboard shortcuts
- Saves reading position (chapter + line) and settings on the device; previously opened chapters work offline

Files: `js/app.js` (UI), `js/speech.js` (engine), `js/voices.js` (casting), `js/text.js` (pronunciation, cleanup,
chunking), `js/store.js` (device storage), `sw.js` (offline), `inspector.html` (Phase 1 parse inspector).

## Phase 4: cross-device sync

Settings → "Sync between devices" → **Create a sync code** on one device, enter it on the other.

- Synced: reading position (chapter + line), pronunciation list, reading prefs (speed, auto-advance, titles, follow-along)
- Per-device: voices (each device has different voices installed), theme, text size
- Last-write-wins per field. The device you're actively listening on always has the newest position;
  an idle device follows automatically (checks every 60 s and whenever the app comes to the foreground).
  If you're mid-listen when another device moves ahead, a "Jump there" prompt appears instead.
- Pushes are throttled (≤ 1 per 20 s while reading + on pause/chapter change/backgrounding).
- The code is hashed server-side; only the hash is used as a storage key. Treat the code like a password.
- Storage: Cloudflare D1 (free: 100k rows written/day). Falls back to KV if D1 isn't bound.
- API: `GET/PUT /api/sync` with header `x-sync-code`; body `{fields:{progress|rules|prefs:{value, updatedAt}}}`.

### Extra Cloudflare setup for sync
```bash
npx wrangler d1 create rezero-sync     # paste database_id into wrangler.toml, uncomment [[d1_databases]]
```
Table is created automatically on first request.

## What's here

```
shared/parse.js            all source-format logic (TOC, boilerplate trimming, speaker parsing, hashing)
shared/api.js              runtime-agnostic API handler (Cloudflare + Node)
functions/api/[[path]].js  Cloudflare Pages Function wrapper (adds edge cache)
dev/server.mjs             local dev server (same handler, file-backed cache in .cache/)
scripts/convert-pdfs.mjs   one-time PDF → JSON conversion for PDF-only chapters (Arc 4, Arc 3 interludes)
scripts/smoke-test.mjs     fetch TOC + sample chapters and print parse quality
public/                    static site (Phase 1 inspector page; becomes the PWA in Phase 2)
public/data/pdf/           149 pre-converted PDF chapters (generated, ~5 MB)
wrangler.toml              Cloudflare Pages config
```

## API

| Route | Returns |
|---|---|
| `GET /api/toc` | Ordered reading list: `{count, chapters:[{id, order, arc, title, url, host, kind}]}` |
| `GET /api/chapter/:id` | `{id, arc, title, sourceUrl, contentHash, stats, segments, prevId, nextId}` |
| `GET /api/chapter/:id?refresh=1` | Same, bypassing cache (use after a translation revision) |

Segment shape (stable, index-addressed; Phase 4 progress and Phase 5 audio both key on `i`):

```json
{ "i": 12, "type": "dialogue", "speaker": "Emilia", "text": "…" }
{ "i": 13, "type": "narration", "text": "…" }
{ "i": 14, "type": "break", "text": "" }
```

`speaker` is `null` for dialogue without a label (Arcs 1–3 and the occasional `[—!]`).

## Source coverage (as of Oct 2026: 734 entries)

| Arc | Host | Format | Speaker labels |
|---|---|---|---|
| 1 | Witch Cult (SNUser TL) | HTML | No (plain quotes) |
| 2 | Eminent Translations (ch. 1–19) + Pandemonium Translations (ch. 20–49, interlude) | HTML | No |
| 3 | kagurojp (ch. 1–12), WCT (13), Google Docs (14–25 + interlude), Moonblue Translations on Google Sites (26–53; 52 on remonwater.wordpress.com) + 3 WCT PDF interludes | HTML / PDF | Ch. 26+ yes (`Name: "…"`) |
| 4 | Witch Cult | **PDF only** → pre-converted | Yes (`Name: “…”`) |
| 5–10 | Witch Cult | HTML via WordPress REST API | Yes (`Name: [ … ]`, some `Name: 「…」`) |
| 6 (5 chapters) | TranslationChicken / Eminent | HTML (multi-part stitched) | No |

The Witch Cult TOC is the backbone. Main-story entries it lacks (prologue / numbered chapters / interludes, matched
per arc by chapter number or title) are filled from the
[Pandemonium Translations index](https://pandemoniumtranslations.com/translations/rezero-starting-life-in-another-world)
(`parsePandemoniumIndex` + `mergeSupplement` in `shared/parse.js`); its side stories and EX volumes are skipped. New
arcs Pandemonium publishes (Arc 3 is "coming soon" there) are picked up automatically. If Pandemonium is down, the
TOC falls back to Witch Cult only and is cached for 10 minutes instead of 6 hours.

Arc 3 ch. 14–53 live on hosts with no index to read (Google Docs, Google Sites), so their links are hand-curated in
`shared/extra-chapters.js` (from Eminent's WN index and Moonblue's site) and merged the same way. Those Google /
remonwater URLs are allowed by path prefix (`ALLOWED_URL_PREFIXES`), not whole host. Curated chapters also get
their title line, inline `(T/N: …)` notes, link lines and "Previous Contents Next" nav stripped.

## Run locally

```bash
node dev/server.mjs          # http://localhost:8787  (Node 18+)
node scripts/smoke-test.mjs  # parse-quality report
node scripts/convert-pdfs.mjs  # only needed if WCT re-uploads the PDFs (needs poppler's pdftotext)
```

## Deploy to Cloudflare (free tier)

1. Create a free Cloudflare account.
2. `npx wrangler login`
3. `npx wrangler kv namespace create CACHE` → paste the id into `wrangler.toml` and uncomment the block.
4. `npx wrangler pages deploy public` (Functions in `functions/` deploy automatically).

Free-tier fit: 100k function requests/day, 1 GB KV storage. One reading session uses a handful of requests.

## Politeness / caching

- TOC (Witch Cult + Pandemonium index) cached 6 h, chapters 7 days (KV) + 5 min edge cache; only allow-listed hosts are fetched.
- Identifies itself with a custom User-Agent. For personal use; credit stays with the translators.

## Phase 5: cloud voices (generated audio)

Voices → **Cloud voices** → Read with: Cloud voices. Requires sync to be on (generation is tied to your sync code).

- Plays generated MP3 through one `<audio>` element, so it keeps going with the iPhone locked, with lock-screen
  controls (play/pause, next/previous chapter, skip line). Highlighting, tap-to-seek, resume, speed and
  auto-advance work as with device voices. Speed changes don't regenerate anything (playbackRate).
- Voice plan: narrator WaveNet, main cast Neural2 (pitch keeps characters distinct), Subaru/Emilia/Rem/Beatrice
  on Chirp 3: HD (no pitch control, so each gets its own voice). Every row is editable; the cloud cast syncs.
- Characters not in the cloud cast get an automatic voice kept on that device only (`cloudAuto` in local
  settings, never synced). They're listed under **Auto-cast in this chapter** with **Add to cast**, which is the
  only way they join the synced cast; editing one changes it on that device only (aliases need it in the cast).
  **Remove characters from cast…** at the bottom of the tab opens a checklist (with a filter), then asks for
  confirmation before deleting the picked profiles from the synced cast. Every section of the tab is
  collapsible and remembers whether it's open (per device).
- Aliases: each cast row has **Also called**, a comma-separated list of other names the text uses for that
  character (Abel → Vincent, Felis/Felix → Ferris). Those lines use the row's voice (cloud and device) and
  colour, so there's one profile to tune. Adding a name that had its own voice merges it into the row. Stored
  as `aliases: [...]` on the cloud cast entry, so it syncs; the preset ships with the common ones.
- Listening-driven generation: the part being played plus 3 parts of lookahead (~12 lines each), and the next
  chapter's first part near the end. Stopping early doesn't spend characters on unheard text.
- Stored in R2 at `audio/<chapterId>/<contentHash>/<profileHash>/p<k>.mp3` + `p<k>.json` (line start/end times)
  + `job.json`. The profile hash covers exactly what's spoken and by which voice, so audio is regenerated only
  when this chapter's text, pronunciations, or the voices of characters in this chapter change.
- One request per line (plain text, no SSML, so billed characters = spoken characters). Line timings come from
  each clip's exact MP3 frame duration; no SSML `<mark>` timepoints needed (Chirp 3: HD doesn't support them).
- **Hard cap**: a character meter per voice type per Google billing month (Pacific time) refuses any part that
  would cross 90% of the free tier (`CAP_MARGIN`), and the reader falls back to device voices with a message.
  WaveNet's free allowance is 4M characters per month (override per type with `FREE_CAPS`).
  Once a limit is reached, Voices → Cloud voices shows **Override limits**, which lifts the caps for the rest of
  that billing month (paid usage; `POST /api/audio/override`). It resets automatically next month.
- Lock: only sync codes whose owner id is listed in `OWNER_NS` can generate or play audio.
- Setup test (Voices → Cloud voices → Run setup test): Neural2 pitch −6/+6, WaveNet +6, Chirp with and without
  a pitch request, plus the returned MP3 format.
- Test mode: with no `GOOGLE_TTS_KEY` (or `TTS_PROVIDER=mock`), audio is silent but correctly timed.

API (`x-sync-code` header): `GET /api/audio/voices|usage|whoami`, `POST /api/audio/plan {chapterId, plan, rules}`,
`POST /api/audio/batch {job, part}`, `POST /api/audio/sample`, `POST /api/audio/selftest`,
`GET /api/audio/part/<job>/p<k>.mp3?o=<ownerId>`.

### Setup for cloud voices
1. Google Cloud: create a project just for this app, enable billing and the Cloud Text-to-Speech API,
   create an API key restricted to that API, and add budget alerts at $1 and $5 as a backup.
2. `npx wrangler r2 bucket create rezero-audio`, then uncomment `[[r2_buckets]]` in wrangler.toml (D1 from Phase 4
   also stores the usage meter).
3. `npx wrangler pages secret put GOOGLE_TTS_KEY`, deploy, open Voices → Cloud voices and copy the owner id,
   then `npx wrangler pages secret put OWNER_NS` with that id and deploy again.
4. Run the setup test.

Cloudflare free-plan notes: each part is ≤ 12 lines (≈ 12–24 Google calls), under the 50-subrequest limit.
Stitching is a byte copy plus frame-header scan; if a part ever exceeds the free 10 ms CPU limit, lower
`BATCH_SIZE` to 6–8 (Workers Paid, $5/month, is the fallback). R2: 10 GB free ≈ 1,000 hours at 32 kbps.

Local dev: `TTS_PROVIDER=mock node dev/server.mjs` (R2 emulated in `.r2/`, meter in `.cache/`).

## Preset cloud cast

Cloud voices → **Apply preset cast** sets the narrator, unnamed dialogue, "???" and about 120 recurring
characters from Arcs 4–10 in one step, and syncs to your other devices. Characters not in the preset
keep their current voices, and anyone can still be changed afterward.

- Subaru, Emilia, Rem and Beatrice: Chirp 3: HD (Puck, Achernar, Sulafat, Leda).
- Nobles and royalty: British WaveNet. Kararagi-dialect speakers (Anastasia, Ricardo, Halibel, Mimi): Australian WaveNet.
- Everyone else: American WaveNet, with pitch chosen so characters who share chapters don't sound alike.
- Aliases share a voice: Abel/Vincent, Al/Aldebaran, Ferris/Felis/Felix, Reinhard/Reinhardt, Chisha/Chesha.

Regenerate with `python3 scripts/build-preset.py` (needs the speaker counts in /tmp/speakers.json).

### WaveNet ↔ Neural2 twins

Google returns identical audio for same-letter WaveNet and Neural2 voices (e.g. en-US-Wavenet-C and
en-US-Neural2-C decode to the same samples, with or without pitch). The app therefore uses WaveNet
names (cheaper), and when WaveNet's free allowance for the month is used up the server synthesizes
with the matching Neural2 voice instead, which roughly doubles the free hours with no change in sound.
US WaveNet-B has no Neural2 twin, so the preset and automatic casting avoid it. This behavior is
measured, not documented by Google; if Google changes it, the meter still stops at each type's cap.

## Loudness and speed matching

- Chirp 3: HD voices come out 4–7 dB quieter than WaveNet/Neural2. The server adds a per-voice
  `volumeGainDb` (table `CHIRP_GAIN` in shared/tts.js, measured against WaveNet's ≈ −19 LUFS).
  The gain is part of each line's cache key, so only Chirp audio regenerates.
- Device voices: each spoken sentence is timed, and the rate is scaled so 1.0× matches the cloud
  voices (≈ 15.7 characters/second). The measurement is saved per voice on each device; Settings →
  "Device voice speed match" fine-tunes it. Pauses between lines match the cloud audio (280 ms).

### Chirp clarity (Opus) and device speed (v2026-10-04.1)
- Google only returns Chirp 3: HD MP3 at 32 kbps at every sample rate (WaveNet/Neural2 get 64 kbps), which cuts the 8–12 kHz band by about 16 dB, so Chirp sounded muddy. On devices that can decode Ogg Opus (Safari/iOS 18.4+, Chrome, Edge, Firefox), Chirp lines are now requested as Opus. Parts containing them are stored as back-to-back clips (`p<k>.bin` + `segs` in `p<k>.json`), decoded on the device and played as 24 kHz WAV, which also makes starting at a line exact. Other parts are unchanged MP3. Older devices keep the MP3 path automatically.
- Device voice speed is now learned by feedback per voice and per speed setting (Safari maps rate unevenly: strong below 1, weak above 1). Each sentence is timed and the rate nudged until it matches the cloud pace; the result is saved per device.
- The app shell is now network-first, so updates load on the next launch; the version is shown in Settings.
