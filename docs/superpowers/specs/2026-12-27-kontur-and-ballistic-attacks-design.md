# From NEPTUN to Kontur, and one message per ballistic attack

Date: 27 December 2026. Status: approved in conversation (see "What was agreed").

## Why

Two things, asked for together:

1. The bot's data moves from NEPTUN to the Kontur API.
2. During a ballistic attack the bot floods. In the operator's words, it is "a
   flood of messages that makes it look like there are dozens en route".

The flood was measured on a made-up salvo of 8 ballistic tracks heading for
Kyiv, run through `scripts/replay.js`. A chat subscribed to «київ» in standard
mode got 20 messages in about two minutes: 1 advisory, 1 alert, 2 channel
events and 16 target messages. None of them gave a total. It happens because
every track id is its own event, each stage of it is another message, and three
routes (map targets, channel posts, advisories) describe the same attack
without knowing about each other.

The strike of 26 December 2026 shows the same thing at the source. Between
00:11 and 00:15 UTC @war_monitor alone posted 11 times («Вихід у напрямку
Києва», «Третій вихід», «Київ — спуск балістики! Восьма»). Its own summary the
next morning: 8 ballistic missiles and 4 «Циркон»/«Онікс».

## What was agreed

- NEPTUN goes completely. No fallback to it, no side-by-side period: the
  operator has already checked Kontur.
- Sirens (тривога, відбій, levels) come from alerts.in.ua.
- Channel posts come from 2–3 active, trustworthy channels, not from dozens.
- One ballistic message per attack; a new sound only when something changes for
  the reader. A new wave starts after 10 quiet minutes.
- If a source stops answering the bot says so. It never shows an empty sky.

## Goals

- A chat that follows one region gets the siren plus at most three messages with
  sound per ballistic wave, whatever the number of missiles, ids and posts. Each
  further region in another oblast can add one.
- That message gives a total, says where the missiles are going, and says
  whether the official siren is on.
- Everything the bot answers today keeps working: map, region report, «що
  летить», «чому тривога», night summary, settings.
- The two data sources fail separately. Kontur down does not silence sirens;
  alerts.in.ua down does not silence missiles.

## Non-goals

- Kontur webhooks. They need a public HTTPS endpoint the bot does not have, and
  polling every 3 s is close enough.
- Renaming the `neptun/` folder. It would touch every import and bury the real
  change. New code lives in `sources/`.
- Linking ballistic tracks to each other. The rule stands: a wrong link silences
  a new missile.

## Anti-goals

- A warning that waits: for an edit, for a second source, for the siren.
- "No alert" or "nothing flying" said because a source did not answer.
- A missile aimed at another city announced as approaching yours.

## Constraints

**Kontur** (`https://kontur.systems/api/public/v1`, header `X-Api-Key`)

- Snapshots only, no push, no history. A separate limit for each endpoint:
  30/min for `ballistic-missiles`, 15/min for the others. Going over gives 429
  and a 2-minute block; more than 3 times in an hour, a 2-hour block. The budget
  belongs to the key, so two bots on one key share it.
- Terms, §5: the data must not be the only source for warnings, must not be
  presented as official, and the official alert has priority. A breach costs the
  key.
- Kontur's API page offers free access to officials, charities, NGOs and "own
  alerting", and says public maps, apps and bots get it only for payment. Whether
  this key covers this bot is between the operator and Kontur; nothing in the
  code depends on it.
- Measured on 360 reads over 7 minutes on 27 December:
  - `current_position` is Kontur's own estimate. It moves towards
    `target_position` between reports (a jet drone: 11 km in 1.5 min) while
    `timestamp` stays the same, and stops about 0.2 km short of it.
    `timestamp` is therefore the time of the last report, up to 12 min back.
  - `target_position` is the next named place, not the end of the flight.
  - Names are nominative and can carry a prefix («В районі: Корюківка») or be a
    city district («Троєщина», «Лісовий масив»).
- Ballistic entries have a target and a count (`count` is the number of physical
  targets), but no position and no course.
- **Not seen live:** ballistic and cruise endpoints were empty the whole time.
  Their shape is taken from the published schema.

**alerts.in.ua** (`https://api.alerts.in.ua/v1/alerts/active.json`,
`Authorization: Bearer`)

- 8–10 requests a minute, 12 at most, per IP. Answers 304 to
  `If-Modified-Since`.
