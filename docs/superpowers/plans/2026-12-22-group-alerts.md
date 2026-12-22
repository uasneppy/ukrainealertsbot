# Group alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The bot hears every launch its trusted channels report, follows an attack to its end, says when a missile reaches the chat's city, and behaves well in groups.

**Architecture:** The existing path stays: channel post → `detectEvents` → `eventClassifier` → `eventWatcher` → `chatNotifier` → `telegramSender`. It gains channel identity in front, more event kinds, a regional scope for track posts and a persisted state. Fan-out wiring moves to one module shared by `bot.js` and `replay.js`. ETAs come from `kinematics.js` with speeds from a new weapon table.

**Tech Stack:** Node ≥ 22.12 ESM, vitest, node-telegram-bot-api 1.2, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-group-alerts-design.md`

## Global Constraints

- Text for people goes through `telegramFormat.js`; anything dynamic through `esc()`; region names nominative.
- Every outbound request uses `fetchWithTimeout`. No new start-up step may gate the watchers.
- Everything works with no `ANTHROPIC_API_KEY`.
- `EVENT_CHANNELS` accepts handles and display names. Default: `@kpszsu,@rozvidkaneba,@ukrainian_intelligence,@war_monitor`.
- New env vars are listed in `.env.example`, `docker-compose.yml` and README.
- Every new test is seen failing first. Real channel phrasings are used verbatim.

## Review Focus

1. Raid flood: twenty «Київ — спуск балістики! N-та» posts in ten minutes → one nationwide push, not twenty. (Task 3)
2. A summary or greeting that names weapons («БИТВА ЗА СВІТЛО», «У ніч на 22 грудня … 154 БпЛА») → silence. (Task 2)
3. One channel stands down while another still warns → no «відбій» yet. (Task 3)
4. Restart in the middle of a raid → missed posts announced once, told ones not repeated. (Task 3)
5. A question in a group whose original message was deleted → the answer is still sent. (Task 8)

---

### Task 1: Channel identity
**Files:** create `neptun/channelIdentity.js`, `__tests__/channelIdentity.test.js`; modify `neptun/neptunApi.js`, `neptun/eventWatcher.js`, `bot.js`, `neptun/statusReport.js`.

**Produces:** `createChannelDirectory({ fetchSources, refreshMs, now, log }) → { canonical(name): string, refresh(): Promise<void>, canonicalize(posts): posts }`; `fetchChannelSources(): Promise<Array<{handle,title}>>`; `eventWatcher.stats().channels: Array<{ channel, lastPostAt }>`.

- [ ] Tests: «Повітряні Сили ЗСУ» → `@kpszsu` with no `/sources` answer; a title learnt from `/sources`; an unknown title unchanged; a failed refresh keeps what is known; the watcher announces a post filed under the title; `EVENT_CHANNELS` with titles works; `/status` names a trusted channel not heard from.
- [ ] Implement; run; commit.

### Task 2: Detector and classifier
**Files:** modify `neptun/eventDetector.js`, `neptun/eventClassifier.js` and their tests.

**Produces:** new kinds `strike_prepare`, `cruise_threat`, `cruise_inbound`, `kh22_launch`, `zircon_threat`, `zircon_launch`, `missile_local`, `ballistic_over`, `mig31k_over`; events may carry `track: true` and `note: string` (expected time); `leadingEvents(events)` drops a weaker stage named in the same post; `CLOSES: { ballistic_over: string[], mig31k_over: string[] }`.

- [ ] Tests: the corpus phrasings from the spec, each with its expected kinds; every existing test still passes.
- [ ] Classifier: a warning maps to the weapon's own threat kind; stand-downs and `missile_local` bypass the model; `track`/`note` survive.
- [ ] Implement; run; commit.

### Task 3: Watcher — stages, regions, stand-down, restart
**Files:** modify `neptun/eventWatcher.js`, `neptun/regionMentions.js`, `neptun/chatNotifier.js`; create `neptun/eventState.js`, `neptun/eventFanout.js` and tests; modify `neptun/replay.js`, `bot.js`.

**Produces:** events carry `scope: 'all' | 'regions'`, `regions: string[]`; `createEventWatcher({ initialState, onState })`; `targetRegions(text): Set<string>`; `chatNotifier.reset(kinds)`; `createEventFanout({ chatNotifier, regions, chats, getMode, … }) → (event) => void`.

- [ ] Tests: Review Focus 1, 3, 4; track post nationwide once then regional; ready ≠ launch; stand-down re-arms the threat; a regional event reaches only its chats.
- [ ] Implement; run; replay the recorded raids; commit.

### Task 4: Weapon speeds and time to the city
**Files:** create `neptun/weapons.js`; modify `neptun/kinematics.js`, `neptun/regionContext.js`, `neptun/alertWatcher.js`, `neptun/liveMessages.js`.

**Produces:** `identifyWeapon(threat): { key, name, speedKmh } | null`; `etaToPoint(position, centre, radiusKm, speedKmh)`; watcher events carry `etaMin` (shown, to the city) and `edgeMin` (thresholds).

- [ ] Tests: Циркон at 300 km gives about 3 min, not 24; the time shown at the edge is the time to the centre; a time in stage `in`; thresholds unchanged.
- [ ] Implement; run; commit.

### Task 5: «Що летить»
**Files:** create `neptun/etaBoard.js`; modify `neptun/messageRouter.js`, `bot.js`.

**Produces:** `buildEtaBoard({ threats, region, cities, now })`, `formatEtaBoard(board, …)`; router kind `eta`; command `/eta`.

- [ ] Tests: several cities in order; no course → «курс невідомий»; `areaOnly` → oblast only, no time; whole-message match only.
- [ ] Implement; run; commit.

### Task 6: More cities and the whole country
**Files:** modify `neptun/regionResolver.js`, `neptun/subscriptions.js`, `bot.js`.
- [ ] Tests: each new city resolves in its cases and its raion key exists in the boundaries list; «україна» subscribes, survives a reload, gets nationwide events, never reaches the region watcher.
- [ ] Implement; run; commit.

### Task 7: The chat's own city first
**Files:** modify `neptun/eventFanout.js`, `neptun/eventDetector.js` (format).
- [ ] Tests: a launch naming Київ shows it first to a Kyiv chat, not to a Lviv chat; the origin («з Херсонщини») is not a target.
- [ ] Implement; run; commit.

### Task 8: Group manners
**Files:** create `neptun/groupReplies.js`; modify `bot.js`, `telegramSender.js`.

**Produces:** `replyOptions(msg)`; `formatWelcome({ canReadAll })`; sender option `groupBudget`.
- [ ] Tests: topic and reply target set; `allow_sending_without_reply`; a welcome only when the bot was just added; an urgent warning passes a full group budget's ordinary share.
- [ ] Implement; run; commit.

### Task 9: Docs, corpus replay, fresh review, pull request
