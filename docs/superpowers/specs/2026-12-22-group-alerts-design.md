# Group alerts: hear every launch, follow it through, say when it arrives

## Intent

A group chat should be able to rely on the bot during a raid. It must not miss
strategic-aviation activity or a missile launch, it must not cry wolf, and when
something is flying it should say when it reaches the group's own city.

## What was wrong (measured on 21–22 Dec and 10–11 Dec posts)

- NEPTUN's feed names some channels by title («Повітряні Сили ЗСУ», «Розвідка
  неба») instead of handle, so two of the three trusted channels were ignored.
- The detector read «Загроза балістики з Курська» as a launch («курс»), and
  greetings and shoot-down summaries as launches. Х-22/Х-32, «Циркон»,
  «Бандероль», «КР», airspace entry and stand-down were not read at all.
- «Борти готові до перших пусків» counted as the launch, so the real Х-101
  launch 25 minutes later was swallowed (sent 1 h 40 min late).
- After «відбій загрози балістики» a new threat six minutes later was silent.
- A post already in the feed when the bot restarted was never announced.
- The time shown was to the edge of a 65 km circle, at one speed for every
  missile, and vanished once the missile was inside the circle.
- In groups: no answer to «що летить» / «підліт київ», replies outside the
  topic, no whole-country subscription, urgent warnings stuck behind
  Telegram's 20-messages-a-minute limit.

## Goals

1. **Stop missing and misreading.** Channels matched by handle or title; quiet
   trusted channels visible in `/status`; false launches fixed; missing weapons
   added; `@war_monitor` trusted for launches and missiles in flight, its
   nightly outlooks and after-action summaries ignored.
2. **Follow an attack through.** Preparation → take-off (with the expected
   arrival time when the channel gives one) → ready to launch → launch → in our
   airspace → stand-down. A stand-down re-arms the next threat. Posts missed
   during a restart are still announced.
3. **Honest ETAs.** Time to the city itself, at the named weapon's speed, still
   shown inside the zone. «Що летить» / «підліт київ» list missiles with times
   for several cities. No position or course → say so, never guess.
4. **Groups.** The chat's own city first when a launch names it; more cities;
   «україна» subscription; short welcome; replies in the topic and attached to
   the question; room kept in the per-group limit for urgent warnings.

Non-goals: new data providers, a web UI, changing the map renderer.
Anti-goal: more night-time noise. One attack must not become twenty nationwide
pushes because a channel posts every manoeuvre.

## Constraints

Everything in `CLAUDE.md` holds, in particular: never stale as live; alerts at
once, all-clears confirmed; a centroid is not a place; a warning is not a
missile; AI may drop or retype but never add a weapon, and a launch never waits
for it; every message is escaped Telegram HTML; region names stay nominative.
`EVENT_CHANNELS` written with display names keeps working.

## Approaches considered

- **A. Extend the existing pipeline (chosen).** Same detector → classifier →
  watcher → notifier path, more kinds, better identity and state. Every rule is
  pinned by tests, and it works without an AI key.
- **B. Let Claude read every post.** Better reading, but launches would depend
  on an API, and a model could raise an alarm by itself. Against the repo's
  rules.
- **C. Read Telegram directly instead of NEPTUN's feed.** Independent of feed
  naming, but needs a user account or slow previews, and duplicates NEPTUN.

## Decisions

- A *track* post («9 груп КР повз Полтаву у напрямку Олександрія») is announced
  nationwide only when it is the first word of that weapon in the window.
  After that it goes only to chats whose own region it names, at most once per
  region per ten minutes. `Бандероль` and «дві ракети на Харків» are always
  regional.
- A stand-down is sent when the official channel says it, or when every channel
  that raised the threat has withdrawn it. It is sent only if a threat was sent.
- A relocation or training flight is not a take-off, unless the channel only
  guesses that it is one.
- Warning *thresholds* keep using the time to the edge of the zone, so nobody is
  warned later than today; only the time *shown* changes to the city itself.
- Speeds err fast: people are told less time, not more.

## Left to the builder

Exact wording, cooldown lengths, the list of added cities, module boundaries.
