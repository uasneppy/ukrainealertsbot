# CLAUDE.md

Guidance for working in this repo.

## What this is

A Telegram bot that answers Ukrainian-language air-raid questions with a map it
renders itself. Node.js ESM, no build step, no framework.

Targets come from Kontur (`kontur.systems`), sirens from alerts.in.ua and posts
from a few public Telegram channels, all by polling. The map is rendered in
headless Chromium with Leaflet inlined from `node_modules` — self-contained by
default, no CDN dependency at render time and no screenshotting of anyone else's
site. Street tiles are the one opt-in exception: set `STADIA_API_KEY` (or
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
`live` spends the same per-key Kontur limit as a deployed bot, and going over
blocks the key for both: one run a minute at most, and never the pollers or a
second bot on a key that is in use.

## Layout

The bot's modules live in `neptun/`, named after a source it no longer reads:
renaming the directory would touch every import and bury whatever else changed.

| Path | Role |
| --- | --- |
| `bot.js` | Telegram handlers, caching, flood control, shutdown. Pure helpers are exported for tests; the live bot is wrapped in `if (token && !isTestEnv)` |
| `sources/konturApi.js`, `sources/konturPoller.js` | One request to one Kontur list; six lists on their own clocks within Kontur's limits. A list with no good answer for 60 s is *missing* |
| `sources/konturThreats.js` | Pure: Kontur entries → the threats and facts every reader understands; course and trail from what earlier answers said |
| `sources/alertsUaApi.js`, `sources/alertsUaPoller.js`, `sources/alertsUaAlerts.js` | Sirens from alerts.in.ua: only `air_raid`; city and hromada entries apart from oblasts and raions |
| `sources/liveSnapshot.js` | The authority for "what is happening now", from the pollers' memory. A snapshot carries `missing`, `alerts.unknown`, `facts`, `dataAt`, `dataAgeMs`, `skewMs` |
| `sources/channelFeed.js` | The monitoring channels by `@handle`, through their t.me preview; one failing does not cost the others |
| `sources/pollLoop.js`, `sources/sourceError.js` | The clock of one polled source; a refusal with when to ask again |
| `neptun/feedClock.js` | Kontur's clock against ours, learnt from `generated_at`; ages are measured by the feed's clock |
| `neptun/boundaries/`, `neptun/fetchGeo.js` | Country, oblast and raion outlines shipped with the bot (its README has the source and licence) |
| `neptun/sourceNotes.js` | The words about the data itself: the credit, what is missing, the official siren's line next to a target |
| `neptun/activeFacts.js` | Pure: Kontur's active drone launches, ballistic alerts and MiG-31K take-offs → the lines every answer shows, and whether a «✅» may be said next to them. They reach an answer inside what `describeDataTime` returns |
| `neptun/salvo.js` | A salvo on one city as one target, for what is shown only |
| `neptun/frameCache.js` | Fingerprint-gated reuse and coalescing of rendered frames |
| `neptun/mapRenderer.js` | Puppeteer + Leaflet render, legend, captions, render concurrency cap, label placement. `buildMapPayload` prepares everything without a browser; `_renderOnPage` is the function serialised into the page |
| `neptun/mapScene.js` | Pure decisions for the map: data time and delay note, course line, uncertainty, off-frame arrows, legend counts, label nudging. `PAGE_HELPERS` ships some of them to the page as source text |
| `neptun/regionResolver.js` | Free-text Ukrainian region/city → region descriptor |
| `neptun/regionContext.js` | Per-region threat/alert analysis, report and caption builders |
| `neptun/threatFreshness.js` | Ages threats by `updatedAt`/`status`: live, stale (shown faded, never announced), gone; applied in `sources/liveSnapshot.js` |
| `neptun/whyContext.js` | What «чому тривога» may know: live alerts/threats and only posts from the last 45 min, each with its time |
| `aiAnalysis.js` | Every Claude call that writes text for a person (`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`); prompts and `/status` health |
| `neptun/subscriptions.js` | Persisted per-chat region subscriptions |
| `neptun/alertWatcher.js` | Polls subscribed regions; emits alert/all-clear transitions, live per-target events (by distance or by time to the region; stages `far`, `near`, `dest`, `in`), opt-in drone events and a `data` lost/restored event, targets and sirens judged apart. No ballistics: those are the attack's |
| `neptun/kinematics.js` | Typical speeds by type, time to a circle or a boundary, where a target with an old report probably is by now (brings a warning forward, never cancels one) |
| `neptun/ballisticAttack.js` | Pure state of the one ballistic attack going on, fed by Kontur's targets and classified posts |
| `neptun/attackMessages.js` | One message per chat: a new one with sound or a silent edit; the steps threat, launch, yours |
| `neptun/attackRuntime.js`, `neptun/attackState.js` | The attack and its messages as the bot and the replay run them; what was told, persisted across restarts |
| `neptun/messageEditor.js` | What Telegram's refusal of an edit means and how little of the send budget edits may take (live and attack messages) |
| `neptun/weapons.js` | Which missile the feed names (`identifyWeapon`) and its speed; `isFastMissile` puts a «Циркон» on ballistic timing though its type is `missile` |
| `neptun/etaBoard.js` | «що летить» / «підліт київ» / `/eta`: missiles in the air as text, with times to the cities on their course |
| `neptun/trackLinking.js` | Links a target that reappears under a new id to the one that vanished (`TRACK_LINKING`, off by default; never ballistic) |
| `neptun/notifyPolicy.js` | Pure: category of an alert/target message, message lifetime by type, urgency order |
| `neptun/targetPresence.js` | Whether a queued warning's targets are gone: only when an authoritative read, taken well after any source last listed them, lacks them. One absence alone proves nothing |
| `neptun/regionNotifier.js` | Turns watcher events into per-chat messages: chat mode, target dedupe, catch-up summary for a chat whose message expired |
| `neptun/liveMessages.js` | One target warning per chat and region kept current by silent edits (`LIVE_MESSAGES`, off by default; the attack message does not depend on it) |
| `neptun/recorder.js`, `neptun/replay.js` | `RECORD_FILE` writes what the watcher was shown; `scripts/replay.js` runs it through the same watcher and notifiers and prints what would have been sent |
| `neptun/alertState.js` | Last announced state per region, so a restart doesn't swallow transitions |
| `neptun/eventDetector.js` | Pure: monitoring-channel text → event kinds, from preparation through launch and missiles in flight to the stand-down (`EVENT_KINDS`, `CLOSES`, `OUTRANKS`) |
| `neptun/eventClassifier.js` | Claude (Haiku by default) reads the posts the detector flagged and says what each one is: happening now, a warning, or background. Can drop an event or retype it within its weapon, never add a weapon the detector did not flag; falls back to the detector on any failure (`AI_CLASSIFY`, `AI_CLASSIFY_MODEL`, `AI_CLASSIFY_TIMEOUT_MS`) |
| `neptun/eventWatcher.js` | Reads the channels, Kontur's facts (launches, ballistic alerts) and the MiG-31K entry; decides what is news and for whom (`scope`: everyone, or the regions named); hands ballistic posts to the attack; `recent()` is what is in the air by the channels |
| `neptun/eventFanout.js` | One event → each chat's message: nationwide or by region, the chat's own city first; shared with the replay |
| `neptun/eventState.js` | What the event watcher has read and announced, persisted, so a restart neither repeats nor skips a launch |
| `neptun/nightLog.js` | The bot's memory of the night: every target (with trail and swarm size), every drone launch Kontur listed and every channel post (with mentioned regions), persisted to the data volume |
| `neptun/nightDigest.js` | Facts for a region's night from the log (track tallies by geometry, launch waves where the larger of Kontur's and the channels' number counts, relevant posts), the caption line, the AI prompt body and the no-AI fallback |
| `neptun/regionMentions.js` | Which regions a channel post mentions, via the resolver; computed once at record time |
| `neptun/chatSettings.js` | Persisted per-chat notification categories (incl. «Тихо вночі»; `drones` is off unless switched on) and the chat mode (calm / standard / max); `/settings`; the forum topic a chat subscribed from |
| `neptun/chatNotifier.js` | Last filter before fan-out: category settings + per-chat dedupe of the same warning arriving by two routes; optional per-chat text (`render`) |
| `neptun/targetDedupe.js` | Per-chat memory of live targets already announced, so a chat subscribed to a city and its oblast hears a missile once per stage |
| `neptun/quietHours.js` | Kyiv night hours (`QUIET_HOURS`) in which drone-launch counts arrive without sound |
| `neptun/adminGate.js` | Who may change settings and subscriptions: anyone in private, admins only in groups (cached `getChatMember`) |
| `neptun/groupReplies.js` | Send options that keep an answer under its question and in its topic, the welcome message, commands meant for another bot |
| `neptun/messageRouter.js` | Pure: message text → which reply it asks for |
| `neptun/keyboards.js` | Inline buttons and their 64-byte callback payloads |
| `neptun/statusReport.js` | /status — makes the deliberately-silent degradations visible (each source's last good answer, and why not) |
| `neptun/threatIcons.js`, `neptun/silhouettes/`, `threatMeta.js` | Marker icons (the built-in set, and `icons/` for an operator's own over it) and per-type metadata; `droneName` and `threatKind` turn a `subtype` into a name and into a drawing with a legend row of its own; `threatNature` tells an advisory from a tracked object; alert levels (`entryAlertLevel`), `isAreaOnly`, `groupSize` |
| `neptun/telegramFormat.js` | HTML escaping/wrapping for every outbound message; `sanitizeAiHtml` for AI output |
| `fetchWithTimeout.js` | Every outbound HTTP call goes through this |
| `telegramSender.js` | Queue for unprompted fan-out: a lane per chat (a 429 holds only that chat), most urgent first, room kept in a group's 20 a minute (`takeRoom`), TTL for live targets, send timeout, group→supergroup migration, snapshot/restore for the outbox |

## Conventions that matter here

**Comments explain why, not what.** The existing code documents the reasoning
behind non-obvious choices (why SVG badges instead of emoji, why `\b` doesn't
work on Cyrillic, why a promise rather than a boolean guards in-flight work).
Match that: a comment restating the code is noise, a comment capturing the
constraint that shaped it is why the next person doesn't reintroduce the bug.

**Never serve stale data as live.** This is an air-raid bot. Two sources are
polled and fail apart, and every reader takes `sources/liveSnapshot.js`: a
question never causes a request, which would spend the limit that keeps the
warnings coming. A source with no good answer for 60 s is missing, and its
empty list means nothing: a missing Kontur list is named in `missing` (its
targets leave the picture and are never called gone), missing sirens come as
`alerts.unknown` (no transition is announced or seeded, and no text says there
is no alert), so hand `alerts` on whole. `get()` throws, and `getOrNull()`
returns null, only when both are gone. A copy Kontur's cache repeats is not a
good answer. Rendered frames are reused only while a fingerprint of the data is
unchanged (`neptun/frameCache.js`), and the alert watcher skips a tick entirely
rather than reason from state it can't trust. When in doubt, say nothing rather
than say something outdated.

**Bias asymmetrically.** Alerts go out immediately; all-clears must be
confirmed. The costs of the two mistakes are not symmetric, and the code should
show that they were weighed. Alert levels (since Sept 2026: 🟡 yellow = drone
threat, 🔴 red = missile / massive drone threat; alerts.in.ua's `alert_level`)
follow the same rule: yellow → red goes out at once, red → yellow is held like
an all-clear, and an entry with no level counts as red — but the text never
says "червоний рівень" unless the feed did (`entryAlertLevel().known`). A town
or hromada under its own siren never puts its raion or oblast under one: some
have been on for months and would hide the next real alert.

**A centroid is not a place.** `areaOnly: true` means only an oblast is named,
and any lat/lon is its centroid. Such a track never gets a distance, a
direction, a course, a trail or a marker: `buildRegionStatus` puts it in
`threatsArea` (matched by oblast name), the map draws a dashed "по області"
chip, the night log keeps the oblast instead of a sample. Read as a point it
became "БпЛА у регіоні" for a city in another oblast. A target that has a
position and is only *aimed* at an oblast keeps the position and has no course.

**A warning is not a missile.** A risk and a tracked object can look alike: a
`mig31k` entry means "it took off", a threat post means something *may* be
launched. Read as an object, an advisory became "балістика наближається, ~40
км" for a missile nobody had launched. `threatNature()` in `threatMeta.js`
makes the call once; MiG-31K is a nationwide event, never a per-region target:
answers say it in a line of its own ("A launch is not a target either").
`destination: true` means the point is where a target is *heading*, so it reads
"курсом на", not "над", and a target aimed outside a region is not approaching
it. Nationwide events come from text (`eventDetector.js`) and are judged
sentence by sentence, conservatively: a missed take-off is covered by the siren
that follows; a false "Kalibr launched" gets the bot muted. An outlook ("ризик
підвищено", "має арсенал", "підвіз на пускові") is a warning at most, never a
launch. The outlook starts at its first stock or forecast sentence, not at the
top of the post: «Балістика на Черкаси! Ризик повторних атак підвищено.» opens
with a live report and is announced as one. After that sentence a ballistic
mention is a launch only with its own verb, course, target or direction, or as
the one-word shout «Балістика!»; any other bare mention there is an inventory
line to the keywords.

**A launch is not a target either.** Kontur's active drone launches, ballistic
alerts and MiG-31K take-offs stand in every answer as lines of their own, for as
long as Kontur lists them: not counted, no distance, no arrival. Kontur's place
for an alert is where it was detected, so it reads «з боку», never as the place
at risk. While an alert or a MiG-31K is up, or their list is unavailable, no
answer says «✅»: a city once read «загроз не зафіксовано» during a take-off,
because the carrier is in no region. A list that is down is named
(`missingFactsNote`). The time is the first one reported for that id, or none.
`count: 1` may mean "not stated", so `×N` is written from two up and the night
total says «щонайменше» rather than count it as one. The AI's «чому» answer gets
these lines from the bot, not from the model.

**A fast missile without a course is not "approaching".** This holds for those
that have a position (Х-22): one with a heading toward the city is announced
from `BALLISTIC_ALERT_KM`; one whose course is unknown only from
`BALLISTIC_NO_COURSE_KM` (200), and it is worded «курс невідомий» (other types
keep their wording). A dot 395 km away with no direction told a whole city a
missile was coming for it.

**Ballistics have a place and no position, and one message per attack.** Kontur
gives a target and a count. So there is no distance, course or time for them,
and a place counts as a chat's own only where it cannot be a neighbour's: a city
within 15 km of its centre (or «поруч» inside its circle), an oblast inside its
border, Київщина also for Київ. A target that names only an oblast is every
city's in it, with «точне місце невідоме». A message per track id and stage made
eight missiles read as dozens: ids, posts and Kontur's alerts feed one record, and a
chat gets one message that is edited, with sound only when something changes for
the reader (a higher step, a second region, something new after a quiet gap).
The total is the larger of Kontur's count and the channels', never their sum.
An attack that falls silent is "no longer in the data", which is not a відбій.
A stand-down ends only what is older than it: posts are read late after an
outage, and one that called off a missile launched since would be the worst
message this bot can send.
Every message about a target carries the official siren's state, or says it is
unavailable: Kontur's terms forbid warnings built on its data alone. A warning
never waits for it.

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
launch and does not make it a threat (`detectInClause`). Ballistic, Zircon and
Kinzhal stages do not go out one by one: they feed the attack, which hears
every such post before the is-this-news windows, as those are for messages.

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
page, so any picture on a transparent background (nose up) works, and its alpha
is its shading: a wing at 64 % reads apart from the body. Never draw a mask over
itself to thicken it, which fills the shading in. The class decides colour,
urgency and speed; `threatKind` only which drawing and which legend row. Maps
are rendered at `RENDER_SCALE` 2, 2560×1600: Telegram keeps no more, and shows a
smaller picture enlarged. Solid line = trail, white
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

`docker compose up -d --build`. `KONTUR_API_KEY` and `ALERTS_IN_UA_TOKEN` are
needed beside `BOT_TOKEN`; without one the bot runs and says that source is
unavailable. One volume, `subscriptions` for `/app/data`. It holds user data
(subscriptions, per-chat notification settings, last announced alert state, the
running attack and what each chat was told of it), and losing it is silent, so
never remove it as "just a cache".
