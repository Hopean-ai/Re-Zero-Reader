---
name: cast-chapter-characters
description: Cast every speaker in the sync account's current chapter who isn't in the preset cast (alias of an existing character, new named character, group of characters, or generic unnamed character) and save the result to that account's cloud cast. Use when asked to cast or sort out new characters in the chapter being read.
---

# Cast the current chapter's new characters into the account's cloud cast

Works on the account for the sync code in `REZERO_SYNC_CODE`. Changes go ONLY to that account's
synced `cloud` field (through the live app's `/api/sync`). Do not edit `public/js/presets.js`, do not
commit anything, and never print or log the sync code.

## 1. Gather

```
node scripts/reader-api.mjs candidates --dir .routine
node scripts/reader-api.mjs voices --out .routine/voices.json
```

`candidates` finds the chapter from the account's reading position and writes:
- `.routine/candidates.json`: `todo` = speakers to handle (with line counts; `autoProfile` set when the
  app already gave them an automatic placeholder voice), `skipped` = speakers already covered
  (in the preset cast, already an alias, or already given their own profile). Leave skipped ones alone.
- `.routine/chapter.txt`: the whole chapter, one numbered line each, dialogue as `Speaker: text`.
- `.routine/cloud.json`: `{updatedAt, value: {roles, cast}}`, the account's cloud cast. Edit a copy of
  `value`; keep `updatedAt` for the save.

If `todo` is empty and the cast has no `"Group of Unnamed Characters"` profile to rename (step 4), stop
and report that nothing needed casting (and why, e.g. an Arc 1–3 chapter with
no speaker labels). If `voices` fails (audio locked for this code), use only voice names that already
appear in the cloud cast.

## 2. Read the whole chapter first

Before classifying anyone, read `.routine/chapter.txt` from start to finish (use Read with offset/limit
for long chapters until you have seen every line). Do not work from the speaker list or from a few
lines around each speaker. For every `todo` speaker, note from the chapter:
- how the narration introduces and describes them (name, title, appearance, age, "he"/"she"),
- who they are revealed to be, and whether narration or other characters call them by another name,
- how they talk: tone, manner, emotional state, who they talk to,
- the line numbers that show each of these.

The chapter is the main evidence. Use your knowledge of Re:Zero only to fill gaps the chapter leaves
(for example a canon age or accent), never to override what this chapter says. When the two disagree,
follow the chapter and mention it in the report.

## 3. Classify each `todo` speaker

Put each one in exactly one category, based on what you found in step 2:

**A. Alias of an existing cast member.** Another name for someone who already has a profile in the
cloud cast (profile names and their `aliases`): a disguise or false name (Abel → Vincent), an epithet
or description the text uses while the identity is known or soon revealed ("Masked man"), a nickname,
a spelling or quote variant ("Reinhardt", "‘Subaru’"). Needs real evidence from the chapter or clear
canon; if you're unsure, don't alias. Mention it as a possible alias in the report and use B or C.

**B. Named character not yet in the cast.** A proper name (or a title that functions as one, like
"the Sword Saint" for a character with no profile).

**C. Group or generic unnamed speaker.** It goes to one of three shared profiles:
- **Group of Characters** when the label stands for more than one person speaking at once, named or
  not: plurals and crowds ("Soldiers", "Villagers", "Crowd", "Everyone", "Everyone else", "The men"),
  and combined labels that join several speakers ("Rem & Subaru", "Garfiel and Otto",
  "Anastasia and the others"). Check the chapter: if the line is really spoken by one person (for
  example a plural label used for a single shout that the narration gives to one soldier), treat it as
  that one person instead.
- **Male Unnamed Character** or **Female Unnamed Character** for a single person with no identity, a
  role or description such as "Man", "Boy", "Old Woman", "Soldier", "Merchant", "Guard". Decide from the
  label, or from the chapter (pronouns, context) when the label is neutral. If the chapter truly doesn't
  say, use male and say so in the report.

## 4. Apply the changes to the copy of `value.cast`

First, if the cast has a profile named `"Group of Unnamed Characters"` (the old name), rename it to
`"Group of Characters"`, keeping its voice, pitch, rate and aliases. If `"Group of Characters"` already
exists too, move the old profile's aliases onto it and delete the old one. Do this even when no speaker
in this chapter is a group, and mention it in the report.

**A.** Append the name to the owner's `aliases` (create the list if needed). If the name had its own
profile, delete that profile and move its aliases to the owner too. A name may be listed under only one
profile and must not also be a profile name.

**B.** Add a profile `{ "voice", "pitch", "rate" }` with no `auto` flag:
- WaveNet only: a name from `.routine/voices.json` (`en-US|GB|AU-Wavenet-*`, all with a Neural2 twin).
  Never `en-US-Wavenet-B`, and never the narrator's voice (`value.roles.narrator.voice`, or its
  WaveNet/Neural2 same-letter twin).
- Voice gender matches the character's sex as the chapter shows it (canon if the chapter doesn't).
  Children of either sex: a female voice.
- Accent like the preset: nobles, royalty and Vollachian/Lugunican aristocracy `en-GB`; Kararagi
  dialect speakers `en-AU`; everyone else `en-US`.
- Pitch (semitones, −20 to 20) and rate (0.85–1.15) from the age and affect the chapter shows
  (how they're described and how they speak). Starting points:
  child +3 to +6; teen +1 to +3; adult −2 to +2; elderly −3 to −5 with rate 0.9–0.95; huge or monstrous
  −5 to −8. Then adjust for affect: lively, cheerful or excitable +1 and rate 1.05–1.1; calm, cold or
  dignified rate 0.95; menacing or gruff −1 to −2.
- Keep characters distinguishable: within this chapter, no two speakers on the same voice within 2
  semitones of each other; across the whole cast, prefer the least-used suitable voices.

**C.** Add the name to the `aliases` of `"Male Unnamed Character"`, `"Female Unnamed Character"` or
`"Group of Characters"`. If that profile doesn't exist, create it first (WaveNet, en-US, pitch 0,
rate 1, following the B rules for voice choice): a male voice for the male profile, a female voice for
the female profile, and for the group profile a voice that differs from both of the others (any gender)
so crowds don't sound like a single extra. There must be exactly one of each. If the name had its own
(automatic) profile, delete it.

## 5. Save

Write the edited `{roles, cast}` to `.routine/new-cloud.json`, then:

```
node scripts/reader-api.mjs put-cloud .routine/new-cloud.json --expect <updatedAt from .routine/cloud.json>
```

It validates the cast (voices, pitch/rate ranges, one owner per alias) and refuses if the cloud cast
changed since it was read. If refused because it changed, run step 1 again and redo the changes on the
fresh copy (once). Then run `candidates` again: every speaker you handled should now be skipped.

## Report

A short list grouped by category, each with the chapter line numbers that support it:
A `name → owner`; B `name: voice, pitch, rate (sex, age, affect)`;
C `name → Male/Female Unnamed Character or Group of Characters` (note any profile you created and any guessed gender);
plus possible aliases you didn't apply. Mention the chapter title.