- Entries are oblast, raion, city or hromada, with `alert_level` and
  `threats[]`. They also include artillery shelling and street fighting, which
  are not sirens.
- A hromada or a city can be under an alert while its raion is not, and some have
  been for months (Липецька, since September).
- Raions carry their current names (Звягельський, Самарівський, Шептицький,
  Берестинський, Володимирський, Сіверськодонецький). NEPTUN's files and the
  bot's own entry for Звягель use the old ones.

**Telegram previews** (`https://t.me/s/<channel>`)

- `?after=<id>` returns only newer posts, 5–7 KB compressed.
- A reply carries the post it answers in front of its own text, and @kpszsu gives
  its stand-down as a reply to the threat. The bot's parser takes the first text
  in the block, so today it would read «Відбій загрози балістики» as a new
  «Загроза балістики». NEPTUN's feed hid that; reading the page does not.
- Posts of 25–26 December the detector gets wrong: «По балістичних цілях чисто.»
  is read as a launch, «Наближення Циркону Київ/Бровари.» as nothing.

## Approaches

**Where sirens and posts come from**

| Way | Trade-off |
|---|---|
| Keep NEPTUN for sirens and posts only | Smallest change, but keeps the dependency being left |
| **alerts.in.ua and three channels (picked)** | One more token; every source now has one job |

**How to stop the flood**

| Way | Trade-off |
|---|---|
| Quiet window: ballistics once per N minutes per region | Small, but hides that the city became the target |
| Switch on the existing live board (`LIVE_MESSAGES`) | It follows warnings; every new id would still ring |
| **One attack, shared by all routes (picked)** | New module, but the only one that knows what the reader was already told |

## Design

### 1. Sources (`sources/`)

**`konturApi.js`** — one request to one endpoint through `fetchWithTimeout`.
Returns `{ threats, generatedAt }`; an error carries `status` and
`retryAfterMs`.

**`konturPoller.js`** — asks each of the six endpoints on its own clock:
`ballistic-missiles` every 3 s, the others every 5 s, never two requests at once
to the same endpoint.

- 429: wait `Retry-After` (120 s if absent). After a second 429 within an hour
  that endpoint runs at half speed for the next hour, so the 2-hour block is
  never reached.
- 401/403: a configuration problem. Retry every 5 min and show it in `/status`.
- Other failures: the next turn.
- An endpoint with no good answer for 60 s is *missing*. Its targets leave the
  snapshot and its name goes into `missing`. Until then the last answer is used,
  aged by each target's own time.
  Kontur caches its answers for a moment. One whose `generated_at` is no newer
  than the last one from that endpoint is a repeated copy: it does not count as a
  good answer, so a cache that got stuck becomes `missing` after the same 60 s
  instead of passing for the present.

**`konturThreats.js`** — pure: Kontur entry → the threat shape the bot already
uses.

| Kontur | `type` | Notes |
|---|---|---|
| Drone, StrikeUav | `uav` | |
| JetUav, Geran5 | `uav`, title «Реактивний БпЛА» | class `jet` as today |
| ReconUav | `recon` | |
| Lancet | `uav`, title «Ланцет» | |
| Fpv | `fpv` | |
| Banderol | `missile`, `subtype: banderol` | |
| Missile | `missile` | |
| Kh22 | `missile`, `subtype: kh22` | keeps ballistic timing |
| KAB | `kab`, `destination: true` | point is the target |
| Ballistic, Oniks, Zircon, Kinzhal, Oreshnik | `ballistic`, `destination: true`, `subtype` | point is the target |
| Mig31K | `mig31k`, `advisory: true` | nationwide event, as today |
| BallisticAlert, Launch | not a target | go to the event watcher |
| an unknown type | the endpoint's usual type | a new name must not hide a target |

- `updatedAt` is Kontur's `timestamp`.
- For targets with a position: `positionEstimated: true`, so
  `estimatePosition()` does not move them a second time.
- `heading` is worked out from position to target when they are at least 1 km
  apart. Closer than that, the last heading worked out for that id is kept.
- `courseTo: { name, lat, lon }` is where it is going. Texts say «курсом на
  Макарів».
- `trail` is built from the poller's own history, `region` from the boundaries.
- «В районі: X» becomes X, marked approximate. A name that is an oblast and not
  a town makes a target without a position `areaOnly`. One with a position
  keeps it; only its course is unknown, because a centroid is not a direction.

