# Kontur's details in the answers, new icons, sharper maps

Approved by the operator on 2026-12-27 («Build with set B»), after three icon sets and the whole design were shown.

## Why

Kontur tells the bot more than the bot passes on. It knows a «Герань-5» from a Shahed and says «БпЛА». It knows drones have just been launched and that a ballistic alert is on, and says so only in the notification of that moment: a person who asks a minute later gets an answer without it. The markers look rough, and the picture sent to a group is 1280×800, which a phone enlarges.

## What changes

1. **Drone types by name.** Answers, map labels and warnings say «Реактивний БпЛА», «Герань-5», «Молнія» or «Ланцет» where Kontur does. A plain drone stays «БпЛА». Class, colour, urgency, speed and lifetime do not change: «Герань-5» and other jets are the jet class, «Молнія» and «Ланцет» the propeller class.
2. **Launches and ballistic alerts in the answers.** «тривога» (country and region), «що летить», «підліт …» and «чому тривога» show what is active in Kontur's two lists:

   ```
   🛫 Пуски БпЛА: Орел ×3 · 20:10; Брянськ · 20:12
   ⚠️ Загроза балістики з боку: Крим · з 20:14
   ```

   - Newest first, at most three of each, then «…та ще N».
   - `×N` only for N > 1: Kontur sends 1 when the channel gave no number.
   - Kontur's place for an alert is where the threat was detected, so it reads «з боку», never as the place at risk.
   - Either list unavailable is said: «Дані про пуски БпЛА недоступні», «Дані про загрозу балістики недоступні», or both in one line.
   - No answer says «✅» next to an alert that is on, or while the list of alerts is unavailable. The national «Активних загроз не виявлено» also gives way to a launch.
   - They are never counted as targets, never drawn, never given a distance or a time of arrival.
3. **Night summary.** Kontur's launches are remembered in the night log and counted with the channels' in the same half-hour waves. The larger number of the two is taken, never the sum: they report the same launches.
4. **Icons: set B, «silhouettes with depth».** True top-view shapes, bright body, darker wings, nose up. Own drawings for the jet drone, «Молнія», «Ланцет», «Бандероль» and Х-22, which had borrowed a general shape. The legend and the country caption count these kinds on their own rows, so every shape on the map is named.
5. **Resolution: 2560×1600** instead of 1280×800, for every map the bot sends. Layout and text sizes are the same; there are twice the pixels each way.

## Not doing

- Webhooks: they need a public HTTPS address and carry less (no missile type, no count).
- Coordinates of launch sites and alert areas on the map: a point in Russia, or where something was detected, reads as a target.
- New notifications. Launches and alerts already have theirs.
- Drone types in the night tally: it stays by type.

## Constraints

- The repo's rules in `CLAUDE.md`, above all: a warning is not a missile; a missing source is not an empty one; everything outbound is escaped Telegram HTML; every fact given to the AI carries its time; a reused frame or answer must have the same facts behind it.
- A caption stays under Telegram's 1024 characters.
- No new dependency, no CDN.

## Approaches

**Icons.** A: flat one-tone silhouettes, the cleanest at small size and the plainest. B: the same shapes in two tones, so a wing reads apart from a body. C: outlined shapes on a disc, the most uniform, but the disc hides the map and the course is harder to see. **The operator picked B.** No openly licensed set covers these weapons, so they are drawn for the bot.

**Where the icons live.** Today there are two built-in sets: files in `icons/` and glyphs in `defaultIcons.js`. An empty folder mounted over `icons/` brings the second, older look back. Instead the new set is the bot's own (`neptun/silhouettes/*.svg`), read by the same loader, and `icons/` is only for the operator's replacements. One set, nothing to keep in step.

**Resolution.** 1×: today. 3× (3840×2400): over a megabyte, and Telegram keeps photos at 2560 px at most. **2×** is exactly what Telegram keeps: about 690 KB for the busiest map against 270 KB.

**Names.** Changing the `type` of a jet or a «Ланцет» would touch every rule that goes by type. Instead Kontur's detail is a `subtype`, as it already is for missiles, and only names, icons and legend rows read it.

**Where answers get the facts.** They travel in the note about the data (`describeDataTime`), which every answer already receives together with the time and what is missing, so no answer can show one without the other.

## Left to the builder

Function bodies, test layout, and the split of helpers inside a file.

## Changed after the final review

- **A MiG-31K take-off is one of the lines too**, for as long as Kontur lists it, and it holds back the «✅» like a ballistic alert. As a target it belonged to no region, so a city answer could say that nothing was recorded while one was up, and after thirty minutes the country answer could as well.
- **A launch with no stated number is not one drone.** The night total says «щонайменше N», or that the number is not given; the push about launches names the sites and gives a total only when every site has a number.
- **The note about a missing list names the MiG-31K too**: «Дані про загрозу балістики і зліт МіГ-31К недоступні».
- **A time is that of the first report, or it is left out.**
- **«чому тривога» gets the lines from the bot**, under the model's text, so they cannot be left out.
- **Arrows at the edge of a map carry the drone type** as the labels do.
- **Street tiles** (opt-in) keep the size of their names: Leaflet's `detectRetina` is off.
