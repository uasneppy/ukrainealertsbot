# CLAUDE.md

Guidance for working in this repo.

## What this is

A Telegram bot that answers Ukrainian-language air-raid questions with a map it
renders itself. Node.js ESM, no build step, no framework.

Data comes from NEPTUN (`neptun.in.ua`): a long-lived WebSocket for live state,
REST for one-off fetches and as fallback. The map is rendered in headless
Chromium with Leaflet inlined from `node_modules` — self-contained by default,
no CDN dependency at render time and no screenshotting of anyone else's site.
Street tiles are the one opt-in exception: set `STADIA_API_KEY` (or
`CITY_TILES_URL`) and the *city* view draws streets under the markers; unset,
the render is exactly as before. Keep it that way — tiles stay off by default
and city-view only, so the self-contained property holds unless an operator
deliberately opts in.

## Commands

```bash
npm test                       # vitest, whole suite
npm test -- alertWatcher       # one file (substring match)
node bot.js                    # run the bot (needs BOT_TOKEN)
node scripts/render-preview.js mock /tmp/map.png          # render from fixtures
node scripts/render-preview.js live /tmp/kyiv.png "київ"  # render live region
```

`render-preview.js` is the fastest feedback loop for anything touching the
renderer — it needs no Telegram token and writes a PNG you can open.

## Layout