**`alertsUaApi.js` + `alertsUaPoller.js`** — every 8 s with
`If-Modified-Since`; 200 and 304 both count as a good answer. Missing after 60 s.
Result: `{ oblasts, raions, cities }`, the first two as now, plus `cities`.

- Only `alert_type: air_raid` is a siren.
- `reasons` are `source_message` where given, otherwise words for the threat
  type («Ракетна загроза», «Дронова загроза», «Загроза балістики», …).
- «м. Київ» and «м. Севастополь» arrive as oblasts and keep the keys the bot
  uses today («м. київ», «севастополь»).
- City and hromada alerts are announced to that city's subscribers only:
  «м. Нікополь» and «Нікопольська територіальна громада» to Нікополь. They never
  put a raion or an oblast under alert: some last for months, and an oblast that
  is always under alert hides the next real one. Its report, caption and AI
  prompt list them with their level («Тривога лише в окремих громадах: …») and
  never say «Тривоги немає» next to them.

**`channelFeed.js`** — reads the channels by handle: a full page the first time,
`?after=<last id>` later. One channel failing does not cost the others.

Default channels, every 10 s:

| Channel | Why |
|---|---|
| @kpszsu | The Air Force. Official, active, short, gives the stand-down |
| @monitorwarr | Named the ballistic threat 1–2 min before @kpszsu on 23 and 25 December; one post per event; MiG-31K and Ту-95 |
| @war_monitor | Launches as they happen and a stand-down; missed the 22:03 wave of 25 December, so never the only one |

