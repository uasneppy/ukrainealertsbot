# Kontur and ballistic attacks: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Take targets from Kontur, sirens from alerts.in.ua and posts from three Telegram channels, and tell each chat about a ballistic attack in one message that is kept up to date.

**Architecture:** Pollers in `sources/` keep the last good answer of each source in memory; `sources/liveSnapshot.js` turns that into the snapshot every reader already uses. Ballistics leave the per-target path: `neptun/ballisticAttack.js` holds the one attack going on, `neptun/attackMessages.js` decides per chat between a new message and a silent edit.

**Tech Stack:** Node.js ESM (>= 22.12), no build step, vitest, Leaflet in Puppeteer. No new runtime dependency; `ws` is removed.

**Spec:** `docs/superpowers/specs/2026-12-27-kontur-and-ballistic-attacks-design.md`. Read it before any task. `CLAUDE.md` is binding.

## Global Constraints

- Every outbound call goes through `fetchWithTimeout`. Dependencies (`fetchFn`, `now`, timers) are injected; tests never touch the network.
- Kontur: `https://kontur.systems/api/public/v1/<endpoint>`, header `X-Api-Key`. `ballistic-missiles` every 3 s, the five others every 5 s, never two requests at once to one endpoint. 429 → `Retry-After`, else 120 s.
- alerts.in.ua: `https://api.alerts.in.ua/v1/alerts/active.json`, `Authorization: Bearer <token>`, every 8 s, `If-Modified-Since`.
- Keys only from `KONTUR_API_KEY` and `ALERTS_IN_UA_TOKEN`. Never log, print or commit a key.
- A source with no good answer for 60 s is missing. Missing is never read as "nothing there".
- No message to a user is based on Kontur alone without the official siren's state in it, and none presents Kontur as official.
- User-facing text is Ukrainian Telegram HTML built with `neptun/telegramFormat.js`; everything dynamic goes through `esc()`; region names stay nominative.
- Comments explain why, not what, in the voice of the surrounding file.
- Before trusting a new test, break the behaviour and see it fail.
- Commit by path: `git add -- <paths> && git commit -m "<message>" -- <paths>`, with the attribution lines the dispatcher gives. No model names anywhere in the repository.

## Review Focus

1. An existing `.env` with `EVENT_CHANNELS=all` or channel titles: the bot falls back to the three defaults and says so in the log; it does not go silent. (Task 4)
2. A missing or rejected key: the bot starts, and every answer says the data is unavailable, never «Тривоги немає» or «Активних загроз не виявлено». (Tasks 6, 7)
3. A restart in the middle of an attack: no second sound for what was already told; the same message goes on being edited. (Task 10)
4. The person deleted the bot's attack message, or left the chat: edits stop, the next step still arrives as a new message. (Task 10)
5. A Kontur entry with a type nobody has seen, or null coordinates: the rest of the answer is still used, and an unknown type is shown as its endpoint's usual one. (Task 5)

---

### Task 1: Boundaries that ship with the bot

**Files:**
- Create: `neptun/boundaries/oblasts.geojson`, `raions.geojson`, `ukraine.geojson`, `README.md` (source, licence, exact commands), `scripts/build-boundaries.sh`
- Modify: `neptun/fetchGeo.js`, `neptun/regionResolver.js` (Звягель), `neptun/statusReport.js`, `bot.js`, `Dockerfile`, `docker-compose.yml`, `casaos/docker-compose.yml`, `.dockerignore`, `.gitignore`
- Test: `__tests__/fetchGeo.test.js` (rewrite)

**Interfaces:**
- Produces: `getGeoData(): Promise<{ ukraine, oblasts, raions }>` as today, read once from `neptun/boundaries/`. `forceRefreshGeo`, `geoCacheAgeMs`, `NEPTUN_GEO_DIR` and the `geoAgeMs` status line are gone.
- Feature properties: oblasts `{ key, region }`, raions `{ key, rayon, oblast }`, ukraine `{ name }`. `key` is lower case without «район»/«область»; `region` has the same values as NEPTUN's file did.

Input: `ukr_admin1.geojson`, `ukr_admin2.geojson` (properties `adm1_name1`, `adm2_name1`) from the OCHA set. Tried and good: `npx mapshaper@0.6 -i ukr_admin2.geojson -simplify weighted 3% keep-shapes -clean`, oblasts by `-dissolve adm1_name1` of the result, the country by dissolving again, `precision=0.0001`. Київ → `м. київ`, Севастополь → `севастополь`; both are left out of the raion file.

- [ ] **Step 1: Write the failing tests**

```js
it('ships 27 oblasts and 137 raions under the keys the bot uses', async () => {
  const geo = await getGeoData();
  expect(geo.oblasts.features).toHaveLength(27);
  expect(geo.raions.features).toHaveLength(137);
  const oblastKeys = geo.oblasts.features.map((f) => f.properties.key);
  for (const region of ALL_OBLAST_KEYS) expect(oblastKeys).toContain(region);   // every OBLAST_DEFS geoKey, 'м. київ', 'севастополь'
});
it('knows the raion of every city by its current name', async () => {
  // every CITY_DEFS raionKey is a key in raions.geojson
});
it('puts each city inside its own oblast and raion', async () => {
  // pointInFeature(city.lat, city.lon, feature) for every CITY_DEFS entry
});
it('needs no network', async () => { /* getGeoData() with global fetch replaced by one that throws */ });
```

