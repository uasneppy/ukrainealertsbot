/**
 * Replays a recording through the warning logic and prints what would have
 * been sent, and when. Nothing is sent anywhere: no token is read, no bot is
 * started.
 *
 * Record first: set RECORD_FILE=/app/data/recording.jsonl for the bot and let
 * it run through an attack (the previous file is kept as recording.jsonl.1).
 *
 * Usage:
 *   node scripts/replay.js <recording.jsonl> <регіон> [ще регіон …] [--mode calm|standard|max] [--drones] [--track-linking]
 *
 * Examples:
 *   node scripts/replay.js data/recording.jsonl "київ"
 *   node scripts/replay.js data/recording.jsonl "київ" "київська область" --mode max --drones
 */

import fs from 'node:fs/promises';

import { parseRecording, replayRecording, formatReplay } from '../neptun/replay.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { getGeoData } from '../neptun/fetchGeo.js';
import { CHAT_MODES } from '../neptun/chatSettings.js';

const args = process.argv.slice(2);
const flags = new Set();
const positional = [];
let mode;
for (let n = 0; n < args.length; n += 1) {
  if (args[n] === '--mode') mode = args[++n];
  else if (args[n].startsWith('--')) flags.add(args[n]);
  else positional.push(args[n]);
}
const [file, ...regionArgs] = positional;

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!file || !regionArgs.length) {
  fail('Використання: node scripts/replay.js <запис.jsonl> <регіон> [ще регіон …] [--mode calm|standard|max] [--drones] [--track-linking]');
}
if (mode && !CHAT_MODES.some((m) => m.key === mode)) {
  fail(`Невідомий режим «${mode}». Є: ${CHAT_MODES.map((m) => m.key).join(', ')}`);
}

const regions = regionArgs.map((query) => {
  const region = resolveRegion(query);
  if (!region || region.kind === 'country') fail(`Не вдалося розпізнати регіон «${query}».`);
  return region;
});

const recording = parseRecording(await fs.readFile(file, 'utf8'));
if (!recording.frames.length && !recording.posts.length) fail('У записі немає жодного кадру.');

const result = await replayRecording({
  ...recording,
  regions,
  geo: await getGeoData(),
  ...(mode ? { mode } : {}),
  drones: flags.has('--drones'),
  watcherOptions: { trackLinking: flags.has('--track-linking') },
});

const clock = (ms) => new Date(ms).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' });
console.log(`Запис: ${clock(recording.frames[0]?.t ?? recording.posts[0].t)} — ${clock(result.to)} (за Києвом)`);
console.log(`Кадрів: ${recording.frames.length}, дописів: ${recording.posts.length}${recording.skipped ? `, пропущено зіпсованих рядків: ${recording.skipped}` : ''}`);
console.log(`Регіони: ${regions.map((r) => r.name).join(', ')}; режим: ${mode ?? 'standard'}${flags.has('--drones') ? '; дрони увімкнено' : ''}`);
const sounds = result.messages.filter((m) => !m.silent).length;
console.log(`Було б надіслано повідомлень: ${result.messages.length} (зі звуком ${sounds}, без звуку ${result.messages.length - sounds}), редагувань: ${result.edits.length}\n`);
console.log(formatReplay(result.messages, result.edits));