Left out: @Ukrainian_Intelligence (bare district names), @rozvidkaneba
(advertising in every post), @eRadarrua (a post a minute). `EXTRA_CHANNELS`, the
night-log poller and the title-to-handle directory go. `EVENT_CHANNELS` still
overrides the list, by handle; `none` still switches events off. A list with no
usable handle in it (titles, or `all`, which meant NEPTUN's whole feed) falls
back to the three defaults with a warning in the log, never to silence.

**Snapshot** (`liveState.js`, rewritten): every reader gets
`{ threats, facts, missing, alerts, dataAt, dataAgeMs, skewMs, source }` from the
pollers' memory. `facts` are the launches and ballistic alerts that are not
targets. When the siren source is missing, `alerts` is empty and carries
`unknown: true`, so everything that is handed the alerts is handed that too. A user's question never causes a request.
At start-up the first question waits for the first answers, 8 s at most. `get()`
throws only when both sources are missing.

A poll that changed something wakes the alert watcher.

**Boundaries** ship with the bot (`neptun/boundaries/`), made from the OCHA
"Ukraine – Subnational Administrative Boundaries" set (CC BY-IGO, valid from
11 November 2026), with source, licence and commands beside them. Tried with
mapshaper at 3%: shared borders stay shared, all 27 oblasts and 139 districts
survive, and the files are no bigger than today's. Its raion names are the ones
alerts.in.ua uses. The city features of Київ and Севастополь are left out of the
raion file, as they are today. Nothing is downloaded at start-up and the
`geo-cache` volume goes.

### 2. When a source is missing

- **Sirens unknown:** no transition is announced and none is seeded. Texts and
  the map say «Стан тривоги невідомий», never "no alert". A region that was
  subscribed to in that time was shown no state, so an alert that is on when the
  sirens return is announced to it.
- **Targets unknown:** texts and the map say which kind is missing («Дані про
  балістику недоступні»). A target of that kind is never called gone.
- People in the middle of something are told once and told again when it is back,
  as today, now separately for targets and sirens.
- A source that was missing at start-up is taken as it stands when it first
  answers: its targets are not announced as new, and the siren state is compared
  with what subscribers were last told, exactly as after a restart. Ballistics
  are the exception, at start-up and after an outage: an id not seen before is
  announced if its report is under 3 minutes old.
- No key or token: the bot starts, logs it, shows it in `/status`, and treats
  that source as missing.

### 3. A target aimed elsewhere is not approaching

A `destination: true` target outside the region is not announced to it. Today an
unknown course counts as "approaching" within 120 km, which with Kontur would
warn Чернігів about a missile aimed at Kyiv.

For ballistics, a target place counts as the chat's own in these cases and no
others, so that no city's missile becomes its neighbour's:

- a city: within 15 km of its centre («ціль — Київ»), or elsewhere inside its
  circle («ціль поруч — Бориспіль»);
- an oblast: inside its border; and for Київщина, Київ («поруч»), which is a
  separate unit on the map;
- a launch post that names the region, by the rules that match posts to regions
  today.

### 4. One attack, one message

**`neptun/ballisticAttack.js`** — pure state of the attack going on now, fed by:

- Kontur's ballistic targets on every watcher tick: id, weapon, place, count;
- channel events: `ballistic_threat`, `ballistic_launch`, `zircon_threat`,
  `zircon_launch`, `kinzhal_launch`, and the stand-down `ballistic_over`;
- Kontur's BallisticAlert, whose place («Крим») is where the threat was
  *detected*: by Kontur's docs not a launch site, and not a region at risk. It is
  said as «Загроза з боку: Крим».

An attack starts with the first of these. It ends with a stand-down, or after 10
minutes with nothing new and nothing listed (`BALLISTIC_WAVE_GAP_MS`). A bare
threat with no launch ends after 60 minutes. What comes next is a new attack,
except that a bare threat («загроза балістики триває») within 30 minutes of an
attack that ended by silence is still about that one. If that attack never got
past a threat, it is opened again without a sound: its message must not go on
saying that nothing new has come. A post that is already older than the silence
that ends an attack starts none.

A stand-down ends only what is older than it. Posts are read late after an
outage or a restart, and by then a new missile may be flying: a target that
appeared, or a channel's post written, after the stand-down keeps the attack
going. The stand-down's line gives the time the channel wrote it, not the time
the bot read it. The same holds for the other stand-downs (aviation, MiG-31K).

The attack hears every ballistic post that passed the detector, the AI reader and
the age limit, before the "is this news" windows: those windows are for messages,
and here the steps below do that job. A stand-down counts when @kpszsu says it,
or when no channel that raised the threat still stands by it; if only Kontur saw
the attack, any of the three channels can end it. Kontur's own BallisticAlert
never holds a stand-down back.

**`neptun/attackMessages.js`** — one message per chat, not per region: a chat
that follows Київ and Київщина has one attack, not two.

What the chat was last told is a step:

1. **threat** — a risk, nothing launched
2. **launch** — launched, and no place is known yet
3. **yours** — the target is one of the chat's regions, by Kontur, or a post names
   it. A post may name a region the missile only flies over («Балістична ракета
   на Сумщині, курсом на Чернігівщину»), so on a post alone the title says
   «напрямок», and «ціль» only once Kontur gives the place. When Kontur names
   only an oblast, that is the target of the oblast and of every city in it
   (Київ for Київщина): nobody knows which one it is. The title names the oblast,
   and the place line says «точне місце невідоме».

The attack is nationwide, but a wave is counted per chat: if Харків is hit every
8 minutes all night, a chat on Київ that was told "yours" at 01:00 hears a new
sound for the missile at 02:00, because nothing new had been aimed at it for 10
minutes. Its totals start again with that wave.

| What happens | What the chat gets |
|---|---|
| A higher step | New message with sound |
| Launch with a known target that is not the chat's | Silent edit; the step stays. If the chat has no message yet, one message without sound. A vaguer post after it («Пуск балістики!») changes nothing |
| First threat, even if the post names another region | New message with sound: the first word of a weapon goes to everyone, as today. Also when Kontur listed a missile on another city a moment earlier and the chat's only message so far came without sound: which source is read first must not decide who hears a threat |
| A second of the chat's regions, in another oblast, becomes a target | New message with sound |
| More missiles, new count, siren on or off | Silent edit |
| Stand-down | Last edit. A separate message, without sound, only if no siren is on in the chat's regions, because the siren's own відбій follows otherwise |
| 10 quiet minutes | Last edit: no longer in the data, and this is not a відбій. A stand-down within the hour after that still replaces it |

What it looks like:

```
💥 Балістика: ціль — Київ

  • Київ: балістика ×4, «Циркон» ×2
  • Також: Харків ×1

За даними моніторингу з 02:11: 7 ракет, з них зараз у даних 3.
🔴 Офіційна тривога: Київ, з 02:11
Оновлено: 02:14
```

```
⚠️ Загроза балістики

Загроза з боку: Брянськ
Пуску не зафіксовано.
Офіційна тривога у ваших регіонах не оголошена.
```

- The total is the larger of two numbers, never their sum: Kontur's (the ids seen
  in this attack, each at its highest `count`) and the channels' («4 балістики»,
  «Восьма»). Without either, no number.
- A chat subscribed to the whole country has no region of its own: it gets the
  steps threat and launch, and the siren line counts the oblasts under alert.