| Path | Role |
| --- | --- |
| `bot.js` | Telegram handlers, caching, flood control, shutdown. Pure helpers are exported for tests; the live bot is wrapped in `if (token && !isTestEnv)` |
| `neptun/neptunStream.js` | WebSocket client, freshness watchdog, reconnect |
| `neptun/neptunApi.js` | REST endpoints |
| `neptun/liveState.js` | The authority for "what is happening now": API first, stream as fallback. A snapshot carries `source`, `dataAt`, `dataAgeMs` |
| `neptun/feedClock.js` | NEPTUN's clock against ours, learnt from `serverTime`; ages are measured by the feed's clock |
| `neptun/frameCache.js` | Fingerprint-gated reuse and coalescing of rendered frames |
| `neptun/mapRenderer.js` | Puppeteer + Leaflet render, legend, captions, render concurrency cap, label placement. `buildMapPayload` prepares everything without a browser; `_renderOnPage` is the function serialised into the page |
| `neptun/mapScene.js` | Pure decisions for the map: data time and delay note, course line, uncertainty, off-frame arrows, legend counts, label nudging. `PAGE_HELPERS` ships some of them to the page as source text |
| `neptun/regionResolver.js` | Free-text Ukrainian region/city → region descriptor |
| `neptun/regionContext.js` | Per-region threat/alert analysis, report and caption builders |
| `neptun/threatFreshness.js` | Ages threats by `updatedAt`/`status`: live, stale (shown faded, never announced), gone; applied in `liveState.js` |
| `neptun/whyContext.js` | What «чому тривога» may know: live alerts/threats and only posts from the last 45 min, each with its time |
| `aiAnalysis.js` | Every Claude call that writes text for a person (`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`); prompts and `/status` health |
| `neptun/subscriptions.js` | Persisted per-chat region subscriptions |
| `neptun/alertWatcher.js` | Polls subscribed regions; emits alert/all-clear transitions, live per-target events (by distance or by time to the region; stages `far`, `near`, `dest`, `in`), once-per-window advisories (a ballistic *risk* over a city), opt-in drone events and one `data` lost/restored event |
| `neptun/kinematics.js` | Typical speeds by type, time to a circle or a boundary, where a target with an old report probably is by now (brings a warning forward, never cancels one) |
| `neptun/weapons.js` | Which missile the feed names (`identifyWeapon`) and its speed; `isFastMissile` puts a «Циркон» on ballistic timing though its type is `missile` |
| `neptun/etaBoard.js` | «що летить» / «підліт київ» / `/eta`: missiles in the air as text, with times to the cities on their course |
| `neptun/trackLinking.js` | Links a target that reappears under a new id to the one that vanished (`TRACK_LINKING`, off by default; never ballistic) |
| `neptun/notifyPolicy.js` | Pure: category of an alert/advisory/target message, message lifetime by type, urgency order |
| `neptun/targetPresence.js` | Whether a queued warning's targets are gone: only when an authoritative read, taken well after any source last listed them, lacks them. Absence from the socket alone proves nothing |
| `neptun/regionNotifier.js` | Turns watcher events into per-chat messages: chat mode, target dedupe, catch-up summary for a chat whose message expired |
| `neptun/liveMessages.js` | One target warning per chat and region kept current by silent edits (`LIVE_MESSAGES`, off by default) |
| `neptun/recorder.js`, `neptun/replay.js` | `RECORD_FILE` writes what the watcher was shown; `scripts/replay.js` runs it through the same watcher and notifiers and prints what would have been sent |
| `neptun/alertState.js` | Last announced state per region, so a restart doesn't swallow transitions |
| `neptun/channelIdentity.js` | The feed names some channels by title; this maps titles to `@handles` (built-in list, then `/sources`), so `EVENT_CHANNELS` matches either |
| `neptun/eventDetector.js` | Pure: monitoring-channel text → event kinds, from preparation through launch and missiles in flight to the stand-down (`EVENT_KINDS`, `CLOSES`, `OUTRANKS`) |
| `neptun/eventClassifier.js` | Claude (Haiku by default) reads the posts the detector flagged and says what each one is: happening now, a warning, or background. Can drop an event or retype it within its weapon, never add a weapon the detector did not flag; falls back to the detector on any failure (`AI_CLASSIFY`, `AI_CLASSIFY_MODEL`, `AI_CLASSIFY_TIMEOUT_MS`) |
| `neptun/eventWatcher.js` | Polls NEPTUN's channel feed (`/api/v1/messages`) and the MiG-31K marker; decides what is news and for whom (`scope`: everyone, or the regions named); `recent()` is what is in the air by the channels |
| `neptun/eventFanout.js` | One event → each chat's message: nationwide or by region, the chat's own city first; shared with the replay |
| `neptun/eventState.js` | What the event watcher has read and announced, persisted, so a restart neither repeats nor skips a launch |
| `neptun/nightLog.js` | The bot's memory of the night: every NEPTUN track (with trail and swarm size) and every channel post (with mentioned regions), persisted to the data volume |
| `neptun/nightDigest.js` | Facts for a region's night from the log (track tallies by geometry, launch waves, relevant posts), the caption line, the AI prompt body and the no-AI fallback |
| `neptun/regionMentions.js` | Which regions a channel post mentions, via the resolver; computed once at record time |
| `neptun/channelPoller.js` | Polls extra public channels through their t.me preview for the night log (never for pushes) |
| `neptun/chatSettings.js` | Persisted per-chat notification categories (incl. «Тихо вночі»; `drones` is off unless switched on) and the chat mode (calm / standard / max); `/settings`; the forum topic a chat subscribed from |
| `neptun/chatNotifier.js` | Last filter before fan-out: category settings + per-chat dedupe of the same warning arriving by two routes; optional per-chat text (`render`) |
| `neptun/targetDedupe.js` | Per-chat memory of live targets already announced, so a chat subscribed to a city and its oblast hears a missile once per stage |
| `neptun/quietHours.js` | Kyiv night hours (`QUIET_HOURS`) in which drone-launch counts arrive without sound |
| `neptun/adminGate.js` | Who may change settings and subscriptions: anyone in private, admins only in groups (cached `getChatMember`) |
| `neptun/groupReplies.js` | Send options that keep an answer under its question and in its topic, the welcome message, commands meant for another bot |
| `neptun/messageRouter.js` | Pure: message text → which reply it asks for |
| `neptun/keyboards.js` | Inline buttons and their 64-byte callback payloads |
| `neptun/statusReport.js` | /status — makes the deliberately-silent degradations visible (incl. the API's data age) |
| `neptun/threatIcons.js`, `defaultIcons.js`, `threatMeta.js` | Marker icons and per-type metadata; `threatNature` tells an advisory from a tracked object; alert levels (`entryAlertLevel`), `isAreaOnly`, `groupSize` |
| `neptun/telegramFormat.js` | HTML escaping/wrapping for every outbound message; `sanitizeAiHtml` for AI output |
| `fetchWithTimeout.js` | Every outbound HTTP call goes through this |
| `telegramSender.js` | Queue for unprompted fan-out: a lane per chat (a 429 holds only that chat), most urgent first, room kept in a group's 20 a minute (`takeRoom`), TTL for live targets, send timeout, group→supergroup migration, snapshot/restore for the outbox |

## Conventions that matter here

**Comments explain why, not what.** The existing code documents the reasoning
behind non-obvious choices (why SVG badges instead of emoji, why `\b` doesn't
work on Cyrillic, why a promise rather than a boolean guards in-flight work).
Match that: a comment restating the code is noise, a comment capturing the
constraint that shaped it is why the next person doesn't reintroduce the bug.

**Never serve stale data as live.** This is an air-raid bot. Every user-facing
answer reads the REST API through `neptun/liveState.js` — the stream is the
fallback for an unreachable API, never the default, because its freshness clock
is reset by `heartbeat`/`pong` and a live-but-drifted socket looks healthy.
A REST answer is a CDN copy too: one whose `serverTime` is over 90 s old counts
as no answer, and alert state comes from whichever side has the higher
`version`.
Rendered frames are reused only while a fingerprint of the data is unchanged
(`neptun/frameCache.js`), and the alert watcher skips a tick entirely rather
than reason from state it can't trust. When in doubt, say nothing rather than
say something outdated.

**Bias asymmetrically.** Alerts go out immediately; all-clears must be
confirmed. The costs of the two mistakes are not symmetric, and the code should
show that they were weighed. Alert levels (since Sept 2026: 🟡 yellow = drone
threat, 🔴 red = missile / massive drone threat; NEPTUN's `level` + `reasons`)
follow the same rule: yellow → red goes out at once, red → yellow is held like
an all-clear, and an entry with no level counts as red — but the text never
says "червоний рівень" unless the feed did (`entryAlertLevel().known`).

**A centroid is not a place.** `areaOnly: true` means the sources named only an
oblast, and lat/lon is its centroid. Such a track never gets a distance, a
direction, a course, a trail or a marker: `buildRegionStatus` puts it in
`threatsArea` (matched by oblast name), the map draws a dashed "по області"
chip, the night log keeps the oblast instead of a sample. Read as a point it
became "БпЛА у регіоні" for a city in another oblast.

**A warning is not a missile.** NEPTUN uses the same threat types for a tracked
object («Крилата ракета» with a trail) and for a risk («Балістична загроза»
placed over a city, a `mig31k` marker meaning "it took off"). Read as an
object, an advisory became "балістика наближається, ~40 км" for a missile
nobody had launched. `threatNature()` in `threatMeta.js` makes the call once;
advisories are phrased as a risk, said once per region per quiet window, and
MiG-31K is a nationwide event, never a per-region target. `destination: true`
means the point is where a target is *heading*, so it reads "курсом на", not
"над". Nationwide events come from text (`eventDetector.js`) and are judged
sentence by sentence, conservatively: a missed take-off is covered by the
siren that follows; a false "Kalibr launched" gets the bot muted. An outlook
("ризик підвищено", "має арсенал", "підвіз на пускові") is a warning at most,
never a launch. The outlook starts at its first stock or forecast sentence,
not at the top of the post: «Балістика на Черкаси! Ризик повторних атак
підвищено.» opens with a live report and is announced as one. After that
sentence a ballistic mention is a launch only with its own verb, course,
target or direction, or as the one-word shout «Балістика!»; any other bare
mention there is an inventory line to the keywords.

**A ballistic marker without a course is not "approaching".** A marker with a
heading toward the city is announced from `BALLISTIC_ALERT_KM`; one whose
course is unknown only from `BALLISTIC_NO_COURSE_KM` (200), and it is worded
«курс невідомий» (ballistics only; other types keep their wording). A dot 395 km away with no direction told a whole city a
missile was coming for it.

**A time needs a place, a course and a fresh report.** Without any one of them
the text says which is missing («курс невідомий», «точне місце невідоме»,
«давно не оновлювалась») and gives no minutes. For a city the time is to the
city, not to the edge of its circle; for an oblast it is to the border and says
so. When to warn and what time to say are different questions: `arrival()` in
`alertWatcher.js` keeps them apart. An empty «що летить» says it is not an
all-clear.

**Stages of an attack are separate kinds.** Preparation, take-off, launch,
missiles in flight and the stand-down each have their own window, because one
kind for all of them let «готові до пуску» swallow the launch. The first word
of a weapon goes to everyone; the turns it takes after that go only to the
chats whose region a post names, and a place it comes *from* («з Херсонщини»)
is not one of them. A stand-down is said when @kpszsu says it, or when no
channel that raised the threat still stands by it, and it makes the next threat
news again. The detector takes one only from a sentence that is nothing but the
stand-down: «ще не оголошено», «чекаємо на відбій» and «з півночі» hold the
same words, and a false all-clear takes people out of the shelter. In the other
direction, «загроза для Києва» *after* «пуски балістики» follows from the
launch and does not make it a threat (`detectInClause`).

**A group has twenty messages a minute, and the warnings own the last of
them.** Anything that answers a person takes its place with `takeRoom` when it
is accepted, not when it is sent. Targets and alerts are never held.

**A new city name is checked against everyday words.** Matching is by prefix,
so «сміл» for Сміла also catches «сміливо» and «чорноморськ» catches the Black
Sea Fleet. Add the longer forms, and the word it must not catch, to
`__tests__/moreCities.test.js`.

**Everything outbound needs a deadline.** Use `fetchWithTimeout`. A bare `fetch`
against a half-open connection never settles and can wedge a whole code path.

**Unprompted messages go through `telegramSender`.** Replying to a user is one
message; announcing a raid is one per subscribed chat at once. Anything that
fans out must be paced and retried — nobody re-asks for a notification they
never knew was coming, so a swallowed 429 is a lost warning.

**The map is read in a hurry, on a phone.** It is a dark instrument panel
(hairlines, square corners, mono labels) so that colour is left for what
matters: the threat *class* (`THREAT_COLORS`, keyed by `threatClass()`) and the
two alert levels. A target is its silhouette filled in its class colour, nose
along its course: icons are used as a CSS mask, cropped to their shape in the
page, so any `icons/*.svg` (white, nose up) works. Solid line = trail, white
dashed line = probable course, dimmed = stale, ×N = group. Names drawn on the
map use a dark halo; target labels sit on chips. City names are repositioned
after render to dodge markers and panels — Leaflet has no label collision, and
a name occluded to "уми" is worse than one moved 20 px. Change any of this and
re-render the three views (`mock`, a city, an oblast) before believing it
looks right.

**Every outbound message is Telegram HTML.** Titles bold, detail italic,
blank lines between sections, two-space bullets — through the helpers in
`neptun/telegramFormat.js`, never hand-written tags. Anything dynamic (a region
name, a locality from the feed, a quoted post, an error string) goes through
`esc()`: one unescaped `<` makes Telegram reject the whole message, and for a
notification that is a warning nobody receives. AI output passes through
`sanitizeAiHtml()`, which allows `<b>`/`<i>` only and drops them when they
don't balance. Text that feeds an AI prompt (`formatRegionReport` without
`html`, `describeNightFacts`) stays plain.

**Ukrainian text is user-facing.** Region names are stored in the nominative;
don't interpolate them into sentences that need another case ("тривога в
Київська область" is wrong). Use a command form or the resolver's own phrasing.

**AI reads; it never wakes anyone on its own.** Claude summarises the night's
posts for a region («що за ніч у києві») because they are terse, slangy and
contradictory — exactly what a regex can't read. It is given only facts from
the night log and told to add nothing. Without a key the same facts go out
un-summarised.

For nationwide events Claude is a second reader, never the first
(`eventClassifier.js`). The keyword detector still decides whether a post is a
candidate at all; Claude is then asked only what it is — a launch happening
now, a warning, or background such as an arsenal estimate — and the code
holds every answer against the post and the detector: an event can be dropped,
or retyped inside its weapon (a "launch" that is a warning, a "threat" that is
a launch), but never a weapon the detector found nothing on, never one the
post doesn't name, and quotes and counts must be in the post. A hallucinated
"Kalibr launched" at 3 a.m. gets the bot muted, and a muted bot warns nobody —
so the model cannot produce one out of a post about drones. The detector
therefore stays the high-recall side (what it drops, nobody reviews — widen
its negations with care) and Claude the precise one. The other half of the
rule: **a launch must not wait for an API.**
The call has a hard deadline (4 s), no retries, and a pause after repeated
failures; on any of those the detector's own verdict goes out unchanged.
One exception to "the detector decides": the bare mention inside an outlook
that the keywords will not announce is still handed to Claude, marked
`unsure` (`detectEvents(text, { unsure: true })`). Claude can confirm it as a
launch; with no answer, or no key, it stays unsent, exactly as the keywords
alone would leave it.

**Every fact handed to the AI carries its time.** «чому тривога» once fed the
model the last 20 undated @kpszsu posts; after a quiet hour those were last
evening's, and they came back as the current reason. Prompts state the Kyiv
time now, posts go in only from the last `WHY_WINDOW_MS` with their time and
age, and an empty window is said as such — never filled with older posts.

**Degrade, don't apologise.** A render can fail while the answer is perfectly
well known — `formatRegionReport` and `buildNationalReport` say it in text.
Sending "не вдалося" when the facts are in hand throws away the only thing the
user actually asked for.

**Guard test-env side effects.** Tests import `bot.js` for its helpers. Anything
that starts polling, a browser, or a timer must stay behind the
`token && !isTestEnv` check.

**Nothing at startup may gate the warnings.** `startLiveServices` in `bot.js`
runs each start-up step on its own: a browser that will not launch, or
boundaries that will not download, costs the maps and nothing else. A new
start-up step goes in as its own `attempt`, never ahead of `startWatchers` in a
shared `try`.

## Testing

Vitest, tests in `__tests__/`. Dependencies are injected (`fetchFn`, `getSnapshot`,
`getGeo`, `notify`, directory overrides via env) precisely so tests don't need a
socket, a browser or the network — keep new code injectable the same way.

The code that runs inside the map page (`_renderOnPage`) has no access to the
module scope and is never run in a browser by the tests. `__tests__/mapPage.test.js`
runs all of it against a stand-in page (`__tests__/support/fakeMapPage.js`: a fake
Leaflet and DOM with a simple box layout). It catches a broken reference, a wrong
count or a label over an icon; it cannot tell what the picture looks like, so
open one with `render-preview.js` after touching the renderer.

Before trusting a test that passes, check it fails when the behaviour breaks.
Several tests here pin bug-specific behaviour (a leaked render slot, a stale
snapshot read as an all-clear); those are the ones worth preserving carefully.

## Deployment

`docker compose up -d --build`. Two volumes: `geo-cache` for boundary GeoJSON,
`subscriptions` for `/app/data` — the second holds user data (subscriptions,
per-chat notification settings, last announced alert state), and losing it is
silent, so never remove it as "just a cache".
