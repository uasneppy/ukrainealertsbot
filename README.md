<div align="center">

# Ukraine Air-Raid Alerts Bot

**Live air-raid threat maps for Ukraine, right in your Telegram chat.**

[![CI](https://github.com/uasneppy/ukrainealertsbot/actions/workflows/ci.yml/badge.svg)](https://github.com/uasneppy/ukrainealertsbot/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A5%2022.12-339933?logo=nodedotjs&logoColor=white)](package.json)
[![Telegram Bot](https://img.shields.io/badge/Telegram-bot-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![Tested with Vitest](https://img.shields.io/badge/tested%20with-Vitest-6E9F18?logo=vitest&logoColor=white)](__tests__)

</div>

---

A self-hosted Telegram bot that draws its own map of Ukraine's air-raid alerts and tracked threats. Type **«тривога»** ("air-raid alert") in a chat and it replies with a fresh map of the whole country. Type a city or oblast and you get a zoomed-in map of that region. Ask **«чому тривога»** ("why is there an alert?") and an AI summary explains what the monitoring channels are reporting. Subscribe a chat to a region to get pushed alert, all-clear and incoming-missile notifications.

It is built for families, neighbourhood and work group chats, and for anyone who wants to run their own instance. The bot speaks Ukrainian: every reply and notification is in Ukrainian, and it understands region names in any grammatical case.

Targets come from [Kontur](https://kontur.systems/api), sirens from [alerts.in.ua](https://alerts.in.ua), and posts from three public Telegram channels. The map is not a screenshot of someone else's website. The bot renders it itself in headless Chromium with Leaflet, so the look, labels and zoom are fully under its control.

> [!IMPORTANT]
> This is an unofficial aggregate of open sources, **not a warning system**. Data can be delayed or inaccurate. The bot says so in `/start` and whenever a chat subscribes. Always follow the official air-raid siren, the «Повітряна тривога» app and your local authorities.
>
> **Running a public bot?** Kontur's API page allows public bots only on a paid plan. Its terms (§5) forbid warnings built on its data alone, so every target message carries the state of the official siren. Kontur's data is never presented as official.

## Table of contents

- [✨ Features](#-features)
- [🧭 How it works](#-how-it-works)
- [🧰 Tech stack](#-tech-stack)
- [🚀 Getting started](#-getting-started)
  - [Prerequisites](#prerequisites)
  - [CasaOS](#casaos)
  - [Prebuilt Docker image](#prebuilt-docker-image)
  - [Docker Compose](#docker-compose)
  - [Run locally with Node.js](#run-locally-with-nodejs)
- [🔧 Configuration](#-configuration)
- [💬 Usage](#-usage)
- [📁 Project structure](#-project-structure)
- [🧪 Development](#-development)
- [🩺 Troubleshooting](#-troubleshooting)
- [❓ FAQ](#-faq)
- [🤝 Contributing](#-contributing)

---

## ✨ Features

### Maps on demand

- **National map.** Oblasts and raions under alert are filled with their alert level (🔴 red / 🟡 yellow). Every target type has a marker of its own, and a legend counts the targets by type. A salvo on one city is one marker with its count. Maps are 2560×1600, as large as Telegram keeps a photo.
- **Region maps.** These cover all 24 oblasts, Crimea and 30 major cities, including Kyiv and Sevastopol. A city view stays tight on the city and its immediate surroundings, while an oblast view shows the whole oblast. Markers in a region map get text labels: the threat type plus the place it is named with.
- **Drones by name.** Where Kontur tells them apart, labels, answers and warnings say «Реактивний БпЛА», «Герань-5», «Молнія» or «Ланцет» instead of just «БпЛА».
- **What has just been launched.** Under the map and in every text answer: `🛫 Пуски БпЛА: Орел ×3 · 20:10` ("drone launches: Oryol"), `⚠️ Загроза балістики з боку: Крим · з 20:14` ("ballistic threat from Crimea") and `🛩️ Зліт МіГ-31К · з 20:51` ("MiG-31K take-off"), for as long as Kontur lists them. They are not counted as targets: nobody knows yet where a launched drone is going, and a threat is not a missile.
- **Natural-language region parsing.** «Київ», «в Києві», «київській області», «харківщина», «на Буковині» and «в Криму» all resolve. A bare region name only triggers a map when it is the *whole* message, so ordinary group conversation like «їду в Київ» ("I'm going to Kyiv") won't get a reply.
- **Inline buttons.** 🔄 refreshes the map in place by editing the photo, so the chat doesn't fill with near-identical maps. Region maps also have 🔔 subscribe / 🔕 unsubscribe and 🌙 "what happened overnight" buttons.
- **Optional street tiles** for the city view. Set `STADIA_API_KEY` (or your own tile URL) to see which street a threat is over. Without it the map has no external dependencies: it shows boundaries only and renders offline.
- **Degrades to text.** If Chromium fails, the bot still sends the facts it has (alert state, threats, distances) as a text report instead of an apology.

### AI explanations (optional, Claude)

- **«чому тривога»** explains the current alerts from the live data plus posts from the last 45 minutes (Air Force channel [@kpszsu](https://t.me/kpszsu) and the monitoring channels), each with its time. Older posts are never presented as the current reason.
- **«чому тривога в києві»** answers the user's question for one region, using the live data plus fresh, dated posts.
- **Night digest.** «що за ніч у києві» ("what happened overnight in Kyiv") summarises what flew over or near a region since 18:00 Kyiv time, and how many drones were launched. Kontur and the channels report the same launches, so of two numbers for one wave the larger counts.
- **No hard dependency.** Without `ANTHROPIC_API_KEY`, or when the API fails, every one of these still answers. «чому тривога» sends the live summary and the fresh posts with their times, the region question gets the live report, and the night digest lists the plain facts.
- **AI never sends pushes.** Notifications are rule-based. Claude only summarises when someone asks.

### Subscriptions and push notifications

- **Alert and all-clear.** An alert is pushed **immediately**. An all-clear (відбій) is only sent after it has **held for 30 s** (`CONFIRM_OFF_MS`), because a premature all-clear costs more than a late one. While a target is still in or close to the region it must hold for 90 s (`CONFIRM_OFF_THREAT_MS`), and the message says how many targets are still in or near the region.
- **Alert levels.** Since September 2026 an alert has a level: 🟡 **yellow** is a drone threat and 🔴 **red** is a missile, missile-and-drone or massive drone threat. Yellow → red is sent at once. Red → yellow is held like an all-clear. An entry without a level is treated as red, but the bot never *says* "червоний рівень" (red level) unless alerts.in.ua said so. Only air-raid alerts count. An alert in a single city or hromada is told to that city's subscribers; the oblast's report lists it but is not put under alert.
- **One message per ballistic attack.** However many missiles, ids and posts, a chat gets one message per attack and it is edited as the attack goes on: the total, where the missiles are aimed, whether the official siren is on. A new message with sound arrives only when something changes for the reader: a risk becomes a launch, one of the chat's regions becomes a target, a second region in another oblast does, or something new is aimed at it after 10 quiet minutes (`BALLISTIC_WAVE_GAP_MS`), which also ends an attack. A city counts as the target only within 15 km of its centre (or «поруч» inside its circle), so one city's missile is never its neighbour's. Kontur gives ballistics a target and a count, not a position or a course.
- **Live target alerts.** A cruise missile or a guided bomb (KAB) gets its own message when it **approaches** a subscribed region and again when it **enters** the region. "Approaches" means either within 120 km and heading roughly toward it (`LIVE_ALERT_KM`), or expected there within its type's lead time, whichever comes first: a cruise missile is announced about 12 minutes out (roughly 160 km at a typical speed), a KAB 5 minutes out. A target aimed at a place outside the region is not announced to it. A missile as fast as a ballistic one that has a position (Х-22) is announced within 400 km (`BALLISTIC_ALERT_KM`); one whose course is not known only within 200 km (`BALLISTIC_NO_COURSE_KM`), and then as «курс невідомий», not «наближається». When the last report is old, the bot also works out where the target probably is by now; that can bring a warning forward, never cancel one, and such times are worded as estimates.
- **The siren stands next to every target.** Each message about a target ends with the official siren's state for the chat's regions, or says that the data about it is unavailable. A warning never waits for it.
- **Drones are opt-in.** «🛸 Дрони поруч» in `/settings` is off by default, so a drone-heavy night doesn't become a flood of messages. A chat that turns it on hears about attack drones within 25 km of a city (`DRONE_ALERT_KM`) or on approach to an oblast, at most once per 3 minutes per region (`DRONE_QUIET_MS`), several drones in one message.
- **Three modes per chat.** «Спокійний» (calm): alerts, targets already over the region or heading for it, ballistics; launches and carrier take-offs arrive silently at night. «Стандартний» (standard, the default): also targets on approach. «Максимальний» (maximum): also targets on course that are still far.
- **Says when it cannot see.** Targets and sirens fail apart. When either has been unreadable for 45 s (`DATA_LOST_MS`), chats in a region with an alert running or a target that was on its way are told once that the bot has no data, and once more when it is back. Silence is never left to read as calm, and unknown sirens change no alert state.
- **Area-only targets are not points.** If only an oblast is named («Ракета на Одеську область», "missile toward Odesa oblast"), the bot shows no distance and no course, only "по області · точне місце невідоме" ("somewhere in the oblast, exact position unknown").
- **A warning is not a missile.** A *risk*, such as a ballistic threat or a MiG-31K take-off, is never presented as an inbound missile and does not hold an all-clear.
- **One target, one message per stage.** A target that drops out of one answer and comes back, or swings its heading, is not announced again. A chat subscribed to both a city and its oblast hears a missile once, not once per region. Ballistic attacks go under the «Балістика» setting, other targets under «Цілі поблизу».
- **KABs on a front-line oblast are grouped.** After one KAB message for an oblast, further ones are held back for 10 minutes (`KAB_OBLAST_QUIET_MS`) and counted in the next message. A new bomb already located over the oblast is never held.
- **Optional: the same target under a new id** (`TRACK_LINKING=on`). A source can give a target a new id; with this on, a target whose place, course and speed fit one that just vanished is not announced a second time. Ballistic missiles are never linked. Off by default.
- **Optional: one live message per region** (`LIVE_MESSAGES=on`). The newest target warning per chat and region is edited in place as the targets move, and closes with «ціль пройшла» or «зникла з даних» (never "shot down", never an all-clear). Anything that grows still arrives as a new message with sound. Off by default. Drone warnings are never edited: the live picture this is built from covers missiles and bombs only. The ballistic attack message does not depend on it.
- **Partial alerts say so.** When only some districts of an oblast are under alert, the message names them.
- **Reconciles after restart.** The bot remembers what it last told each region. If an alert started or ended while it was down, it announces that on the next start, as long as the bot was down for less than 6 hours (measured from its last heartbeat). It never re-sends alerts that were already announced.
- **Says where things stand.** The reply to `/subscribe` includes whether the region is under alert right now.
- **Times are to the city, at the weapon's own speed.** When the missile is named (Х-101, Калібр, Циркон, Х-22/32, Кинджал, Іскандер…) its typical speed is used, and the time counts down to the city itself, also once the missile is already inside the zone. For an oblast it is the time to the border and says so («до межі області ≈ N хв»).

### What is in the air right now

- **«що летить»**, **«ракети?»**, **«де калібри»** or `/eta`: every missile in the data, a salvo as one line, with the cities on its course and the time to each, for example `Ракета Х-101 ×3, курс на захід` / `Київ ≈ 14 хв · Житомир ≈ 24 хв · Рівне ≈ 37 хв`. A subscribed chat gets its own regions first.
- **«підліт київ»**, **«скільки летіти до львова»**, **«що летить на харків»** or `/eta київ`: the same for one place, with distances and the nearest drone.
- **No invented times.** A missile whose course, place or fresh report is missing is listed as exactly that. When the list is empty the answer says it is **not** an all-clear. Times assume the missile keeps its course.
- **What the channels just wrote** is quoted underneath with its time, because the map often lags behind them. A post drops out once the missile must have landed or the threat was called off.

### Nationwide events

- **What it detects:** signs of a strike being prepared, strategic aviation take-off (Tu-95/Tu-160/Tu-22M3), cruise missile launches and missiles entering Ukraine, Kh-22/Kh-32, Zircon/Oniks, MiG-31K take-off and Kinzhal launches, Kalibr carriers at sea and launches, ballistic threats and launches, attack-drone launches with counts, and the stand-down of a ballistic or Kinzhal threat. Ballistic, Zircon and Kinzhal events join the attack message.
- **Your own city first.** When the post names a region the chat follows, the message opens with «🎯 Стосується вас: Київ» and goes ahead of everything else queued for that chat.
- **Follows the attack through.** Each stage is its own message, so "ready to launch" never swallows the launch. Once missiles are flying, the turns a channel reports go only to the chats of the region they name, quoting the line about that region, at most every 10 minutes per weapon and region.
- **Stand-downs are confirmed.** «Відбій загрози балістики» goes out when the Air Force says it, or when no channel that raised the threat in the last 30 minutes still stands by it. It always adds that the siren has its own all-clear.
- **Where it reads them:** three public channels through their `t.me/s/` preview — the Air Force (@kpszsu), @monitorwarr and @war_monitor, whose nightly forecasts and after-action tallies are filtered out (`EVENT_CHANNELS`) — and Kontur, for drone launches, ballistic alerts and the MiG-31K take-off. What comes from Kontur is signed «КОНТУР, неофіційні дані». A channel not heard for a day shows up in `/status`.
- **A restart neither repeats nor skips.** What was already read and announced is kept in `data/eventState.json`: a launch posted while the bot was down is still announced if the post is under 15 minutes old, with its age («8 хв тому»), and nothing is said twice.
- **What kind of event it is:** keywords pick the posts that may be an event, then Claude (Haiku 5.5 by default) reads each of those and says whether it reports something happening now, a warning, or background — an arsenal estimate, a forecast for the night, drones brought to launch sites. Background is not sent, a warning is never sent as a launch. Claude can drop what the keywords found or correct its kind (launch or warning) within the same weapon; it cannot announce a weapon the keywords found nothing on, and its quote and count must be in the post. A forecast or stock sentence does not hide a live report next to it: «Балістика на Черкаси! Ризик повторних атак підвищено.» is still a launch, with or without Claude. Only a bare mention of ballistics that follows such a sentence, with no verb, target or direction and not the one-word «Балістика!», is left to Claude alone and is not sent when Claude does not answer. If it does not answer within 4 seconds, fails or is rate-limited, the keyword verdict is sent as it is, so a launch never waits for the API. Needs `ANTHROPIC_API_KEY`; `AI_CLASSIFY=off` turns it off. `/status` shows whether it is answering.
- **How often:** each kind of event is sent at most once per 30 minutes (10 minutes for drone launches), with a quote of the source sentence and its time. A second launch inside that window is still sent when it names a new direction, a larger count, or follows a quiet gap. The text detection is deliberately conservative. Negations and hourly situation summaries are ignored; a retraction cancels only its own clause, so «Відбій по Харкову, але новий пуск балістики на Дніпро» still announces the launch.

### Per-chat settings and group safety

- **`/settings`** has toggle buttons for 10 notification settings (9 categories plus «Тихо вночі») and the mode (calm / standard / maximum). A chat can, for example, mute yellow alerts and only hear about red ones.
- **Says hello.** Added to a group, the bot says what to do first (`/subscribe`) and what anyone can ask. Under Telegram's privacy mode it offers commands only, and `/status` in that group says why ordinary messages go unanswered.
- **Answers in place.** A reply goes under the question and into the topic it was asked in. Commands addressed to another bot (`/help@other_bot`) are ignored.
- **Room for warnings.** Telegram takes about 20 messages a minute into one group. Routine news and answers to messages stop at 14, commands at 17; missile warnings and alerts are never held back.
- **Whole-country subscription.** `/subscribe україна` sends nationwide events only, for a group whose members live all over the country.
- **Admins only in groups.** In a group, only admins can change settings (anonymous admins included).
- **Admins only in groups**, for `/subscribe`, `/unsubscribe` and the subscribe buttons too.
- **No duplicates.** If the same warning arrives by two routes (Kontur and an Air Force post), the chat gets it only once.
- **Quiet at night.** Between 23:00 and 07:00 Kyiv time (`QUIET_HOURS`) drone-launch counts arrive without sound. Alerts and targets always ring. A chat can turn this off with «🌙 Тихо вночі» in `/settings`.
- **Forum topics.** In a group with topics, alerts go to the topic `/subscribe` was sent from.
- **Group upgrades.** When a group becomes a supergroup, its subscriptions and settings move to the new chat id.

### Built to be trusted

- **Never serves stale data as live.** Kontur and alerts.in.ua are polled on their own clocks and answers come from memory, so a question costs no request. A source with no good answer for 60 s is *missing*: its targets leave the picture and the text says which data is unavailable, or «Стан тривоги невідомий» for the sirens. It is never read as "nothing there". A cached copy that Kontur repeats does not count as a good answer.
- **Ages are measured by Kontur's clock, not the server's.** A server clock that runs ahead does not make live targets look old.
- **Every map and report says how old its data is.** The map shows «Дані на 02:14:05», a «затримка N» badge when the data was 30 s old or more, and a note naming the data that is missing.
- **The map draws what it knows and no more.** A target with an uncertain position gets a circle of that uncertainty and a "≈" mark; a destination point is drawn as a ring, not as an aircraft. A course line ending in a dot shows where the target will be in about 4 minutes; a short line without a dot shows direction only. In a city view, arrows at the edge point to targets outside the frame, with the distance where the target's own position is known. The legend counts what is drawn in the picture.
- **Rendered maps are reused only while the data is identical**, for at most 15 s.
- **Fan-out is paced** at about 25 msg/s, with a lane per chat: a flood-wait or a slow chat holds only that chat, and the most urgent message goes first. A live-target message still unsent is dropped after a time that depends on the target (ballistic 60 s, KAB 90 s, missiles and drones 180 s; `TARGET_TTL_MS` overrides it for all), and a message that waited is checked against the present before it goes; a chat that missed one gets a short current summary instead. Chats that blocked the bot are unsubscribed automatically; a chat where the bot lost the right to post is unsubscribed after 3 days of failures.
- **Nothing queued is lost on a deploy.** Unsent messages are kept in `data/outbox.json` and sent by the next process if they are under 10 minutes old (`OUTBOX_MAX_AGE_MS`).
- **Persistent state** (subscriptions, settings, alert state, the running attack, night log) is written atomically to `/app/data`.
- **Liveness.** A heartbeat file feeds a container healthcheck, `/status` exposes otherwise-silent problems, and shutdown on `SIGTERM` is graceful.

---

## 🧭 How it works

```mermaid
flowchart LR
    KONTUR["Kontur API<br/>targets · launches"]
    UA["alerts.in.ua API<br/>sirens"]
    TME["t.me/s channel previews<br/>@kpszsu · @monitorwarr · @war_monitor"]
    GEO["Boundaries<br/>shipped with the bot"]

    subgraph app["Bot process (Node.js)"]
        LIVE["sources/<br/>pollers + live snapshot"]
        ROUTER["messageRouter<br/>+ regionResolver"]
        CTX["regionContext<br/>in · near · area-only"]
        RENDER["mapRenderer<br/>Puppeteer + Leaflet<br/>frame cache"]
        AI["aiAnalysis"]
        AW["alertWatcher"]
        EW["eventWatcher<br/>+ eventDetector"]
        ATTACK["ballisticAttack<br/>+ attackMessages"]
        NLOG["nightLog<br/>+ nightDigest"]
        NOTIF["chatNotifier<br/>settings + dedupe"]
        SENDER["telegramSender<br/>paced queue"]
    end

    DATA[("Volume /app/data<br/>subscriptions · settings<br/>alert and attack state · night log")]
    CLAUDE["Claude API<br/>(optional)"]
    TILES["Street tiles<br/>(optional, city view)"]
    TG(("Telegram"))

    KONTUR --> LIVE
    UA --> LIVE
    GEO --> LIVE
    GEO --> RENDER
    TILES -.-> RENDER

    TG -- "messages · commands · buttons" --> ROUTER
    ROUTER --> CTX
    LIVE --> CTX
    CTX --> RENDER
    CTX --> AI
    NLOG --> AI
    AI --> CLAUDE
    RENDER -- "map PNG + caption" --> TG
    AI -- "explanation · digest" --> TG

    LIVE --> AW
    LIVE --> EW
    TME --> EW
    LIVE --> ATTACK
    EW -- "ballistic posts" --> ATTACK
    EW --> NLOG
    AW --> NOTIF
    EW --> NOTIF
    NOTIF --> SENDER --> TG
    ATTACK --> SENDER

    ROUTER -- "/subscribe · /settings" --> DATA
    DATA --> AW
    DATA --> NOTIF
    NLOG --> DATA
```

**User request path.**
1. `messageRouter` decides what a message asks for.
2. `regionResolver` turns free Ukrainian text into a region.
3. `sources/liveSnapshot` hands over what the pollers last read. At start-up the first question waits for the first answers, 8 s at most.
4. `regionContext` classifies each threat as *in*, *near* or *area-only* for that region.
5. `mapRenderer` draws a 2560×1600 PNG in headless Chromium (a 1280×800 page at double density). Leaflet is inlined from `node_modules`, so there is no CDN at render time.

**Push path.** Kontur's `ballistic-missiles` list is asked every 3 s and the other five every 5 s, never two requests at once to one of them; alerts.in.ua every 8 s. `alertWatcher` runs every 8 s, and a poll that read something new wakes it. `eventWatcher` reads the channels every 10 s. Both hand their events to `chatNotifier`, which applies per-chat settings and deduplication; the ballistic attack keeps its own message per chat. `telegramSender` then delivers them at a safe rate.

**Alert transitions** are deliberately asymmetric:

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Off
    Off --> Yellow: alert starts, sent at once
    Off --> Red: alert starts, sent at once
    Yellow --> Red: level rises, sent at once
    Red --> Yellow: level drops, held CONFIRM_OFF_MS
    Yellow --> Off: all-clear, held CONFIRM_OFF_MS
    Red --> Off: all-clear, held CONFIRM_OFF_MS
```

**Night log.** The sources keep no history: Kontur lists what is in the air now, and a channel preview holds one page of posts. So the bot keeps its own record of every target (type, swarm size, a thinned trail of positions), every drone launch Kontur lists, and every channel post, together with the regions each post mentions. The log is saved to `/app/data/nightLog.json` and covers about the last 26 hours. "Tonight" starts at 18:00 Kyiv time.

---

## 🧰 Tech stack

| Layer | Technology |
| --- | --- |
| Runtime | Node.js ≥ 22.12, plain ES modules, no build step |
| Telegram | [`node-telegram-bot-api`](https://github.com/yagop/node-telegram-bot-api), long polling (no inbound port) |
| Live data | Kontur and alerts.in.ua REST APIs and `t.me/s` previews, through `fetchWithTimeout` (every outbound call has a deadline) |
| Rendering | [`puppeteer`](https://pptr.dev) + system Chromium ([`@sparticuz/chromium`](https://github.com/Sparticuz/chromium) as a fallback) + [`leaflet`](https://leafletjs.com) 1.9, inlined |
| AI (optional) | [`@anthropic-ai/sdk`](https://www.npmjs.com/package/@anthropic-ai/sdk), model `claude-opus-5-5` by default (`ANTHROPIC_MODEL` overrides; see [`aiAnalysis.js`](aiAnalysis.js)) |
| Config | [`dotenv`](https://github.com/motdotla/dotenv) |
| Tests | [Vitest](https://vitest.dev) |
| Packaging | Docker (`node:22-slim` + Debian `chromium` + Cyrillic/emoji fonts), Docker Compose, CasaOS manifest |
| CI/CD | GitHub Actions: tests on every PR and push to `main`; image published to GitHub's container registry on version tags |

---

## 🚀 Getting started

### Prerequisites

- **A Telegram bot token.** Message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token.
- **A Kontur API key** (`KONTUR_API_KEY`), for targets and launches. Ask for one at [kontur.systems/api](https://kontur.systems/api). Kontur's page allows public bots only on a paid plan. Without a key the bot starts and every answer says the data about targets is unavailable.
- **An alerts.in.ua API token** (`ALERTS_IN_UA_TOKEN`), for the sirens. Ask for one at [alerts.in.ua](https://alerts.in.ua). Without it the bot starts, says the alert state is unknown, and announces no тривога or відбій.
- **Group chats:** the bot reacts to plain words like «тривога», so it must be able to read ordinary messages. Either disable privacy mode in @BotFather (`/setprivacy` → *Disable*) **before** adding the bot to the group, or make the bot a group admin. Commands like `/map` work either way.
- *(Optional)* An **Anthropic (Claude) API key** for the AI explanations. Get one at [console.anthropic.com](https://console.anthropic.com).
- *(Optional)* A free **[Stadia Maps](https://stadiamaps.com)** key for street tiles on city maps.
- A host with **about 2 GB of RAM** for Chromium. The Compose file caps the container at 2 GB.

| Option | Best for | Needs |
| --- | --- | --- |
| [CasaOS](#casaos) | Home servers running CasaOS | Published image, amd64 |
| [Prebuilt Docker image](#prebuilt-docker-image) | Any Docker host, fastest start | Published image, amd64 |
| [Docker Compose](#docker-compose) | VPS, ARM boards, custom builds | Docker + Compose, the repo |
| [Run locally with Node.js](#run-locally-with-nodejs) | Development | Node.js ≥ 22.12, Chromium |

> [!NOTE]
> The prebuilt image `ghcr.io/uasneppy/ukrainealertsbot` is built for **linux/amd64** and pushed to GitHub's container registry by the [Publish Docker image](.github/workflows/docker-publish.yml) workflow when a `v*` tag is pushed (or the workflow is run manually). If `docker pull` answers `denied` or `not found`, no image has been published yet or it is not public. Build from source with [Docker Compose](#docker-compose) instead.

### CasaOS

The bot is a **polling worker**: it has no web UI and opens no port, and you talk to it in Telegram. Import [`casaos/docker-compose.yml`](casaos/docker-compose.yml) via **App Store → Custom Install → Import**, fill in `BOT_TOKEN`, `KONTUR_API_KEY` and `ALERTS_IN_UA_TOKEN` (and optionally `ANTHROPIC_API_KEY` / `STADIA_API_KEY`), then click **Install**.

The full step-by-step guide, including volume and permission notes, is in [docs/INSTALL-CasaOS.md](docs/INSTALL-CasaOS.md) (in Ukrainian). Packaging notes are in [casaos/README.md](casaos/README.md).

### Prebuilt Docker image

```bash
docker run -d --name ukrainealertsbot --restart unless-stopped \
  --init --security-opt no-new-privileges --memory 2g \
  -e BOT_TOKEN=<your-bot-token> \
  -e KONTUR_API_KEY=<your-kontur-key> \
  -e ALERTS_IN_UA_TOKEN=<your-alerts-in-ua-token> \
  -e ANTHROPIC_API_KEY=<optional> \
  -e TZ=Europe/Kyiv \
  -v ukrainealerts-data:/app/data \
  ghcr.io/uasneppy/ukrainealertsbot:latest
```

- `--init` runs a tiny init process as PID 1 that cleans up the zombie processes Chromium leaves behind.
- **`/app/data` is not a cache.** It holds subscriptions, per-chat settings, alert and attack state and the night log. Without a volume there, every container re-creation silently drops all subscriptions.
- The image runs as the non-root `node` user (uid 1000). Named volumes just work. If you use a bind mount instead, `chown -R 1000:1000` it first.

### Docker Compose

This option builds from source and works on any architecture Debian ships Chromium for.

```bash
git clone https://github.com/uasneppy/ukrainealertsbot.git
cd ukrainealertsbot
cp .env.example .env        # then set BOT_TOKEN, KONTUR_API_KEY, ALERTS_IN_UA_TOKEN (and optionally ANTHROPIC_API_KEY, STADIA_API_KEY, TZ)
docker compose up -d --build
docker compose logs -f
```

[`docker-compose.yml`](docker-compose.yml) is tuned for long-running use on a VPS:

| Setting | Why |
| --- | --- |
| `restart: unless-stopped` | Survives crashes and host reboots (enable Docker on boot: `sudo systemctl enable --now docker`) |
| `init: true` | tini as PID 1 cleans up the zombie processes Chromium leaves behind |
| `stop_grace_period: 20s` | Time to stop polling, flush pending notifications and state, and close Chromium |
| `healthcheck` | Marks the container *unhealthy* if `/app/data/heartbeat` (written every 30 s) is older than 2 min, i.e. the process is alive but frozen |
| `deploy.resources` | 2 CPUs / 2 GB limit, 256 MB reserved, so a runaway render can't take down the host |
| `logging` | json-file capped at 10 MB × 3 |
| `security_opt: no-new-privileges` | Blocks privilege escalation inside the container |

Volumes:

- `subscriptions` → `/app/data`: **user data, never delete it.**
- `./icons` → `/app/icons` (read-only): drop custom marker icons on the host and the next render picks them up.

> [!WARNING]
> Compose only passes the variables listed in its `environment:` block into the container. A variable set in `.env` but not listed there does nothing. See the **Compose** column in [Configuration](#-configuration).

> [!TIP]
> Plain `docker compose` only *marks* a container unhealthy, it does not restart it. To act on the healthcheck, run a watcher such as `willfarrell/autoheal` or wire `docker inspect` health into your own monitoring.

### Run locally with Node.js

```bash
git clone https://github.com/uasneppy/ukrainealertsbot.git
cd ukrainealertsbot
npm install
cp .env.example .env        # set BOT_TOKEN, KONTUR_API_KEY, ALERTS_IN_UA_TOKEN
npm start                   # = node bot.js
```

The renderer needs a Chromium binary. [`neptun/browser.js`](neptun/browser.js) looks for one in this order:

1. `CHROME_EXECUTABLE_PATH` or `PUPPETEER_EXECUTABLE_PATH`.
2. A system binary on `PATH`: `chromium`, `chromium-browser`, `google-chrome` or `google-chrome-stable`.
3. `@sparticuz/chromium`.
4. Puppeteer's own browser.

On macOS or Windows, set `CHROME_EXECUTABLE_PATH` to your Chrome/Chromium executable. If you already have a system Chromium, `PUPPETEER_SKIP_DOWNLOAD=true npm install` skips Puppeteer's browser download.

State is written to `./data/`, which is git-ignored. The map boundaries ship in [`neptun/boundaries/`](neptun/boundaries/README.md); nothing is downloaded at start-up.

---

## 🔧 Configuration

All configuration is via environment variables, read from the process environment or a `.env` file. [`.env.example`](.env.example) is the template. Numeric values that are empty or not a number fall back to the default. In list values, `none` or `off` disables the feature.

**Compose** = passed through by [`docker-compose.yml`](docker-compose.yml). The CasaOS manifest lists the same variables, blank.

### Core

| Variable | Required | Default | Compose | Description |
| --- | :---: | --- | :---: | --- |
| `BOT_TOKEN` | **yes** | none | ✓ | Telegram bot token from @BotFather. The process exits with `BOT_TOKEN is required` without it. |
| `KONTUR_API_KEY` | needed | empty | ✓ | [Kontur API](https://kontur.systems/api) key: targets and launches. Public bots need a paid plan. Without it targets are reported as unavailable. |
| `ALERTS_IN_UA_TOKEN` | needed | empty | ✓ | [alerts.in.ua](https://alerts.in.ua) API token: the sirens. Without it the alert state is reported as unknown. |
| `ANTHROPIC_API_KEY` | no | empty | ✓ | Enables the AI answers («чому тривога», region "why" and the night digest) and the AI reading of nationwide events. Without it the bot answers with live data and plain facts, and event kinds come from keywords alone. |
| `ANTHROPIC_MODEL` | no | `claude-opus-5-5` | ✓ | Claude model for those answers. |
| `AI_CLASSIFY` | no | on when the key is set | ✓ | `off` stops asking Claude what kind of event a channel post reports; keywords decide alone. |
| `AI_CLASSIFY_MODEL` | no | `claude-haiku-5-5` | ✓ | Claude model that reads event posts. One short request per candidate post. |
| `AI_CLASSIFY_TIMEOUT_MS` | no | `4000` | ✓ | How long that request may take before the keyword verdict is sent instead. |
| `TZ` | no | system (Compose: `UTC`) | ✓ | Timezone for log timestamps. User-facing times are always Kyiv time. |
| `NODE_ENV` | no | `production` in the image | n/a | `test` loads `bot.js` without starting polling, the browser or any timers (used by tests and CI). |

### Map rendering

| Variable | Required | Default | Compose | Description |
| --- | :---: | --- | :---: | --- |
| `CHROME_EXECUTABLE_PATH` | no | auto-detect | ✓ | Path to Chromium/Chrome. Checked before `PUPPETEER_EXECUTABLE_PATH`. |
| `PUPPETEER_EXECUTABLE_PATH` | no | `/usr/bin/chromium` in the image | n/a | Alternative Chromium path (set by the Dockerfile). |
| `MAX_CONCURRENT_RENDERS` | no | `2` | ✓ | How many maps may render at once. The rest wait in a queue. |
| `STADIA_API_KEY` | no | unset | ✓ | Free [Stadia Maps](https://stadiamaps.com) key. Adds a dark street basemap under **city** maps only. |
| `CITY_TILES_URL` | no | unset | ✓ | Any `{z}/{x}/{y}` tile URL template for city maps. Takes priority over `STADIA_API_KEY`. Put `{r}` before the extension if the server has `@2x` tiles; without it the streets are drawn enlarged and look soft. |
| `CITY_TILES_ATTRIBUTION` | no | `© OpenStreetMap` / `© Stadia Maps · © OpenStreetMap` | ✓ | Attribution text drawn on the map when tiles are used. |
| `CITY_TILES_MAX_ZOOM` | no | `19` | ✓ | Max zoom for `CITY_TILES_URL`. |
| `THREAT_ICONS_DIR` | no | `./icons` | ✓ | Folder with custom marker icons (see [Threat icons](#threat-icons)). |

### Notifications

| Variable | Required | Default | Compose | Description |
| --- | :---: | --- | :---: | --- |
| `LIVE_ALERT_TYPES` | no | `missile,ballistic,kab` | ✓ | Threat types that get per-target "approaching / entered" messages. Without `ballistic` in the list, the attack message no longer follows Kontur's ballistic targets (channel posts still reach it). `none` = alert and all-clear only. |
| `LIVE_ALERT_KM` | no | `120` | ✓ | How close (km) an approaching target must be to be announced (a target expected sooner than its type's lead time is announced from further out). |
| `BALLISTIC_ALERT_KM` | no | `400` | ✓ | How close (km) a missile as fast as a ballistic one, with a position (Х-22), must be to be announced. |
| `BALLISTIC_NO_COURSE_KM` | no | `200` | ✓ | The same for one whose course is unknown. Never wider than `BALLISTIC_ALERT_KM`. |
| `BALLISTIC_WAVE_GAP_MS` | no | `600000` (10 min) | ✓ | A ballistic attack ends after this long with nothing new and nothing listed, and something new aimed at a chat after this long rings again. |
| `DRONE_ALERT_KM` | no | `25` | ✓ | For chats with «Дрони поруч» on: a drone this close (km) to a city is announced. |
| `DRONE_QUIET_MS` | no | `180000` (3 min) | ✓ | Drone messages for one region are at most this frequent; the rest is counted into the next one. |
| `WATCHER_INTERVAL_MS` | no | `8000` | ✓ | Fallback check interval for subscribed regions. A new answer from a source also wakes the watcher. |
| `CONFIRM_OFF_MS` | no | `30000` | ✓ | How long an all-clear (or red → yellow) must hold before it is announced. `0` announces it at once. |
| `CONFIRM_OFF_THREAT_MS` | no | `90000` | ✓ | The same hold while a target is in or close to the region (the longer of the two applies). |
| `DATA_LOST_MS` | no | `45000` | ✓ | How long the data must be unreadable before affected chats are told. `0` = never say it. |
| `KAB_OBLAST_QUIET_MS` | no | `600000` (10 min) | ✓ | After a KAB message for an oblast, how long further KABs are held back and counted. `0` = every KAB. |
| `TARGET_TTL_MS` | no | by type (60–180 s) | ✓ | A live-target message still unsent after this long is dropped. A number applies to every type; `0` = never drop. |
| `TRACK_LINKING` | no | off | ✓ | `on` treats a target that reappears under a new id as the same target (never ballistic missiles). |
| `LIVE_MESSAGES` | no | off | ✓ | `on` keeps one target warning per chat and region current by silent edits. |
| `RECORD_FILE` | no | off | ✓ | Path of a recording for `scripts/replay.js` (e.g. `/app/data/recording.jsonl`). |
| `RECORD_MAX_BYTES` | no | `20971520` (20 MB) | ✓ | Size at which the recording is moved to `<file>.1` and started again. |
| `QUIET_HOURS` | no | `23-7` | ✓ | Kyiv hours in which drone-launch counts arrive silently (for chats with «Тихо вночі» on). `off` disables. |
| `OUTBOX_MAX_AGE_MS` | no | `600000` (10 min) | ✓ | On start, unsent messages from the previous run younger than this are sent. |

<details>
<summary><b>Nationwide events and night digest</b></summary>

| Variable | Required | Default | Compose | Description |
| --- | :---: | --- | :---: | --- |
| `EVENT_CHANNELS` | no | `@kpszsu,@monitorwarr,@war_monitor` | ✓ | Public channels, by handle, that can trigger a nationwide event. A list with no usable handle falls back to the default. `none` reads no channel; Kontur's launches, alerts and MiG-31K are still announced. |
| `EVENT_POLL_MS` | no | `10000` | ✓ | How often the channels are read. |
| `EVENT_COOLDOWN_MS` | no | `1800000` (30 min) | ✓ | Each event kind is announced at most once in this window. |
| `EVENT_UAV_COOLDOWN_MS` | no | `600000` (10 min) | ✓ | Same, for drone launches (the count is the news). |

</details>

<details>
<summary><b>Storage paths</b> (defaults are relative to the app directory, <code>/app</code> in Docker)</summary>

| Variable | Required | Default | Compose | Description |
| --- | :---: | --- | :---: | --- |
| `SUBSCRIPTIONS_FILE` | no | `data/subscriptions.json` | ✓ | Per-chat region subscriptions. |
| `CHAT_SETTINGS_FILE` | no | `data/chatSettings.json` | ✓ | Per-chat notification categories. |
| `ALERT_STATE_FILE` | no | `data/alertState.json` | ✓ | Last announced alert state per region, used to reconcile after a restart (if the bot was down for less than 6 h, judged by the heartbeat). |
| `ATTACK_STATE_FILE` | no | `data/attackState.json` | ✓ | The running ballistic attack and what each chat was told, so a restart goes on editing the same message. |
| `EVENT_STATE_FILE` | no | `data/eventState.json` | ✓ | Which channel posts were read and which nationwide events were announced, so a restart neither repeats nor skips one. |
| `NIGHT_LOG_FILE` | no | `data/nightLog.json` | ✓ | The night log (about 26 h of targets and posts). |
| `HEARTBEAT_FILE` | no | `heartbeat` next to `SUBSCRIPTIONS_FILE` | ✓ | Liveness file, rewritten every 30 s; its last value tells the next start how long the bot was down. The Compose/CasaOS healthcheck reads `/app/data/heartbeat`. |
| `OUTBOX_FILE` | no | `outbox.json` next to `SUBSCRIPTIONS_FILE` | ✓ | Unsent notifications, kept across a restart. |

</details>

### Threat icons

Each target is a silhouette seen from above, filled in its class colour, with darker wings, and turned along its course: amber for propeller drones, red for jet drones, white for cruise missiles, magenta for ballistics, blue for aviation (KAB, MiG-31K), grey for unknown.

![The marker of every target type, with its file name under it](docs/threat-icons.png)

The set ships with the bot (`neptun/silhouettes/`). Upgrading from a version that kept its icons in `icons/`? Delete any copies left there on the server, or they will stand in for the new ones. To use your own picture for a type, put it into `icons/` under the name shown above, for example `icons/uav.svg`; `svg`, `png`, `jpg`, `jpeg`, `webp` and `gif` up to 1 MB work. Only the picture's shape is used, so it needs a transparent background and its nose pointing up. The margin around the drawing doesn't matter. The folder is re-read on every render, so no restart is needed. The names on the map are set in Exo 2 and IBM Plex Mono (SIL Open Font License), inlined from `@fontsource`.

A «Герань-5» has the marker of a jet drone and its own name in the texts. A type nobody has seen is shown as the usual type of the list it came in. More details are in [icons/README.md](icons/README.md) (in Ukrainian).

---

## 💬 Usage

Add the bot to a group (see the [privacy-mode note](#prerequisites)) or message it directly. Matching ignores case.

### Trigger words

The Ukrainian words below are exactly what the bot listens for.

| You type | Meaning | The bot replies with |
| --- | --- | --- |
| `тривога` | "air-raid alert", **as the whole message** | 🗺 Map of all of Ukraine with alert levels, threat markers and legend, plus 🔄 |
| `київ`, `києві`, `київщина`, `харківська область` | a region name **as the whole message** | Zoomed region map with buttons |
| `карта києва`, `мапа львова`, `покажи одесу` | "map of Kyiv", "show Odesa" | Region map |
| `україна` | "Ukraine" | National map |
| `що летить`, `ракети?`, `балістика?`, `де калібри`, `коли прилетить` | "what is flying?", "when does it arrive?" | 🛰 Missiles in the air and the time to the cities on their course |
| `підліт київ`, `скільки летіти до львова`, `що летить на харків` | "time to Kyiv" | 🛰 What is coming to that place and when |
| `чому тривога`, `чому знову тривога?` | "why is there an alert (again)?" | AI summary of the latest @kpszsu posts |
| `чому тривога в києві`, `чому київ` | "why is there an alert in Kyiv?" | AI answer for that region (live data + Air Force posts) |
| `що за ніч у києві`, `ніч харків`, `київ вночі` | "what happened overnight in Kyiv?" | 🌙 Night digest: tracks over or near the region, launches and events, AI summary |

The bot stays silent when a trigger is only part of a sentence: «в харкові тривога» or «знову ця тривога» gets no answer. The "why" words `чому`, `чого` and `почему` are all recognised. To keep groups calm, passive triggers have a **20 s cooldown per chat and per kind of reply**. A generic «тривога» doesn't block a follow-up «чому тривога в києві». A reply that fails gives the slot back, so you can retry right away.

### Commands

Commands also work with the bot's username appended (`/map@YourBot`).

| Command | What it does |
| --- | --- |
| `/start`, `/help` | Short guide and the "not an official warning system" disclaimer |
| `/map` | Fresh national map (no buttons) |
| `/map <регіон>` | Region map, e.g. `/map харківщина` |
| `/eta` | Missiles in the air with arrival times |
| `/eta <регіон>` | The same for one place, e.g. `/eta київ` |
| `/night <регіон>` | Night digest for a region, e.g. `/night київ` |
| `/subscribe <регіон>` | Subscribe this chat to alert / all-clear / level changes and nearby targets in a region, plus nationwide events. Up to **10** regions per chat. `/subscribe україна` = nationwide events only. |
| `/unsubscribe <регіон>` | Remove one subscription |
| `/unsubscribe all` (or `всі`) | Remove **all** subscriptions. A bare `/unsubscribe` does the same. |
| `/subscriptions` | List this chat's subscriptions |
| `/settings` | Toggle notification categories. **Admins only** in groups. |
| `/status` | Bot health: each Kontur list, alerts.in.ua and each channel (last good answer, and why not), AI, render queue, event feed, night log, subscriptions |

<details>
<summary><b>Ready-to-paste command list for @BotFather</b> (<code>/setcommands</code>)</summary>

The bot doesn't register its own command menu, so paste this into @BotFather:

```text
map - Мапа загроз (або /map <регіон>)
eta - Що летить і за скільки буде (або /eta <місто>)
night - Підсумок ночі для регіону
subscribe - Підписатися на тривоги регіону
unsubscribe - Скасувати підписку
subscriptions - Активні підписки
settings - Які сповіщення надсилати
status - Стан бота
help - Що вміє бот
```

</details>

### Buttons

| Button | Appears on | Action |
| --- | --- | --- |
| 🔄 **Оновити** ("Refresh") | The «тривога» national map and all region maps | Re-renders and replaces the photo in place (5 s cooldown) |
| 🔔 **Підписатися** / 🔕 **Відписатися** ("Subscribe" / "Unsubscribe") | Region maps | Toggles the subscription for that region |
| 🌙 **Що було за ніч** ("What happened overnight") | Region maps | Sends the night digest (5 s cooldown) |
| ✅ / 🔕 category | `/settings` | Turns a notification category on or off |

### Notification categories (`/settings`)

All categories are on by default except `drones`. Regional notifications go to chats subscribed to that region. Nationwide events go to every chat that has at least one subscription.

| Category | Label in the bot | Covers |
| --- | --- | --- |
| `alert` | 🔴 Тривога / відбій | Alert start and all-clear, level changes |
| `yellow` | 🟡 Жовтий рівень | Yellow-level (drone) alerts. Turn off to hear only red. Anything that reaches red is still sent under `alert`. |
| `targets` | 🚀 Цілі поблизу | Live targets of `LIVE_ALERT_TYPES` other than ballistics (missiles, KABs) approaching or entering the region |
| `ballistic` | 💥 Балістика | Ballistic attacks on the region; nationwide ballistic and Zircon/Oniks threats, launches and stand-downs |
| `mig31k` | 🛩 МіГ-31К / «Кинджал» | MiG-31K take-off, Kinzhal launches, their stand-down |
| `strategic` | ✈️ Стратегічна авіація | Signs of preparation, bomber take-off, cruise missile and Kh-22/Kh-32 launches, missiles entering Ukraine |
| `kalibr` | 🚢 «Калібри» | Kalibr carriers at sea, launches |
| `uav` | 🛵 Пуски БпЛА | Attack-drone launches and counts |
| `drones` | 🛸 Дрони поруч | **Off by default.** Attack drones close to a subscribed city or on approach to a subscribed oblast, several in one message |

### Example notifications

These are illustrative: the wording comes from the bot's formatters, while the places, reasons and times come from the sources. In Telegram the titles are bold.

```text
🔴 Повітряна тривога — Київ з 02:14
Ракетна загроза (червоний рівень)

⚠️ У регіоні:
  • Ракета ×2

🗺 Мапа: /map Київ
```

```text
⚠️ 🚀 Ракета — Київ
наближається: ~38 км (±10) · Бровари
🔴 Офіційна тривога: Київ, з 02:14

🗺 Мапа: /map Київ
```

```text
💥 Балістика: ціль — Київ

  • Київ: балістика ×4

За даними моніторингу з 02:11: 4 ракети, з них зараз у даних 3.
🔴 Офіційна тривога: Київ, з 02:11
Оновлено: 02:14
```

```text
🟢 Відбій тривоги — Київ
```

The first is "Air-raid alert, Kyiv, since 02:14; missile threat (red level); in the region: missile ×2". The second is "Missile, Kyiv: approaching, ~38 km (±10), near Brovary". The third is the one message of a ballistic attack on Kyiv, edited as it goes. The last is "All-clear, Kyiv".

---

## 📁 Project structure

```text
ukrainealertsbot/
├── bot.js                  # Entry point: Telegram handlers, caches, cooldowns, watchers, shutdown
├── channelMessages.js      # Reads one t.me/s/<channel> preview
├── aiAnalysis.js           # Claude prompts: «чому тривога», region "why", night digest
├── telegramSender.js       # Per-chat lanes, priorities, retries, outbox snapshot
├── fetchWithTimeout.js     # Deadline wrapper used by every outbound HTTP call
├── sources/
│   ├── konturApi.js        # One request to one Kontur list
│   ├── konturPoller.js     # Asks the six lists on their own clocks, within the limits
│   ├── konturThreats.js    # Kontur entries → the bot's threats and facts
│   ├── alertsUaApi.js      # One request to alerts.in.ua
│   ├── alertsUaPoller.js   # Keeps asking which sirens are on
│   ├── alertsUaAlerts.js   # Its list → oblast, raion and city alerts
│   ├── liveSnapshot.js     # "What is happening now", from both
│   ├── channelFeed.js      # The monitoring channels, read by handle
│   ├── pollLoop.js         # The clock of one polled source
│   └── sourceError.js      # A refusal, with when to ask again
├── neptun/                 # (the name is historical)
│   ├── boundaries/         # Country, oblast and raion GeoJSON, shipped
│   ├── fetchGeo.js         # Reads the boundaries
│   ├── feedClock.js        # Kontur's clock vs ours, so ages don't depend on the server's clock
│   ├── regionResolver.js   # Free-text Ukrainian region/city → region descriptor
│   ├── messageRouter.js    # Message text → which reply it asks for
│   ├── regionContext.js    # Per-region threat/alert analysis, reports, captions
│   ├── sourceNotes.js      # Credit, what is missing, the siren line
│   ├── activeFacts.js      # Active launches, ballistic alerts, MiG-31K take-offs as lines
│   ├── mapRenderer.js      # Puppeteer + Leaflet render, legend, label placement, render queue
│   ├── mapScene.js         # Pure map decisions: data time, course line, edge arrows, legend counts
│   ├── salvo.js            # A salvo on one city as one target, for what is shown
│   ├── frameCache.js       # Reuses a rendered frame only while the data is unchanged
│   ├── browser.js          # Shared Chromium instance and executable discovery
│   ├── threatMeta.js       # Threat types, alert levels, advisory vs. tracked object, area-only
│   ├── threatFreshness.js  # How long a threat with no new report stays on (by type)
│   ├── whyContext.js       # «чому тривога» inputs: live situation, fresh dated posts, fallback
│   ├── threatIcons.js      # Loads the marker pictures: the built-in set, then icons/ over it
│   ├── silhouettes/        # The built-in markers, one SVG per target type
│   ├── alertWatcher.js     # Alert/level/all-clear transitions, live targets, drones, data gaps
│   ├── kinematics.js       # Typical speeds, time to a region, where an old report is by now
│   ├── weapons.js          # Which missile is named, and how fast it flies
│   ├── etaBoard.js         # «що летить» / «підліт київ»
│   ├── trackLinking.js     # The same target under a new id (TRACK_LINKING)
│   ├── ballisticAttack.js  # The one ballistic attack going on
│   ├── attackMessages.js   # One message per chat: new with sound, or a silent edit
│   ├── attackRuntime.js    # The two together, as the bot and the replay run them
│   ├── attackState.js      # The attack and what was told (survives restarts)
│   ├── messageEditor.js    # Edits: what a refusal means, how much of the budget they take
│   ├── notifyPolicy.js     # Which category a message belongs to, how long it stays news, what goes first
│   ├── targetPresence.js   # Whether a queued warning's targets are really gone
│   ├── regionNotifier.js   # Watcher events → messages per chat (mode, dedupe, catch-up)
│   ├── liveMessages.js     # One warning per region kept current by edits (LIVE_MESSAGES)
│   ├── recorder.js         # Writes what the watcher saw to a file (RECORD_FILE)
│   ├── replay.js           # Runs a recording through the warning logic
│   ├── alertState.js       # Last announced state per region (survives restarts)
│   ├── eventWatcher.js     # Nationwide events from the channels and Kontur's facts
│   ├── eventDetector.js    # Pure: channel text → event kinds
│   ├── eventClassifier.js  # Claude as second reader of what the detector found
│   ├── eventFanout.js      # Which chat hears an event, and whose city is named first
│   ├── eventState.js       # What was read and announced (survives restarts)
│   ├── nightLog.js         # Persistent memory of the night's targets, launches and posts
│   ├── nightDigest.js      # Night facts, caption line, AI prompt body, no-AI fallback
│   ├── regionMentions.js   # Which regions a channel post mentions
│   ├── subscriptions.js    # Persisted per-chat subscriptions
│   ├── chatSettings.js     # Per-chat notification categories and mode
│   ├── chatNotifier.js     # Category filter + per-chat dedupe before sending
│   ├── targetDedupe.js     # One message per target and stage per chat
│   ├── quietHours.js       # Kyiv night hours for silent launch counts
│   ├── adminGate.js        # Who may change settings (admins only in groups)
│   ├── groupReplies.js     # Answers under the question and in its topic; the welcome message
│   ├── keyboards.js        # Inline buttons and their 64-byte callback payloads
│   ├── statusReport.js     # /status
│   └── telegramFormat.js   # Telegram HTML helpers, AI-output sanitiser
├── icons/                  # Your own marker pictures, instead of the built-in ones
├── scripts/
│   ├── render-preview.js   # Render a map to PNG without Telegram
│   ├── replay.js           # Print what a recorded night would have sent to a region
│   └── build-boundaries.sh # Rebuilds neptun/boundaries/ from the OCHA set
├── __tests__/              # Vitest suite
├── casaos/                 # CasaOS install manifest + packaging notes
├── docs/INSTALL-CasaOS.md  # CasaOS install guide (Ukrainian)
├── .github/workflows/      # ci.yml (tests) · docker-publish.yml (image to ghcr.io)
├── Dockerfile
├── docker-compose.yml
├── .env.example
└── CLAUDE.md               # Architecture notes and coding conventions
```

---

## 🧪 Development

```bash
npm install
npm test                       # whole Vitest suite (vitest run)
npm test -- alertWatcher       # a single file (substring match)
```

Tests need no Telegram token, no API keys, no network and no browser. Dependencies like `fetchFn`, `getSnapshot`, `getGeo` and `notify`, plus the storage paths, are injected or overridable for exactly that reason. Keep new code injectable the same way. When no system Chromium is present, set `PUPPETEER_SKIP_DOWNLOAD=true` before `npm install` to skip the browser download, as CI does.

**Preview the map without Telegram.** This is the fastest feedback loop for renderer changes. It needs Chromium, and the `live` mode needs network access, `KONTUR_API_KEY` and `ALERTS_IN_UA_TOKEN`:

```bash
node scripts/render-preview.js mock /tmp/map.png              # synthetic scenario, every threat type
node scripts/render-preview.js mock /tmp/kyiv.png "київ"      # synthetic data, Kyiv city view
node scripts/render-preview.js live /tmp/kharkiv.png "харківська область"   # live data
PREVIEW_DATA_AGE_S=200 node scripts/render-preview.js mock /tmp/late.png      # delay badge
PREVIEW_MISSING=ballistic-missiles PREVIEW_ALERTS=unknown node scripts/render-preview.js mock /tmp/missing.png
```

> [!WARNING]
> KONTUR counts requests per key: 15 a minute for each list (30 for ballistic missiles), and going over blocks that list for two minutes, or for two hours after repeated breaches. A running bot already uses most of that. With the same key, keep `live` to one run a minute or so, and never start a second bot: the block takes the data away from the first one too.

**CI** ([`ci.yml`](.github/workflows/ci.yml)) runs on every pull request and push to `main`, on Node 22:

```bash
npm ci --no-audit --no-fund
npm test
NODE_ENV=test node -e "import('./bot.js').then(() => console.log('ok'))"   # bot.js imports cleanly
```

**Replay a recorded night.** Set `RECORD_FILE=/app/data/recording.jsonl` for the bot, let it run through an attack, then see what a chat subscribed to a region would have been sent, and when. Nothing is sent and no token or key is read:

```bash
node scripts/replay.js data/recording.jsonl "київ"
node scripts/replay.js data/recording.jsonl "київ" "київська область" --mode max --drones --track-linking
```

There is no linter or formatter configured; follow the style of the surrounding code.

**Releasing a Docker image.** Push a semver tag from a green `main`:

```bash
git tag v1.0.0 && git push origin v1.0.0
```

[`docker-publish.yml`](.github/workflows/docker-publish.yml) runs the tests, builds `linux/amd64`, and pushes `ghcr.io/uasneppy/ukrainealertsbot` tagged `1.0.0`, `1.0` and `latest`. It can also be started manually with a custom tag; from `main` that moves `latest` too. It needs no secrets: it signs in with the workflow's own token. After the first push, check that the [package](https://github.com/users/uasneppy/packages/container/package/ukrainealertsbot) is public (*Package settings → Change visibility*), or servers cannot pull it without a login. To add `arm64`, see the comment at the top of the workflow.

---

## 🩺 Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| The bot ignores «тривога» in a group but answers commands | Privacy mode is on. In @BotFather: `/setprivacy` → *Disable*, then remove and re-add the bot, or make it a group admin. |
| Container restarts in a loop | `BOT_TOKEN` is missing. Logs show `BOT_TOKEN is required`. With Compose, `docker compose up` refuses to start without it. |
| `[telegram] Polling error` with `401` in the logs | `BOT_TOKEN` is set but wrong or revoked. Get a fresh one from @BotFather. |
| `409 Conflict` polling errors in the logs | Another instance is polling with the same token. Run only one. |
| Text replies arrive but maps don't | Chromium is short on memory. Give the container ≥ 1.5 GB. Below that, also lower `--max-old-space-size` in [`neptun/browser.js`](neptun/browser.js). |
| «AI-аналіз тимчасово недоступний» ("AI analysis temporarily unavailable") | `ANTHROPIC_API_KEY` is missing or invalid. The bot falls back to live data on purpose. `/status` shows the exact error. |
| Subscribed, but no notifications | Check `/settings` (category muted?) and `/status` (a source missing, or a key rejected?). The watcher stays silent when it has no fresh, trustworthy data. |
| Subscriptions vanished after a redeploy | `/app/data` was not on a persistent volume. |
| Every answer says the data is unavailable | `KONTUR_API_KEY` or `ALERTS_IN_UA_TOKEN` is unset or rejected. `/status` says which. |
| Container shows *unhealthy* | The heartbeat file is over 2 min old, so the event loop is stuck. Restart it. Compose doesn't do that automatically. |
| A changed setting in `.env` has no effect in Compose | The variable isn't listed in `docker-compose.yml` → `environment:`. |

<details>
<summary><b>Docker build problems</b></summary>

- **`npm error Exit handler never called!` during `RUN npm ci`.** This is a host-side npm crash (low memory, low disk or a corrupt build cache), not a lockfile bug. Run `docker builder prune -f`, rebuild with `--no-cache`, and free disk space. On a small VPS, add swap:

  ```bash
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
  ```

- **`ERR_MODULE_NOT_FOUND` at startup.** The image was built without its `node_modules`, usually because of a poisoned build cache. Rebuild clean (`docker builder prune -f && docker compose build --no-cache`) and check: `docker run --rm --entrypoint sh <image> -c "ls node_modules/node-telegram-bot-api"`.

</details>

---

## ❓ FAQ

**Is this an official alert system?**
No. It is an unofficial aggregate of open sources and can be late or wrong. The bot says this itself. Rely on the official siren.

**Does it need an open port or a domain?**
No. It uses Telegram long polling and opens no inbound port.

**Does it run on a Raspberry Pi / ARM?**
The prebuilt image is amd64 only. Build from source with [Docker Compose](#docker-compose) on ARM, or add `linux/arm64` to the publish workflow.

**What does the bot store?**
It stores chat IDs with their subscribed regions (the original phrase, e.g. «харківщина»), per-chat category overrides, the last announced alert state per region, the running ballistic attack and what each chat was told of it, and the night log of targets and public channel posts. It does not store users' messages. For the region "why" question, the user's question text is sent to the Claude API (Anthropic) as part of the prompt.

**Why are times in Kyiv time even with `TZ=UTC`?**
`TZ` only affects log timestamps. Everything users see is formatted in `Europe/Kyiv`.

---

## 🤝 Contributing

Issues and pull requests are welcome.

- Read [CLAUDE.md](CLAUDE.md) first. It explains the rules this codebase is built around: never serve stale data as live, alerts at once but all-clears confirmed, an oblast centroid is not a location, a warning is not a missile, every outbound call has a deadline, every unprompted message goes through the paced sender.
- Keep new code injectable and add tests in [`__tests__/`](__tests__). Check that a new test fails when the behaviour breaks.
- For renderer changes, re-render the national, city and oblast views with `scripts/render-preview.js` before opening a PR.
- User-facing text is Ukrainian and Telegram HTML. Use the helpers in `neptun/telegramFormat.js` and escape anything dynamic.
- CI must be green: `npm test` plus the clean-import check.