- The siren line is the cross-check with the official source that Kontur's terms
  ask for. A warning never waits for it. It can say «дані про тривогу
  недоступні». Messages about cruise missiles, Х-22, KABs and drones get the
  same line, and events that come from Kontur are signed «КОНТУР, неофіційні
  дані»; the attack message carries that signature in its last line while
  anything in it comes from Kontur («Оновлено: 02:14 · КОНТУР, неофіційні дані»).
- An older message of the same attack ends with «Далі — у новішому повідомленні
  нижче».
- Edits: at least 5 s apart per chat, and only while no message could go out at
  that moment. One that waits for its own chat's 429, or for room in a group's
  minute, holds nobody else's edits. A 429 on an edit pauses edits, not warnings.
- A queued message is withheld when the chat has already been told a higher
  step. One that expired or failed was not told, nor was one withheld with
  nothing newer behind it: the next check writes it anew from what is true then.
- Settings: the «Балістика» category, a «Кинджал» among Kontur's targets
  included. A chat with it off and «МіГ-31К» on still gets a «Кинджал» launch
  from a post, as today. A MiG-31K stand-down does not end an attack.
- The state is saved. After a restart the bot keeps editing the same message. A
  ballistic target not seen before the restart is announced if its report is
  under 3 minutes old.

Ballistics leave `alertWatcher`'s per-target messages. Cruise missiles, Х-22 and
KABs stay there, changed only by the siren line.

### 5. Events from Kontur

`eventWatcher` gets a second way in for facts that are not posts:

- **Launch** → `uav_launch`: counts from one poll are added up, sites are named.
- **BallisticAlert** → `ballistic_threat`, with the place it was detected at as
  its origin.
- **Mig31K** → `mig31k_takeoff`, by the path that reads the map marker today.

Launches and take-offs pass the same "is this news" rules as posts, so a take-off
is said once whoever says it first. What is listed on the first read, or older than 15
minutes, is not news. An entry that disappears is not a stand-down.

### 6. Words, settings, tools

- Every «NEPTUN» a person sees becomes «КОНТУР» or «alerts.in.ua», whichever
  gave the fact. The map's footer reads «Дані: КОНТУР · alerts.in.ua». The note
  in `/help` says it is an unofficial aggregate of open sources.
- New settings: `KONTUR_API_KEY`, `ALERTS_IN_UA_TOKEN`, `BALLISTIC_WAVE_GAP_MS`.
  They go into `.env.example`, both compose files and the README.
- `/status` shows each Kontur endpoint, alerts.in.ua and each channel: last good
  answer, and why not.
- `RECORD_FILE` and `scripts/replay.js` use the new snapshot and run the attack
  messages, so a real night can be replayed.
- `neptunApi.js`, `neptunStream.js`, `channelIdentity.js`, `channelPoller.js`
  and the `ws` package go, with their tests.
- `README.md`, `CLAUDE.md`, `docs/INSTALL-CasaOS.md` and `replit.md` follow.

## How we know it works

- **The strike of 26 December**, with the real posts of the three channels (the
  night from 22:00 to 01:30 UTC, 99 posts, three waves) and Kontur targets made up from @war_monitor's summary (marked as made up), gives
  a chat on Київ the siren plus at most three messages with sound.
- The made-up salvo that gave 20 messages gives at most 4.
- A missile aimed at Київ gives Чернігів no "target" message.
- With Kontur off, sirens still arrive; with alerts.in.ua off, missiles do, and
  no text claims there is no alert.
- A live run: the bot's own pollers against both services for several minutes
  with no 429, and three maps rendered from that data.

**Cannot be checked before a real attack:** how Kontur's ballistic ids and
counts behave during a salvo. If ids are re-issued the total will be too high,
but the number of messages with sound will not change.

## Calls made without asking

A second reader went through this design and asked ten questions. The answers are
in the text above; these are the ones that were a choice, for the operator to
overrule:

- waves are counted per chat, not nationwide;
- only Київ is "next to" a region (Київщина); no general margin;
- an alert in a single city or hromada is shown in the oblast's report but not
  announced to the oblast;
- a stand-down message of its own comes without sound;
- a missile on another city reaches a chat that had no warning yet as one silent
  message; a threat announced after it still sounds, once;
- the siren line is added to every message about a target.

## Left to the builder

Function names inside modules, file split of the tests, the exact shape of the
saved state, and log wording.