- [ ] **Step 2:** `npx vitest run __tests__/fetchGeo.test.js` → FAIL (no such files, Звягель's old raion key).
- [ ] **Step 3:** Write `scripts/build-boundaries.sh <dir with the unpacked OCHA files>`, run it, commit the three files. Together they stay under 1.1 MB.
- [ ] **Step 4:** Reduce `fetchGeo.js` to reading them; `raionKey: 'звягельський'`; drop the `geo-cache` volume, the `neptun/geo` directory lines and the status line.
- [ ] **Step 5:** `npx vitest run` → PASS. Render `node scripts/render-preview.js mock <scratch>/mock.png` and the same with `"київ"` and `"харківська область"`; look at all three for gaps between neighbouring borders.
- [ ] **Step 6:** Commit `Ship the boundaries with the bot`.

### Task 2: Kontur client and poller

**Files:**
- Create: `sources/sourceError.js`, `sources/pollLoop.js`, `sources/konturApi.js`, `sources/konturPoller.js`
- Test: `__tests__/pollLoop.test.js`, `__tests__/konturApi.test.js`, `__tests__/konturPoller.test.js`

**Interfaces — produces:**

```js
class SourceError extends Error { status: number|null; retryAfterMs: number|null }          // sourceError.js
retryAfterMsOf(response): number|null        // Retry-After in seconds or as an HTTP date

createPollLoop({ name, intervalMs /* number | () => number */, poll /* async () => void */, delayAfterError /* (err) => ms|null */,
                 now, setTimer, clearTimer, log })
  → { start(), stop(), poll(): Promise<void>, ready(): Promise<void>, state(): { lastTryAt, lastOkAt, lastError, nextAt } }
// intervalMs runs from the start of one request to the start of the next. poll() during a running request joins it.
// ready() resolves after the first attempt, whatever its result.

KONTUR_ENDPOINTS = ['drones', 'drone-launches', 'cruise-missiles', 'guided-bombs', 'ballistic-missiles', 'ballistic-alerts']
fetchKontur(endpoint, { apiKey, fetchFn }): Promise<{ threats: object[], generatedAt: number|null }>   // throws SourceError; also when `threats` is not an array

createKonturPoller({ apiKey, fetchEndpoint = fetchKontur, onAnswer /* (endpoint, threats, at) */, onChange /* (endpoint) */,
                     missingAfterMs = 60_000, now, setTimer, clearTimer, log })
  → { start(), stop(), ready(), missing(): string[], okAt(): number|null, generatedAt(): { at, receivedAt }|null, stats() }
// okAt: the oldest last good answer among the endpoints that are not missing.
// stats(): { [endpoint]: { lastOkAt, lastError, missing, slowed } }
```

- [ ] **Step 1: Write the failing tests** (fake clock and timers; names are the behaviour)
  - `asks ballistics every 3 s and the rest every 5 s`: over 60 s of fake time 20 calls to `ballistic-missiles`, 12 to each other endpoint.
  - `never has two requests to one endpoint in flight`: a fetch that takes 12 s → one call at a time.
  - `waits out a 429`: `retryAfterMs: 40_000` → next call after 40 s; without it after 120 s; the other endpoints keep their pace.
  - `slows an endpoint down after a second 429 within an hour`: interval doubles, doubles again after a third, at most ×8; back to normal an hour after the last.
  - `tries a rejected key every five minutes`: 401 and 403 → 300 s.
  - `is missing after 60 s without a good answer and back with the next one`; `an endpoint that never answered is missing`; without `apiKey` nothing is requested and all six are missing with `lastError: 'немає KONTUR_API_KEY'`.
  - `an answer without a threats array is an error, not an empty sky`.
  - `sends the key in X-Api-Key and never in an error message`.
- [ ] **Step 2:** `npx vitest run __tests__/pollLoop.test.js __tests__/konturApi.test.js __tests__/konturPoller.test.js` → FAIL (modules missing).
- [ ] **Step 3:** Implement the four files. Request timeout 8 s.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `Read the Kontur API within its limits`.

### Task 3: Sirens from alerts.in.ua

**Files:**
- Create: `sources/alertsUaApi.js`, `sources/alertsUaAlerts.js`, `sources/alertsUaPoller.js`
- Test: `__tests__/alertsUa.test.js`, `__tests__/fixtures/alerts-in-ua.json` (cut from the recorded answer: the three oblasts, four raions, all seven city/hromada entries, one shelling and one street-fighting entry)

**Interfaces:**
- Consumes: Task 2's `SourceError`, `createPollLoop`.
- Produces:

```js
fetchActiveAlerts({ token, since /* Last-Modified|null */, fetchFn }): Promise<{ notModified: true } | { notModified: false, lastModified, alerts: object[] }>
toAlertState(alerts): { oblasts: Entry[], raions: Entry[], cities: Entry[] }
// Entry: { key, name, oblast, raion?, since, level: 'red'|'yellow'|undefined, reasons: string[] }; cities also { place: 'city'|'hromada' }
createAlertsUaPoller({ token, fetchAlerts = fetchActiveAlerts, onChange, intervalMs = 8_000, missingAfterMs = 60_000, now, setTimer, clearTimer, log })
  → { start(), stop(), ready(), read(): { alerts: AlertState|null, okAt: number|null }, stats(): { lastOkAt, lastError, missing } }
```

Keys: `normalizeAlertKey(location_title)`, except «м. Севастополь» → `севастополь`; a city's is its name without «м.» (`нікополь`), a hromada's the title without «територіальна громада» (`нікопольська`). «м. Київ» stays an oblast entry `м. київ`.
Reasons: `source_message` when given; else, with ` (${ALERT_LEVEL_WORDS[level]})` appended when the threat has a level: drones «Дронова загроза», unspecified_missiles «Ракетна загроза», cruise_missiles «Загроза крилатих ракет», ballistic_missiles «Загроза балістики», mig31k_departure «Зліт МіГ-31К», strategic_aircraft_activity «Активність стратегічної авіації», tactic_aircraft_activity «Активність тактичної авіації», guided_aerial_bombs «Загроза КАБ», air_defense «Робота ППО»; unknown → none. No duplicates.

- [ ] **Step 1: Write the failing tests**
  - `counts only air raids`: the shelling and street-fighting entries are in none of the lists.
  - `keeps the keys the bot uses`: `м. київ`, `луганська`, `автономна республіка крим`, `кременчуцький`.
  - `puts cities and hromadas in their own list and never lights their raion`: `м. Нікополь` → `cities` key `нікополь`; no raion entry is created from it.
  - `an entry without a level has none`, so `entryAlertLevel(entry).known` is false.
  - `304 is a good answer`: `okAt` moves, `onChange` is not called, the alerts stay.
  - `a finished alert is not an alert`: `finished_at` set → left out.
  - `an answer without an alerts array is an error`; `401 is retried every five minutes`; `429 waits Retry-After, else 60 s`; `missing after 60 s: read().alerts is null`; without a token nothing is requested and `lastError` is `немає ALERTS_IN_UA_TOKEN`.
- [ ] **Step 2:** `npx vitest run __tests__/alertsUa.test.js` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `Read the sirens from alerts.in.ua`.

### Task 4: Three channels, read by handle

**Files:**
- Create: `sources/channelFeed.js`
- Modify: `channelMessages.js` (`fetchChannelFeed(handle, { after } = {})` adds `?after=<id>`; both extractors skip the quoted post of a reply)
- Test: `__tests__/channelFeed.test.js`, `__tests__/channelMessages.test.js`

**Interfaces — produces:**

```js
DEFAULT_CHANNELS = ['@kpszsu', '@monitorwarr', '@war_monitor']
canonicalChannel(name): string|null               // '@name' in lower case; null for a title or 'all'
chooseChannels(list|undefined): { channels: string[], ignored: string[] }   // nothing usable in a non-empty list → DEFAULT_CHANNELS
createChannelFeed({ channels, fetchChannel = fetchChannelFeed, now, log })
  → { fetchAll(): Promise<Message[]>, stats(): { [handle]: { lastOkAt, lastError } } }
// Message: { id, channel: '@handle', text, date }
```

- [ ] **Step 1: Write the failing tests**
  - `reads a reply by its own text`: the block of a reply holds `<div class="tgme_widget_message_text js-message_reply_text" …>` (the quoted post) before `<div class="tgme_widget_message_text js-message_text" …>` (the answer). «📢 Відбій загрози застосування балістичного озброєння.» in reply to «☄️ Загроза застосування балістичного озброєння» comes out as the former only, from `extractDatedMessages` and `extractMessageContents`; a reply with a picture and no text of its own is left out.
  - `asks for a full page first and only for newer posts after`: second call per channel has `after` = the highest id seen.
  - `one dead channel does not cost the others`: one rejects → the posts of two come back, its `lastError` is set.
  - `fails only when every channel fails`.
  - `backs off a failing channel`: 20 s, 40 s, 80 s, at most 120 s between tries; a 429 waits its `Retry-After`; reset by a success. A channel that is waiting is skipped, not awaited.
  - `falls back to the defaults`: `chooseChannels(['all'])` and `chooseChannels(['Повітряні Сили ЗСУ'])` → `DEFAULT_CHANNELS` with those names in `ignored`; `chooseChannels(['@kpszsu', 'Розвідка неба'])` → `['@kpszsu']`.
- [ ] **Step 2:** `npx vitest run __tests__/channelFeed.test.js __tests__/channelMessages.test.js` → FAIL.
- [ ] **Step 3:** Implement; channels are read side by side.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `Read three channels directly`.

### Task 5: Kontur entries as the bot's targets

**Files:**
- Create: `sources/konturThreats.js`
- Modify: `neptun/kinematics.js` (`estimatePosition` returns the reported position for `positionEstimated: true`)
- Test: `__tests__/konturThreats.test.js`, `__tests__/kinematics.test.js`

**Interfaces:**
- Consumes: `KONTUR_ENDPOINTS` (Task 2), `resolveRegion`, `pointInFeature`, `bearingDeg`, `haversineKm`.
- Produces:

```js
createKonturMapper({ now } = {}) → { observe(endpoint, entries, at), view({ missing, geo }): { threats: Threat[], facts: Fact[] } }
// Threat: { id, endpoint, type, subtype?, title, count?, lat, lon, region, locality, updatedAt, heading, trail: [{ lat, lon, t }],
//           destination?, areaOnly?, advisory?, positionQuality?, positionEstimated?, courseTo?: { name, lat, lon } }
// Fact: { id, kind: 'uav_launch'|'ballistic_threat', at: ISO, place: string, count: number|null }
```

Types are the spec's table (section 1). For an entry with a position, `locality` is empty and `courseTo` is where it is going; for one with only a target, `lat/lon/locality` are the target and `destination` is true.

- [ ] **Step 1: Write the failing tests** (one entry per Kontur type, shaped as in the schema)
  - `maps every type of the schema`: the table, row by row, including `threatClass()` → `jet` for JetUav and Geran5, `isFastMissile()` true for Kh22, `identifyWeapon()` naming «Циркон», «Кинджал», «Онікс», «Орєшнік».
  - `shows an unknown type as its endpoint's usual one`: `drones` → uav, `cruise-missiles` → missile, `guided-bombs` → kab, `ballistic-missiles` → ballistic.
  - `drops only the broken entry`: null coordinates or no `threat_id` → that one is left out, the rest stay.
  - `takes the heading from position to target from 1 km on, then keeps the last one`.
  - `builds a trail of points at least 1 km apart`, at most 12; `starts it again when a new report moves the target 5 km or more` (the estimated leg was wrong).
  - `does not move a position Kontur already estimates` (kinematics).
  - `reads «В районі: Корюківка» as Корюківка, approximate`; `a bomb on «Сумська область» is area-only`; `a drone going to «Сумщина» keeps its position and has neither heading nor courseTo` (a centroid is not a direction).
  - `names the oblast a point is in`: `region` is that feature's `properties.region`.
  - `keeps launches and ballistic alerts out of the targets`; `Mig31K is an advisory target of type mig31k`.
  - `leaves out a missing endpoint`, and its targets return with their trail when it answers again.
- [ ] **Step 2:** `npx vitest run __tests__/konturThreats.test.js __tests__/kinematics.test.js` → FAIL.
- [ ] **Step 3:** Implement. History of an id is forgotten 20 min after it was last listed.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `Turn Kontur entries into the bot's targets`.

### Task 6: Texts and maps that know what is missing

**Files:**
- Create: `neptun/sourceNotes.js`
- Modify: `neptun/regionContext.js`, `neptun/regionResolver.js`, `neptun/mapScene.js`, `neptun/mapRenderer.js`, `neptun/whyContext.js`, `neptun/etaBoard.js`, `neptun/nightDigest.js`
- Test: `__tests__/sourceNotes.test.js`, `__tests__/unknownState.test.js`, and the existing tests of those files

**Interfaces — produces:**

```js
DATA_CREDIT = 'Дані: КОНТУР · alerts.in.ua'
sirenLine({ statuses /* buildRegionStatus results */, now }): string      // lines below; '' only for no regions
missingNote(missing: string[]): string    // '' | 'Дані про балістику недоступні' | 'Дані про КАБ і крилаті ракети недоступні' | 'Дані про цілі недоступні' (all four target endpoints)
describeDataTime({ dataAt, dataAgeMs, missing, now }) → { at, time, clock, lag, known, missing: string }    // `backup` and `source` are gone
hromadaKeyOf(region): string|null         // regionResolver: own `hromada`, else raionKey with -ий → -а
buildRegionStatus(...) adds: alertUnknown: boolean, alertedLocal: Entry[] (oblast regions: its cities and hromadas); alertScope 'city' also for a city or hromada entry
describeThreat(...) adds: courseTo: string
```

`sirenLine` says one of: «🔴 Офіційна тривога: Київ, з 02:11» («🟡» for yellow; two regions on two lines), «Офіційна тривога у ваших регіонах не оголошена.», «Дані про офіційну тривогу недоступні.», and for a whole-country chat «Офіційна тривога: областей — 5.»

`alerts.unknown === true` is how unknown sirens arrive. `drone-launches` and `ballistic-alerts` are not mentioned to people. CITY_DEFS gets `hromada` where the raion is not named after the city: Ірпінь ірпінська, Васильків васильківська, Канів канівська, Південноукраїнськ південноукраїнська, Слов'янськ слов'янська, Старокостянтинів старокостянтинівська.

- [ ] **Step 1: Write the failing tests**
  - `never says there is no alert when the sirens are unknown`: for a city, an oblast and the national report, with `alerts: { oblasts: [], raions: [], cities: [], unknown: true }` the text has «Стан тривоги невідомий» and neither «Тривоги немає» nor «🟢». The same for the map caption and the prompt text of `whyContext`.
  - `never says the sky is empty when target data is missing`: no threats and `missing: ['ballistic-missiles']` → the note, and no «Активних загроз не виявлено»; `etaBoard` the same.
  - `a city under its own alert is under alert`: cities entry `нікополь` red, raion yellow → status red, scope `city`; hromada `нікопольська` alone gives the same; `миколаївська` in Сумська область does nothing for Миколаїв.
  - `an oblast lists its cities and hromadas without being under alert`: with only Липецька громада (red), Харківська область has `alertActive` false and the line «🔴 Тривога лише в окремих громадах: Липецька громада», in the caption and in the AI prompt too, and nowhere «Тривоги немає»; with raions under alert as well, a line «Окремо: м. Нікополь — червоний рівень» follows theirs when its level is higher.
  - `sirenLine` for: one region on, two regions on with different levels, none on, unknown, whole country.
  - `says where a target is going`: `courseTo` Макарів → «курсом на Макарів» in the region line and in the map label.
  - `the course line ends at the next known place when that is nearer`: `courseAhead` with `courseTo` 10 km ahead ends there.
  - `credits both sources`: footer and national title without «NEPTUN».
- [ ] **Step 2:** Run the listed files → FAIL.
- [ ] **Step 3:** Implement. The page shows the missing note where `затримка` stands today; grep these files for `NEPTUN` and replace what a person sees by the source that gave the fact.
- [ ] **Step 4:** Run them → PASS; `npx vitest run __tests__/mapPage.test.js` → PASS.
- [ ] **Step 5:** Render `mock`, `"київ"`, `"харківська область"`, and `mock` with `PREVIEW_MISSING=ballistic-missiles PREVIEW_ALERTS=unknown` (new switches of `render-preview.js`). Look at each.
- [ ] **Step 6:** Commit `Say what is not known instead of nothing`.

### Task 7: One snapshot from both sources

**Files:**
- Create: `sources/liveSnapshot.js`
- Modify: `scripts/render-preview.js` (`live` reads each source once), `sources/konturPoller.js`
- Test: `__tests__/liveSnapshot.test.js`, `__tests__/konturPoller.test.js`

**Interfaces:**
- Consumes: Tasks 2, 3, 5; `createFeedClock`, `freshThreats`, `createFirstSeen`.
- Produces:

```js
createLiveSnapshot({ konturKey, alertsToken, getGeo, waitMs = 8_000, now, log, /* for tests: */ konturPoller, konturMapper, alertsPoller })
  → { start(), stop(), get(): Promise<Snapshot>, getOrNull(), onChange(cb /* ({ source: 'kontur'|'alerts', endpoint? }) */), skewMs(), stats(): { kontur, alerts } }
// Snapshot: { threats, facts, missing, alerts, dataAt, dataAgeMs, skewMs, source: 'live' }
```

- [ ] **Step 1: Write the failing tests**
  - `never asks a source because someone asked the bot`: 50 `get()` calls → no extra poll.
  - `waits for the first answers, 8 s at most`.
  - `one source down leaves the other`: sirens missing → threats present, `alerts.unknown` true with empty lists; Kontur missing → `threats` empty, all endpoints in `missing`, alerts present.
  - `throws when both are missing`; `getOrNull` gives null.
  - `dataAt is the oldest answer in use`; ages are counted by Kontur's clock (`generated_at` through `feedClock`).
  - `drops a target silent past its window` (`threatFreshness`), by the feed's clock.
  - `works before the boundaries are loaded`: `getGeo` rejecting → targets without `region`.
  - `a repeated copy is not a new answer` (`konturPoller.test.js`): an answer whose `generated_at` is not later than the endpoint's last one leaves `lastOkAt` and tells no one; 60 s of them → the endpoint is missing and `stats()` says «КОНТУР повторює старий знімок»; the next newer one brings it back. An answer without `generated_at` counts as before.
- [ ] **Step 2:** `npx vitest run __tests__/liveSnapshot.test.js` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `Build the live snapshot from Kontur and alerts.in.ua`.

### Task 8: The alert watcher with two sources, without ballistics

**Files:**
- Modify: `neptun/alertWatcher.js`, `neptun/targetPresence.js`, `neptun/regionNotifier.js` (`notifyData`)
- Test: `__tests__/alertWatcher.test.js`, `__tests__/alertWatcherEdgeCases.test.js`, `__tests__/twoSources.test.js`, others that send ballistic targets through the watcher

**Interfaces:**
- Consumes: Snapshot (Task 7), `missingNote` (Task 6).
- Consumes also: `sirenLine` (Task 6). `formatThreatNotification` and `formatDroneNotification` end with it.
- Produces: `DEFAULT_LIVE_ALERT_TYPES = ['missile', 'kab']`. Ballistic targets and advisories never become `threat` or `advisory` events, whatever the option says. `data` events: `{ kind: 'data', source: 'targets'|'alerts', missing: string[], state: 'lost'|'restored', regions, since }`; `formatDataNotification({ source, missing, state, regions })`.

- [ ] **Step 1: Write the failing tests**
  - `unknown sirens change nothing`: alert on → `alerts.unknown` for 5 min → no event; back and still on → no event; back and off → відбій after the usual hold.
  - `the first known siren state is compared with what was last told`: sirens unknown on the first tick, `initialStates` says off, then on → announced once.
  - `an endpoint first heard late is taken as it stands`: `guided-bombs` missing on the first tick; its bombs on the next are not announced, a new one after that is.
  - `a target of a missing endpoint is not forgotten`: 11 min missing, then the same id → no second message.
  - `a missile aimed at another city is not approaching`: `destination: true` 60 km from the city, outside its circle → no event; the same for a KAB outside the oblast.
  - `a message about a target says whether the siren is on`: a KAB with the siren on, off and unknown; the drone message too.
  - `ballistics do not come from here`: a ballistic target and a ballistic advisory over Київ → no event.
  - `each source reports its own outage once`: targets lost → text with «Дані про балістику» when only that is missing; sirens lost → «Бот зараз не бачить тривог і може не повідомити про тривогу чи відбій. Орієнтуйтесь на сирени та офіційний застосунок.»; each has its own `restored`.
  - `a read with a missing endpoint proves nothing gone` (`targetPresence`).
- [ ] **Step 2:** Run those files → the new tests FAIL.
- [ ] **Step 3:** Implement. Existing ballistic cases: where they pin timing of fast missiles, use a Х-22 (`type: 'missile', subtype: 'kh22'`); where they pin per-target ballistic messages, delete them and name them in the commit message.
- [ ] **Step 4:** `npx vitest run` → PASS.
- [ ] **Step 5:** Commit `Judge sirens and targets separately`.

### Task 9: The attack

**Files:**
- Create: `neptun/ballisticAttack.js`
- Test: `__tests__/ballisticAttack.test.js`

**Interfaces — produces:**

```js
announcedCount(text): number|null    // «Восьма» 8, «13та» 13, «6х балістичних ракет» 6, «2 балістики» 2; 1–40, else null
createBallisticAttack({ gapMs = 600_000, threatMaxMs = 3_600_000, threatRepeatMs = 1_800_000, freshMs = 180_000, initialState = null, now })
  → { targets(threats, { known }, t), post(post, t), tick(t), current(): Attack|null, running(): boolean, state(): object }
// post: { kind, count, regions: string[] /* targetRegions keys */, origin: string|null, channel, at }
// Attack: { id, startedAt, step: 'threat'|'launch', origins: string[],
//           targets: [{ id, weapon, place, lat, lon, area, region, count, firstAt, listed }],
//           posts: [{ at, count, regions }]      /* launch posts only */,
//           ended: null | { at, reason: 'over'|'quiet', channel: string|null } }
summarize(attack, { since = attack.startedAt } = {})
  → { since, places: [{ place, lat, lon, area, region, total, listed, lastNewAt, weapons: [{ name, count }] }], named: [{ key, lastAt }], total: number|null, listed: number }
```

`post` takes every classified post and Kontur's ballistic alert, kinds `ballistic_threat`, `ballistic_launch`, `zircon_threat`, `zircon_launch`, `kinzhal_launch`, `ballistic_over`. An ended attack stays `current()` until the next one starts; `running()` is false then. `summarize` counts only targets and posts from `since` on, so a chat can have a wave of its own.

- [ ] **Step 1: Write the failing tests**
  - `counts each id once, at its highest`: ids a×2 then a×3, b×1 → total 4; the same after they vanish; `listed` 0 then.
  - `takes the larger of Kontur and the channels, never the sum`: Kontur 3, «Восьма» → 8.
  - `groups by place, most first`.
  - `a post naming a region only as the origin does not name it as a target`; a *threat* for Київ does not put it in `named`.
  - `summarize since a later moment leaves out what came before it`.
  - `a threat turns into a launch in the same attack`; `a threat alone ends after 60 min, a launch after 10 quiet minutes`; `it does not end while a target is listed`; `the next launch after that is a new attack`.
  - `a stand-down ends it at once` with the channel; `one within 60 min of a quiet end replaces the reason`; `a stand-down with no attack does nothing`.
  - `«загроза триває» after a quiet end is not a new attack for 30 min`, after a stand-down it is at once; a launch or a target is a new attack at once in both cases.
  - `does not end by silence while Kontur is missing` (`known: false`), at most until `threatMaxMs`.
  - `on the first read only a report under 3 min old starts an attack`; restored from `state()`, known ids are not new.
- [ ] **Step 2:** `npx vitest run __tests__/ballisticAttack.test.js` → FAIL.
- [ ] **Step 3:** Implement; pure, no timers.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `Keep one record of a ballistic attack`.

### Task 10: One message per chat

**Files:**
- Create: `neptun/attackMessages.js`, `neptun/messageEditor.js`, `neptun/attackState.js` (same pattern as `eventState.js`, file `attackState.json`, `ATTACK_STATE_FILE`)
- Modify: `neptun/liveMessages.js` (uses `messageEditor.js`), `neptun/notifyPolicy.js` (`isSuperseded`)
- Test: `__tests__/attackMessages.test.js`, `__tests__/messageEditor.test.js`, `__tests__/notifyPolicy.test.js`

**Interfaces:**
- Consumes: Task 9; `buildRegionStatus`, `relevantRegionKeys`, `sirenLine` (Task 6), `PRIORITY`.
- Produces:

```js
createMessageEditor({ edit, maxEditsPerSec = 5, now, log }) → { attempt({ chatId, messageId, text }): Promise<'ok'|'paused'|'lost'|'failed'>, ready(): boolean, take(): boolean }
OWN_CITY_KM = 15
aimedAt(summary, region, geo): null | { how: 'own'|'near', place: string|null, lastNewAt: number }
// city: a place within OWN_CITY_KM is own, elsewhere in its circle near. Oblast: inside its border own; for Київщина a place in «Київ» near.
// A launch post: the region's own key is own, another of relevantRegionKeys(region) near. Own wins over near.
stepFor(summary, attack, regions, geo): 'threat' | 'launch' | 'elsewhere' | 'yours'      // whole-country chat: never elsewhere or yours
formatAttack({ attack, summary, regions, statuses, final, now }): string
createAttackMessages({ attack, getSnapshot, getGeo, subscriptions, getSettings, sendTo, editor, busy, watchTargets = true,
                       minEditMs = 5_000, intervalMs = 3_000, initialState, onState, now, log })
  → { check(): Promise<void>, onSent(sent, telegramMessage), stepOf(chatId): { attack, step }|null,
      forget(chatId), move(oldId, newId), start(), stop(), state() }
// sendTo(chatId, text, { silent, priority, urgency: 0, ttlMs: 90_000, meta: { kind: 'attack', attack: id, step: 1|2|3 } })
isSuperseded(item, { alertState, targetsGone, attackStep })   // withheld when attackStep(chatId, meta.attack) > meta.step
```

Texts, exactly (a line with nothing to say is left out; the siren line is Task 6's):

```
💥 <b>Балістика: ціль — Київ</b>          title by step: ⚠️ <b>Загроза балістики</b> · 💥 <b>Пуск балістики</b> · 💥 <b>Балістика: ціль поруч — Бориспіль</b>
                                          named by a post only, no place from Kontur yet: 💥 <b>Балістика: напрямок — Сумська область</b>
                                          one named weapon only: 💥 <b>«Кинджал»: ціль — Київ</b>
  • Київ: балістика ×4, «Циркон» ×2       the chat's own places first
  • Також: Харків ×1

Загроза з боку: Брянськ                   threat only, from origins; never worded as a launch site
Пуску не зафіксовано.                     threat only
Куди — ще невідомо.                       launch with no place and no named region
За даними моніторингу з 02:11: 7 ракет, з них зараз у даних 3.
🔴 Офіційна тривога: Київ, з 02:11
<i>Оновлено: 02:14</i>
```

Endings replace the last line: «⚪️ Відбій загрози балістики — @kpszsu, 02:50.» or «Ракет більше немає в даних моніторингу. Це не відбій: орієнтуйтесь на офіційну тривогу.» An older message of the same attack ends with «Далі — у новішому повідомленні нижче.»

- [ ] **Step 1: Write the failing tests**
  - `threat, launch, yours: three messages with sound, the rest are edits`; 12 more ids and 8 posts after that → no message.
  - `starts at the highest step it knows`: first thing seen is a missile on Київ → one message for a Київ chat.
  - `a launch at another city is silent`: chat on Львів, target Харків, nothing told → one message with `silent: true`; with a threat already told → an edit only; «Пуск балістики!» with no place after that → no sound.
  - `a new wave on your city rings although the attack never stopped`: Харків gets a new id every 8 min for an hour; Київ at 0:00 and 0:50 → two messages with sound for Київ, and the second one's total counts from 0:50.
  - `Київ and Київщина are one attack`: one message naming Київ; `a second region in another oblast sounds again`, once.
  - `Київщина hears of a missile on Київ` as «поруч», Чернігів does not; `Дніпро does not hear of one on Запоріжжя as its own`, nor Рівне of one on Луцьк; Київ hears of Бориспіль as «поруч» and of «Троєщина» as its own.
  - `a stand-down of its own comes without sound, and only where no siren is on`.
  - `the siren line follows the siren` by an edit; unknown sirens say so.
  - `edits no more often than every 5 s, only when a line changed, never while warnings wait`.
  - `an expired message is written again from what is true then`; a queued lower step is withheld.
  - `restored mid-attack it edits the same message and repeats nothing`.
  - `a deleted message is not edited again; the next step still sends`; `a chat that left is forgotten`; `a migrated group keeps its message`.
  - `respects «Балістика» off`; `a whole-country chat gets threat and launch with sound`.
  - `escapes place names`: place `<b>` appears as `&lt;b&gt;`.
  - the four texts above as snapshots.
- [ ] **Step 2:** Run the three files → FAIL.
- [ ] **Step 3:** Move the edit plumbing out of `liveMessages.js` into `messageEditor.js` (its tests stay green), then implement.
- [ ] **Step 4:** `npx vitest run` → PASS.
- [ ] **Step 5:** Commit `Tell a ballistic attack in one message per chat`.

### Task 11: Events: channels by handle, facts from Kontur, ballistics to the attack

**Files:**
- Modify: `neptun/eventWatcher.js`, `neptun/eventFanout.js`, `neptun/eventDetector.js`
- Test: `__tests__/eventWatcher.test.js`, `__tests__/eventFanout.test.js`, `__tests__/konturFacts.test.js`, `__tests__/eventDetector.test.js`

**Interfaces:**
- Consumes: `canonicalChannel`, `DEFAULT_CHANNELS` (Task 4); `Fact` (Task 5); Task 9's `post` and `running`.
- Produces: `createEventWatcher({ …, onBallistic /* (post) */, ballisticRunning /* () => boolean */ })` without `directory`: with `onBallistic` set, the six ballistic kinds go there after the detector, the AI reader, the repost check and the age limit, and are not announced; `kinzhal_launch` is announced as well, with `attack: true`. A `ballistic_over` goes there when the official channel says it, when no channel that raised the threat still stands by it, or when none raised one and `ballisticRunning()`; `DEFAULT_EVENT_POLL_MS = 10_000`; `tickFacts(): Promise<void>` reads only the snapshot's `facts` and MiG-31K. Events from Kontur have `channel: 'КОНТУР'` and are signed «КОНТУР, неофіційні дані». `createEventFanout({ …, getSettings })` sends an `attack: true` event only to chats with «Балістика» off.

- [ ] **Step 1: Write the failing tests**
  - `launches of one poll are one event`: Курськ ×8 and Приморсько-Ахтарськ ×5 → `uav_launch`, count 13, quote names both; ids listed on the first read, or older than 15 min, are not news; known ids survive a restart.
  - `a Kontur ballistic alert after the same threat from a channel is not said twice`, and the other way round; its place is an origin, never a region at risk (`regions: []`).
  - `a fact that disappears is not a stand-down`.
  - `reads the posts of 25–26 December right` (`__tests__/eventDetector.test.js`): «По балістичних цілях чисто.», «Наразі чисто.» → nothing, neither a launch nor a stand-down; «❗ Наближення Циркону Київ/Бровари.» → `zircon_launch` naming Київ and Бровари; «🚀 Балістика повз Прилуки, курсом на Київщину.», «Швидкісна ціль на Харків з півночі.», «❗ 6х балістичних ракет на Київ.» → `ballistic_launch`, as now.
  - `ballistic kinds go to the attack and nowhere else`, each post once, also within a kind's repeat window; `kinzhal_launch still reaches a chat with «Балістика» off and «МіГ-31К» on`, and only such a chat.
  - `who can end an attack`: @kpszsu at once; @war_monitor not while @monitorwarr's threat is under 30 min old; any of the three when only Kontur saw the attack; Kontur's own alert never holds one back.
  - a posted-first launch, a rejected AI verdict and an old post reach the attack exactly as they reach announcements today.
  - existing tests: titles of channels become handles.
- [ ] **Step 2:** Run them → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run __tests__/event*.test.js __tests__/konturFacts.test.js` → PASS.
- [ ] **Step 5:** Commit `Send ballistic events to the attack`.

### Task 12: Switch the bot over and remove NEPTUN

**Files:**
- Modify: `bot.js`, `neptun/statusReport.js`, `neptun/recorder.js`, `neptun/replay.js`, `scripts/replay.js`, `aiAnalysis.js`, `package.json`, `package-lock.json`
- Delete: `neptun/neptunApi.js`, `neptun/neptunStream.js`, `neptun/liveState.js`, `neptun/channelIdentity.js`, `neptun/channelPoller.js` and their tests (`streamShutdown`, `liveState`, `watcherSource`, `channelIdentity`, `channelPoller`)
- Test: `__tests__/statusReport.test.js`, `__tests__/startup.test.js`, `__tests__/replay.test.js`, `__tests__/recorder.test.js`

**Interfaces:**
- Consumes: everything above.
- Produces: `replayRecording(...)` → messages carry `silent: boolean`; result adds `edits: [{ at, text }]`. `formatStatusReport` takes `kontur` and `alerts` from `liveSnapshot.stats()` and `channels` from the channel feed.

- [ ] **Step 1: Write the failing tests**
  - `/status names each source`: six Kontur lines collapse to one 🟢 line when all are well, else one line per endpoint in trouble with its error; alerts.in.ua; each channel.
  - `starts without keys`: `startLiveServices` runs every step; the snapshot reports both as missing.
  - `a replay shows sounds, silent messages and edits apart`; a recording keeps `facts`, `missing` and `alerts.unknown`.
- [ ] **Step 2:** Run them → FAIL.
- [ ] **Step 3:** Wire `bot.js`: `liveSnapshot.onChange` wakes the alert watcher, the attack and, for `ballistic-alerts` and `drone-launches`, `eventWatcher.tickFacts()`; `loadState` also loads the attack state; `onSent`, `onDeadChat`, `onMigrate`, `validate` and shutdown know the attack; `LIVE_ALERT_TYPES` without `ballistic` sets `watchTargets: false`; `BALLISTIC_WAVE_GAP_MS` → `gapMs`; an ignored channel name and a leftover `EXTRA_CHANNELS` are logged once. `npm uninstall ws`.
- [ ] **Step 4:** `npx vitest run` → PASS; `grep -rniE "neptun\.in\.ua|neptunApi|neptunStream" --include=*.js .` finds nothing outside `node_modules`.
- [ ] **Step 5:** Commit `Run the bot on Kontur and alerts.in.ua`.

### Task 13: The strike of 26 December

**Files:**
- Create: `__tests__/fixtures/raid-2026-12-26.jsonl` (recorder format), `__tests__/raid.test.js`

The fixture: every post of the three channels from 25 December 22:00 to 26 December 01:30 UTC as published (99), and Kontur ballistic entries made up from the posts and @war_monitor's own summary (22:05–22:16: 3 «Циркон» at Київ; 22:33 and 22:44: 1 ballistic at Харків each; 00:11:30–00:14:30: 8 ballistic and 1 «Циркон» at Київ; each listed 3 min), with a first line `{"note": …}` that says which part is made up; made-up sirens in Київ 22:03–22:55 and 00:12–00:52, in Харків 22:03–23:10.

- [ ] **Step 1: Write the tests**
  - `Київ hears each of its two waves in at most three messages with sound`, sirens aside; the last edit of each has the stand-down of @kpszsu; not one message says «Загроза» because of a stand-down.
  - `Харків hears 22:33 and 22:44 once each`, and Суми is told «напрямок», never «ціль».
  - `the same with Київщина added`: not one sound more.
  - `Чернігів is never told it is the target`.
  - `without Kontur the posts alone give the same`; `without the posts Kontur alone gives the same`.
  - `eight tracks at once`: the salvo that used to give 20 messages gives at most 4.
- [ ] **Step 2:** `npx vitest run __tests__/raid.test.js` → PASS. A failure here is a fault in Tasks 8–12: fix it there, not in the fixture.
- [ ] **Step 3:** Commit `Replay the strike of 26 December`.

### Task 14: Words, settings, documents

**Files:**
- Modify: `README.md`, `CLAUDE.md`, `.env.example`, `docker-compose.yml`, `casaos/docker-compose.yml`, `docs/INSTALL-CasaOS.md`, `replit.md`, `icons/README.md`, `bot.js` (help, `OFFICIAL_ALERTS_NOTE`), `neptun/chatSettings.js`, comments that still explain NEPTUN's behaviour as current
- Test: `__tests__/docs.test.js`

- [ ] **Step 1: Write the failing tests**
  - `every setting the code reads is in .env.example and both compose files`: collect `process.env.X` and `numEnv('X')` from the sources; the settings that are gone (`EXTRA_CHANNELS`, `EXTRA_CHANNELS_POLL_MS`, `NEPTUN_GEO_DIR`) are in none of them.
  - `no text a person sees names NEPTUN`: string literals in `bot.js`, `aiAnalysis.js`, `neptun/*.js`.
- [ ] **Step 2:** `npx vitest run __tests__/docs.test.js` → FAIL.
- [ ] **Step 3:** Update them. The note in `/help`: «Цілі — КОНТУР (kontur.systems), тривоги — alerts.in.ua. Це неофіційне зведення відкритих джерел: орієнтуйтесь на сирени та офіційний застосунок „Повітряна тривога“.» `CLAUDE.md`: the layout table, "Never serve stale data as live", "A ballistic marker without a course", "Stages of an attack" and "Deployment" describe the new sources and the one-message rule.
- [ ] **Step 4:** `npx vitest run` → PASS.
- [ ] **Step 5:** Commit `Describe the new sources`.
