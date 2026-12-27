# Kontur's details, new icons, sharper maps: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Answers name drone types and show active launches and ballistic alerts; the map gets the new icon set at 2560×1600; the night summary counts Kontur's launches.

**Architecture:** Kontur's detail about a drone is a `subtype`; `threatMeta.js` turns it into a name (`droneName`) and a drawing/counting key (`threatKind`). A pure module, `neptun/activeFacts.js`, turns the snapshot's `facts` into lines, and they travel to every answer inside the object `describeDataTime()` returns. The built-in icons are files in `neptun/silhouettes/`, read by the existing loader.

**Tech Stack:** Node.js ESM, vitest, puppeteer + Leaflet. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-27-kontur-details-and-map-look-design.md`

## Global Constraints

- `CLAUDE.md` binds every task: comments say why, never what; everything outbound is escaped Telegram HTML through `telegramFormat.js`; dependencies are injected; no network, socket or browser in tests.
- Exact copy: «Реактивний БпЛА», «Герань-5», «Молнія», «Ланцет», «Ракета «Бандероль»», «Ракета Х-22»; `🛫 Пуски БпЛА: Орел ×3 · 20:10; Брянськ · 20:12`; `⚠️ Загроза балістики з боку: Крим · з 20:14`; «Дані про пуски БпЛА недоступні»; «Дані про загрозу балістики недоступні»; «Дані про пуски БпЛА і загрозу балістики недоступні».
- Newest first, at most three of each, then «…та ще N». `×N` only for N > 1.
- `type`, `threatClass()`, colours, urgency, speeds and lifetimes do not change.
- Launches and alerts are never targets: not counted, drawn, measured or timed.
- A missing list is said, never read as empty. No «✅» while a ballistic alert is on or the list of alerts is unavailable.
- A caption stays under 1024 characters.
- Every map is 1280×800 CSS px at `deviceScaleFactor: 2`.
- Do not edit `README.md`, `CLAUDE.md`, `icons/README.md`, `replit.md` or `docs/`: the controller writes them.

## Review Focus

1. A new launch while no target moved: the next answer must show it, not reuse the frame and caption from before (Task 3, fingerprint test).
2. Kontur's launch or alert list down while the sky is empty: the answer says what is unavailable and shows no «✅» (Task 3).
3. A launch place with `<` or `&` in its name: escaped, or Telegram rejects the whole answer (Task 3).
4. A night log written before this change: loads, and keeps its tracks and posts (Task 4).
5. An operator's own `icons/uav.svg`: still replaces the Shahed, and only the Shahed (Task 2).

---

### Task 1: Drone types by name

**Files:**
- Modify: `sources/konturThreats.js` (`TYPES`), `neptun/threatMeta.js`, `neptun/regionContext.js` (`describeThreat`), `neptun/mapScene.js` (`slimTarget` label), `neptun/whyContext.js` (`describeNationalSituation`), `neptun/etaBoard.js` (nearest drone line), `neptun/salvo.js` (the comment that a jet and a Shahed share a shown name is no longer true)
- Test: `__tests__/droneNames.test.js` (new), plus existing tests whose expected text changes

**Interfaces:**
- Produces, from `neptun/threatMeta.js`:
  - `droneName(threat): string|null`: «Герань-5», «Молнія», «Ланцет» by `subtype` (`geran5`, `molniya`, `lancet`), «Реактивний БпЛА» for any other jet-class drone, `null` for a plain drone and for every type but `uav`.
  - `threatDisplayName(threat)`: an advisory keeps its label; then `droneName()`; then as today.
- Produces: threats from Kontur carry `subtype` for these drones; an entry of `buildRegionStatus()` carries `subtype` when its threat has one (the key is absent otherwise).

- [ ] **Step 1: Write the failing tests** in `__tests__/droneNames.test.js`

```js
// one Kontur drone entry of each type, through createKonturMapper().observe('drones', …) and view()
const NAMES = {
  Drone: 'БпЛА', StrikeUav: 'Молнія', JetUav: 'Реактивний БпЛА', Geran5: 'Герань-5',
  Lancet: 'Ланцет', ReconUav: 'Розвідник', Fpv: 'FPV-дрон',
};
it.each(Object.entries(NAMES))('%s is called «%s»', (type, name) => {
  expect(threatDisplayName(mapped(type))).toBe(name);
  expect(buildRegionStatus({ region: KYIV, threats: [mapped(type)] }).threatsIn[0].name).toBe(name);
});
it('keeps the class, and with it colour, speed and urgency', () => {
  expect(['Drone', 'StrikeUav', 'Lancet'].map((t) => threatClass(mapped(t)))).toEqual(['uav', 'uav', 'uav']);
  expect(['JetUav', 'Geran5'].map((t) => threatClass(mapped(t)))).toEqual(['jet', 'jet']);
  const [described] = buildRegionStatus({ region: KYIV, threats: [mapped('Geran5')] }).threatsIn;
  expect(threatClass(described)).toBe('jet');
  expect(typicalSpeedKmh(described)).toBe(450);
});
it('names a jet that only its title gives away', () => {
  expect(threatDisplayName({ type: 'uav', title: 'Реактивний БпЛА' })).toBe('Реактивний БпЛА');
});
it('a warning keeps its own words', () => {
  expect(threatDisplayName({ type: 'uav', subtype: 'geran5', advisory: true })).toBe('Загроза БпЛА');
});
it('a warning message and a map label carry the name', () => {
  // formatThreatNotification({ region, events: [{ stage: 'near', threat: described }] }) contains '<b>Герань-5 — '
  // slimTarget(mapped('Lancet'), { focus: true }).labelName === 'Ланцет'
});
it('«чому тривога» counts each kind apart', () => {
  // describeNationalSituation({ threats: [Drone count 3, Geran5] }) contains '• БпЛА ×3' and '• Герань-5 ×1'
});
it('«підліт» names the nearest drone when it is not a plain one', () => {
  // formatEtaBoard(buildEtaBoard({ threats: [Geran5 40 km north of Kyiv], region: KYIV })) contains '🛸 Найближчий БпЛА: Герань-5 · ~'
  // the same with Drone contains '🛸 Найближчий БпЛА: ~'
});
```

Write the commented cases out as real assertions of exactly what the comment says.

- [ ] **Step 2: Run them**: `npm test -- droneNames`. Expected: the names of StrikeUav, JetUav, Geran5 and Lancet fail.
- [ ] **Step 3: Implement.** In `TYPES`: `strikeuav: { type: 'uav', subtype: 'molniya' }`, `geran5: { ...JET, subtype: 'geran5' }`, `lancet: { type: 'uav', subtype: 'lancet', title: 'Ланцет' }`. «Герань-5» keeps the title «Реактивний БпЛА»: the class is read from it. `describeNationalSituation` groups by `droneName(t) ?? type`.
- [ ] **Step 4: Run the whole suite** (`npm test`). Where an existing test pinned «БпЛА» for one of these drones, change the expectation, and say so in the report. Expected: all pass.
- [ ] **Step 5: Commit** «Name the drone types Kontur tells apart».

---

### Task 2: The icon set and the resolution

**Files:**
- Delete: `neptun/defaultIcons.js` (its badges are used by nothing but tests), `icons/*.svg`, `icons/*.webp`. `icons/README.md` stays.
- Modify: `neptun/threatIcons.js`, `neptun/threatMeta.js`, `neptun/mapRenderer.js`, `neptun/mapScene.js`, `scripts/render-preview.js`
- Test: `__tests__/threatIcons.test.js`, `__tests__/mapStyle.test.js`, `__tests__/mapPage.test.js`, `__tests__/mapScene.test.js`, `__tests__/renderConcurrency.test.js`

The drawings are already in `neptun/silhouettes/` (`uav jet molniya lancet fpv recon missile banderol kh22 ballistic kab mig31k unknown`). Do not change them.

**Interfaces:**
- Consumes: `subtype` from Task 1 (also on `buildRegionStatus()` entries).
- Produces:
  - `threatMeta.js`: `threatKind(threat): string`: `molniya` and `lancet` for class `uav`, `banderol` and `kh22` for class `missile`, by `subtype`; otherwise `threatClass(threat)`. `threatKindName(kind): string|undefined`: «Молнія», «Ланцет», «Ракета «Бандероль»», «Ракета Х-22», otherwise `THREAT_NAMES_UA[kind]`.
  - `threatIcons.js`: `BUILT_IN_ICONS_DIR` (absolute path of `neptun/silhouettes`).
  - `mapRenderer.js`: `RENDER_SCALE = 2`, exported.
  - `computeTypeMeta()` and the legend are keyed by kind; `slimTarget()` adds `kind` only where it differs from `cls`; chip items carry the kind in `cls`.

- [ ] **Step 1: Write the failing tests**

```js
// threatIcons.test.js, instead of the getDefaultIconDataUrls block
const KINDS = ['uav', 'jet', 'molniya', 'lancet', 'fpv', 'recon', 'missile', 'banderol', 'kh22', 'ballistic', 'kab', 'mig31k', 'unknown'];
it('ships a drawing for every kind, with no text that needs a font', async () => {
  const icons = await loadThreatIcons(BUILT_IN_ICONS_DIR);
  expect(Object.keys(icons).sort()).toEqual([...KINDS].sort());
  for (const url of Object.values(icons)) expect(decode(url)).not.toContain('<text');
});

// mapStyle.test.js
it('counts a kind with a shape of its own on its own row, in its class colour', () => {
  const meta = computeTypeMeta([{ type: 'uav', count: 3 }, { type: 'uav', subtype: 'lancet' }, { type: 'missile', subtype: 'kh22' }]);
  expect(meta.uav.count).toBe(3);
  expect(meta.lancet).toMatchObject({ count: 1, name: 'Ланцет', color: THREAT_COLORS.uav, emoji: THREAT_EMOJI.uav });
  expect(meta.kh22).toMatchObject({ count: 1, name: 'Ракета Х-22', color: THREAT_COLORS.missile, emoji: THREAT_EMOJI.missile });
});
it('«Герань-5» is drawn and counted with the other jets', () => {
  expect(threatKind({ type: 'uav', subtype: 'geran5', title: 'Реактивний БпЛА' })).toBe('jet');
});
it('an operator’s own icon replaces that kind alone', async () => {
  // THREAT_ICONS_DIR = a folder with only uav.svg = '<svg id="mine"/>'
  // buildMapPayload({ threats: [plain drone, jet, lancet], geo }).payload.iconDataUrls:
  // uav decodes to '<svg id="mine"/>'; jet and lancet equal the built-in ones
});

// mapPage.test.js: a lancet and a plain drone, both with a heading, on the national map
//   the legend has the rows «БпЛА» 1 and «Ланцет» 1; the two markers use different masks
// renderConcurrency.test.js: the fake page's setViewport got { width: 1280, height: 800, deviceScaleFactor: 2 }
```

Write the commented cases out as real assertions of exactly what the comments say.

- [ ] **Step 2: Run them**: `npm test -- threatIcons mapStyle mapPage renderConcurrency`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `buildMapPayload`: built-ins from `loadThreatIcons(BUILT_IN_ICONS_DIR)`, the operator's from `loadThreatIcons(undefined, { preferExt: '.svg' })`, same precedence as now. The jet's borrowed shape goes. `iconDataUrls`, `markerColors` and `classNames` are filled per kind; a kind's colour is its class's.
  - `_renderOnPage`: shape by `t.kind || t.cls` (marker, `hasOwnIcon`, legend); `NO_NOSE`, `SEVERITY` and edge arrows stay by `cls`.
  - `tallyDrawn` counts by `t.kind || t.cls`; its result keeps the name `byCls`.
  - `cropIcon`: no dilation (drawn once), raster 256×256 with a 4 px margin. Why, for the comment: the drawing's shading is in its alpha, and drawing it over itself fills the shading in.
  - `page.setViewport` uses `RENDER_SCALE`. Why, for the comment: Telegram keeps a photo up to 2560 px a side, and shows a smaller one enlarged.
  - `render-preview.js` mock: add one target of each of `molniya`, `lancet`, `geran5`, `banderol`, `kh22`, in places of their own, with headings.
- [ ] **Step 4: Run the whole suite** (`npm test`). Expected: all pass.
- [ ] **Step 5: Render** `node scripts/render-preview.js mock <scratch>/map.png`, the same with `"київ"` and with `"харківська область"`. Expected: each PNG is 2560×1600 (`file <png>`). Look at each: every silhouette points along its course and its wings are darker than its body.
- [ ] **Step 6: Commit** «Draw the new silhouettes at twice the resolution».

---

### Task 3: Launches and ballistic alerts in the answers

**Files:**
- Create: `neptun/activeFacts.js`; Test: `__tests__/activeFacts.test.js`
- Modify: `neptun/sourceNotes.js`, `neptun/mapScene.js` (`describeDataTime`), `neptun/mapRenderer.js` (`buildMapPayload`, `renderNeptunMap`, `buildCaption`), `neptun/regionContext.js` (`statusBlocks`, `buildFocusCaption`), `neptun/etaBoard.js` (`formatEtaBoard`), `neptun/whyContext.js` (`describeNationalSituation`), `aiAnalysis.js` (`FRESHNESS_RULES`), `bot.js` (`dataStamp`, `dataFingerprint`, `getWhyInputs`), `scripts/render-preview.js`

**Interfaces:**
- Consumes: `snapshot.facts`: `[{ id, kind: 'uav_launch'|'ballistic_threat', at: ISO string, place: string, count: number|null }]`; facts of a missing list are already left out. `snapshot.missing`: endpoint names, here `drone-launches` and `ballistic-alerts`.
- Produces:
  - `sourceNotes.js`: `missingFactsNote(missing: string[]): string`: '' or one of the three exact notes. `missingNote()` stays as it is.
  - `activeFacts.js`:
    - `describeActive({ facts, missing }): { launches: {place, count, time}[], alerts: {place, time}[], alertsUnknown: boolean, missing: string }`, newest first, `time` is Kyiv `HH:MM`
    - `activeLines(active, f, { max = 3 }): string[]`: the launch line, the alert line, then `⚠️ <note>`; only those that have something to say. `f` is the `{ esc, b, i }` set `regionContext.js` uses for plain and HTML text. Bold: «Пуски БпЛА:», «Загроза балістики», the note.
    - `ballisticsOpen(active): boolean`: an alert is on, or its list is unavailable
  - `describeDataTime({ …, facts })` returns `active` (from `describeActive`) beside `missing`. Every `data` an answer receives comes from it.

- [ ] **Step 1: Write the failing tests** in `__tests__/activeFacts.test.js`

```js
const launch = (over) => ({ id: 'l1', kind: 'uav_launch', at: '2026-12-27T18:10:00Z', place: 'Орел', count: 3, ...over }); // 20:10 in Kyiv
const alert = (over) => ({ id: 'b1', kind: 'ballistic_threat', at: '2026-12-27T18:14:00Z', place: 'Крим', count: null, ...over });
const plain = { esc: String, b: String, i: String };
const lines = (facts, missing = []) => activeLines(describeActive({ facts, missing }), plain);

expect(lines([launch({ id: 'l2', at: '2026-12-27T18:12:00Z', place: 'Брянськ', count: 1 }), launch()]))
  .toEqual(['🛫 Пуски БпЛА: Брянськ · 20:12; Орел ×3 · 20:10']);
expect(lines([alert()])).toEqual(['⚠️ Загроза балістики з боку: Крим · з 20:14']);
expect(lines([alert({ place: '' })])).toEqual(['⚠️ Загроза балістики · з 20:14']);
expect(lines([launch({ place: '' })])).toEqual(['🛫 Пуски БпЛА: місце невідоме ×3 · 20:10']);
// five launches: three, then '; …та ще 2'
expect(lines([], ['drone-launches'])).toEqual(['⚠️ Дані про пуски БпЛА недоступні']);
expect(lines([], ['drone-launches', 'ballistic-alerts'])).toEqual(['⚠️ Дані про пуски БпЛА і загрозу балістики недоступні']);
expect(lines([], ['drones'])).toEqual([]);
```

and for each answer, with `data = describeDataTime({ dataAt, dataAgeMs: 0, facts, missing })`:

```js
// buildNationalReport({ threats: [], alerts: {}, data })
//   with an alert: has '⚠️ <b>Загроза балістики</b> з боку: Крим · з 20:14', has 'Цілей у повітрі в даних зараз немає', no '✅'
//   with a launch only: the launch line, no '✅'
//   with missing ['ballistic-alerts']: the note, no '✅'
//   with missing ['drone-launches']: the note and '✅ <b>Активних загроз не виявлено</b>'
//   with nothing: as before the change
// formatRegionReport(status, { html: true, data }) and buildFocusCaption(status, date, { data }), nothing near the region
//   with an alert: the line, 'цілей у регіоні та поблизу не зафіксовано', no '✅'
//   with a launch only: the launch line, and the '✅ Станом на …' line as before
//   place '<Орел & Co>' is escaped
//   the caption is under 1024 characters with 12 threats in, 12 near, 5 launches and 5 alerts with 40-letter places
// formatEtaBoard(board, { data }), country and region: both lines, after «Попередження»; missing says the note
// describeNationalSituation({ facts, missing }): both lines, plain; with an alert and no targets
//   'Цілей у повітрі за даними КОНТУР немає.' instead of 'Активних загроз за даними КОНТУР немає.'
// dataFingerprint: differs when a launch is added, when its count changes, and when an alert ends; is the same for the same facts in another order
```

Write the commented cases out as real assertions of exactly what the comments say.

- [ ] **Step 2: Run them**: `npm test -- activeFacts`. Expected: FAIL (no module).
- [ ] **Step 3: Implement.**
  - Where the lines go: country caption, one block after the threats and before the sirens; region blocks, last of `statusBlocks`; «що летить», right after «Попередження». `statusBlocks` takes `maxActive` (3), and the shrink loop of `buildFocusCaption` lowers it to 1 with the others.
  - Country, no targets, target lists in: `✅ <b>Активних загроз не виявлено</b>` only when there is no launch and `!ballisticsOpen(active)`; otherwise `Цілей у повітрі в даних зараз немає`.
  - Region, nothing near, target lists in: when `ballisticsOpen(active)`, the same sentence as today without «✅» and with «цілей» for «загроз» («Цілей у регіоні та поблизу не зафіксовано» when the data has no time).
  - `data` may be null or have no `active` (callers in tests): then nothing is added.
  - The AI prompts get the lines through the situation and the region report, `max` 10 for the situation. `FRESHNESS_RULES` gains: «- «Пуски БпЛА» — дрони запущено, але куди вони летять, ще невідомо. «Загроза балістики» — це попередження, а не ракета в повітрі. Не пиши, що вони летять на конкретне місце.»
  - `bot.js`: `dataStamp` and `dataTimeOf` pass `facts`; `getWhyInputs` passes `facts` to `describeNationalSituation`; `dataFingerprint` takes `facts` into the hash, sorted by id.
  - `render-preview.js` mock: two launches and one alert, timed a few minutes ago; `PREVIEW_MISSING` takes them away with their list.
- [ ] **Step 4: Run the whole suite** (`npm test`). Expected: all pass.
- [ ] **Step 5: Commit** «Show active launches and ballistic alerts in the answers».

---

### Task 4: Kontur's launches in the night summary

**Files:**
- Modify: `neptun/nightLog.js`, `neptun/nightDigest.js`, `bot.js` (the two places that call `nightLog.recordThreats`)
- Test: `__tests__/nightLog.test.js`, `__tests__/nightDigest.test.js`

**Interfaces:**
- Consumes: `snapshot.facts` as in Task 3.
- Produces: `nightLog.recordFacts(facts, at?): boolean` keeps `uav_launch` facts as `{ id, at, place, count }` (`at` in ms, of the first time it was seen; `count` the largest given, at least 1), pruned and persisted like the rest under `launches`; `nightLog.launchesSince(since)`, newest first. `buildNightFacts()` adds `launches`.

- [ ] **Step 1: Write the failing tests**

```js
// nightLog.test.js
//   the same launch id recorded three times with counts 1, 5, 3 and a later `at` is one launch, count 5, first `at`
//   ballistic_threat facts are not kept; a launch older than retainMs is dropped
//   flush() then load() in a new log gives the launch back, and recording its id again adds nothing
//   a file without `launches` loads its tracks and messages, and launchesSince(0) is []
// nightDigest.test.js: uavLaunched
//   Kontur Орел ×3 at 20:10 and Брянськ ×5 at 20:15, no posts → 8
//   the same and a post «Пуски 6 шахедів з Орла» at 20:12 → 8
//   the same and a post that says 20 at 20:12 → 20
//   Kontur ×3 at 20:10 and ×4 at 23:00 → 7
//   describeNightFacts has '• 20:10 Орел ×3' under a line that says the channels may describe the same launches, and 'Разом пусків БпЛА: ≈8'
//   nightFactsFingerprint changes when a launch comes in
```

Write them out as real assertions of exactly what the comments say; take the wording of the posts from existing tests that `detectEvents` already counts.

- [ ] **Step 2: Run them**: `npm test -- nightLog nightDigest`. Expected: FAIL.
- [ ] **Step 3: Implement.** One list of reports, sorted by time, in the half-hour waves that exist now (a wave starts with its first report):

```js
// per wave
total += Math.max(largestCountInOnePost, sumOfKonturCounts);
```

  Kontur lists each site apart, so its counts add up within a wave; a post tells the whole wave, so of posts the largest counts. In `describeNightFacts` the heading is «Пуски БпЛА за даними КОНТУР (ті самі пуски могли описати й канали):», the last 25, oldest first, before the posts about the region; then «Разом пусків БпЛА: ≈N».
- [ ] **Step 4: Run the whole suite** (`npm test`). Expected: all pass.
- [ ] **Step 5: Commit** «Count Kontur's launches in the night summary».

---

### After the tasks (controller)

- [ ] Documentation: `README.md`, `icons/README.md`, `CLAUDE.md`, `replit.md`, the icons comment in `docker-compose.yml`, `docs/threat-icons.png`.
- [ ] Live check against Kontur and alerts.in.ua; the three renders looked at; whole-branch review; push; pull request.
