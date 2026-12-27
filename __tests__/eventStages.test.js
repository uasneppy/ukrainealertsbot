/**
 * One attack, from the first sign to the all-clear, as a chat hears it.
 *
 * Each case here went wrong on a real night: a launch swallowed because the
 * channel had said "ready to launch" first, a second threat silent because the
 * first had been called off six minutes earlier, a launch already in the feed
 * when the bot restarted and never told. The opposite failure is pinned too:
 * a channel that posts one line per missile must not become one push per line.
 */
import { describe, it, expect, vi } from 'vitest';

import { createEventWatcher } from '../neptun/eventWatcher.js';
import { targetRegions } from '../neptun/regionMentions.js';

const T0 = Date.parse('2026-12-10T18:00:00Z');
const MIN = 60_000;

/** A bot that is already running, and a feed that posts what it is told. */
function run(options = {}) {
  const notify = vi.fn();
  const posts = [];
  let clock = T0;
  const states = [];
  const watcher = createEventWatcher({
    fetchMessages: async () => posts.filter((p) => clock - Date.parse(p.date) < 10 * MIN),
    notify,
    now: () => clock,
    onState: (state) => states.push(state),
    log: { warn() {}, error() {}, info() {} },
    ...options,
  });
  return {
    watcher,
    notify,
    states,
    sent: () => notify.mock.calls.map(([e]) => e),
    kinds: () => notify.mock.calls.map(([e]) => (e.scope === 'regions' ? `(${e.kind})` : e.kind)),
    nationwide: () => notify.mock.calls.map(([e]) => e).filter((e) => e.scope === 'all').map((e) => e.kind),
    /** Posts `text` at minute `min` and lets the watcher see it. */
    async post(min, text, channel = '@war_monitor') {
      clock = T0 + min * MIN;
      posts.push({ channel, text, date: new Date(clock).toISOString() });
      await watcher.tick();
    },
    async at(min) {
      clock = T0 + min * MIN;
      await watcher.tick();
    },
    addPost(min, text, channel = '@war_monitor') {
      posts.push({ channel, text, date: new Date(T0 + min * MIN).toISOString() });
    },
  };
}
async function running(options) {
  const h = run(options);
  await h.watcher.tick(); // seeds
  return h;
}

const THREAT = '🟣 Загроза балістики з Брянська. Увага.\n\nІмовірний пуск балістичних ракет комплексів «Іскандер» / С-400.\nабо робота ворожої ППО С-300.';
const OVER = '⚪️ Відбій загрози балістики.';

describe('one attack is not twenty pushes', () => {
  it('twenty «Київ — спуск балістики! N-та» in ten minutes: one nationwide push', async () => {
    const h = await running();
    await h.post(1, THREAT);
    const names = ['', ' Друга', ' Третя', ' Четверта', " П'ята", ' Шоста', ' 7ма', ' 8ма', ' 9та', ' 10та', ' 11та', ' 12та', ' 13та', ' 14та', ' 15та', ' 16та', ' 17та, 18та', ' 19, 20'];
    for (const [n, name] of names.entries()) await h.post(4 + n * 0.5, `‼️ Київ — спуск балістики!${name}`);
    expect(h.nationwide()).toEqual(['ballistic_threat', 'ballistic_launch']);
    // Everything after the first is Kyiv's own: marked with the region it is for.
    const local = h.sent().filter((e) => e.scope === 'regions');
    expect(local.length).toBeGreaterThan(0);
    expect(local.every((e) => e.kind === 'ballistic_launch' && e.regions.includes('c:київ'))).toBe(true);
  });

  it('missiles followed across the country: the first word is for everyone, the rest for whoever is named', async () => {
    const h = await running();
    await h.post(1, 'Входження крилатих ракет (далі КР) у повітряний простір України.\n\n❗️ 3 групи КР Калібр з Херсонщини у напрямку Новий Буг, далі Кіровоградщина.');
    await h.post(5, '❗️ 9 груп КР Х-101 повз Полтаву у напрямку Олександрія / Кіровоградщина.');
    await h.post(12, '❗️ Черкаси 6 груп КР на місто');
    await h.post(38, '❗️ 1х КР на Хмельницький');
    expect(h.kinds()).toEqual(['cruise_inbound', '(cruise_inbound)', '(cruise_inbound)', '(cruise_inbound)']);
    expect(h.sent()[1].regions).toEqual(expect.arrayContaining(['c:полтава', 'o:кіровоградська']));
    expect(h.sent()[2].regions).toEqual(['c:черкаси']);
  });

  it('half an hour without a word, then missiles again: news for everyone again', async () => {
    const h = await running();
    await h.post(1, '❗️ 2 групи КР повз Полтаву.');
    await h.post(20, '❗️ Черкаси 2 групи КР');
    await h.post(51, '❗️ 4 групи КР повз Суми.');
    expect(h.nationwide()).toEqual(['cruise_inbound', 'cruise_inbound']);
  });

  it('a track that names no known place goes to nobody rather than to everybody', async () => {
    const h = await running();
    await h.post(1, '❗️ 2х Циркони повз Ніжин, далі Київ.');
    await h.post(2, '❗️ 1х Циркон вектор ~Трипілля');
    expect(h.kinds()).toEqual(['zircon_launch']);
  });

  it('a missile on one city is never nationwide, even as the first word', async () => {
    const h = await running();
    await h.post(1, 'Дві ракети на Харків!', '@kpszsu');
    expect(h.kinds()).toEqual(['(missile_local)']);
    expect(h.sent()[0].regions).toEqual(['c:харків']);
  });

  it('a threat restated after the launch it warned of is not a new threat', async () => {
    const h = await running();
    await h.post(1, '‼️ Київ — спуск балістики!');
    await h.post(3, '💥 Вибухи Київ. Загроза балістики з Брянська триває');
    expect(h.nationwide()).toEqual(['ballistic_launch']);
  });
});

describe('every stage is told', () => {
  it('«готові до пусків» does not swallow the launch', async () => {
    const h = await running();
    await h.post(1, 'Борти Ту-95мс готові до здійснення перших пусків');
    await h.post(26, '❗️ Ворог ймовірно виконав перші пуски крилатих ракет повітряного базування Х-101.\n\nВід 09:10 очікуємо перші КР у нашому повітряному просторі.');
    expect(h.nationwide()).toEqual(['cruise_threat', 'cruise_launch']);
    expect(h.sent()[1].note).toBe('Від 09:10 очікуємо перші КР у нашому повітряному просторі');
  });

  it('preparation, take-off, launch, in the air — four different things to say', async () => {
    const h = await running();
    await h.post(0.5, '📻 Відмічено комунікації пунктів управління стратегічної авіації рф.');
    await h.post(100, '🔴 📻 Відмічено дії рф, які вказують на підготовку до нанесення ракетного удару із застосуванням стратегічної авіації', '@monitorwarr');
    await h.post(120, '⚠️ Відмічено зліт 7х бортів Ту-95мс з ае "Оленья" станом на 03:20.');
    await h.post(200, 'Пуски крилатих ракет Х-101');
    await h.post(260, 'Входження крилатих ракет (далі КР) у повітряний простір України.');
    expect(h.nationwide()).toEqual(['strike_prepare', 'strategic_takeoff', 'cruise_launch', 'cruise_inbound']);
  });
});

describe('the same post again', () => {
  // 11 December: the 08:30 launch post was put up again at 10:10, still saying
  // «Від 09:10 очікуємо», and would have gone out as a second launch.
  const LAUNCHED = '❗️ Ворог ймовірно виконав перші пуски крилатих ракет повітряного базування Х-101.\n\nВід 09:10 очікуємо перші КР у нашому повітряному просторі.';

  it('a post with its own clock time is not news when it is reposted hours later', async () => {
    const h = await running();
    await h.post(1, LAUNCHED);
    await h.post(101, LAUNCHED.replace(/\n\n/g, ' '));
    expect(h.nationwide()).toEqual(['cruise_launch']);
    await h.post(105, LAUNCHED.replace('09:10', '11:40'));
    expect(h.nationwide()).toEqual(['cruise_launch', 'cruise_launch']);
  });

  it('the wording a channel uses every time is not a repost', async () => {
    const h = await running();
    await h.post(1, THREAT);
    await h.post(60, THREAT);
    expect(h.nationwide()).toEqual(['ballistic_threat', 'ballistic_threat']);
  });
});

describe('stand-down', () => {
  it('the official channel calls the threat off, and the next threat is news again', async () => {
    const h = await running();
    await h.post(1, '☄️ Загроза застосування балістичного озброєння з курська та півдня.', '@kpszsu');
    await h.post(18, '📢 Відбій загрози застосування балістичного озброєння.', '@kpszsu');
    await h.post(24, '☄️ Загроза застосування балістичного озброєння з півночі.', '@kpszsu');
    expect(h.nationwide()).toEqual(['ballistic_threat', 'ballistic_over', 'ballistic_threat']);
    // The per-chat repeat window has to be told this is not a repeat.
    expect(h.sent()[1].wave).toBe(true);
    expect(h.sent()[2].wave).toBe(true);
  });

  it('one channel standing down while another still warns ends nothing yet', async () => {
    const h = await running();
    await h.post(1, THREAT);
    await h.post(2, 'Загроза застосування балістичного озброєння з Курська, рф', '@monitorwarr');
    await h.post(10, OVER);
    expect(h.nationwide()).toEqual(['ballistic_threat']);
    await h.post(12, '⚪️ Відбій загрози застосування балістичного озброєння', '@monitorwarr');
    expect(h.nationwide()).toEqual(['ballistic_threat', 'ballistic_over']);
  });

  it('a channel that warned long ago and never said more does not hold the stand-down for ever', async () => {
    const h = await running();
    await h.post(1, '‼️ Загроза балістики з Курська', '@monitorwarr');
    await h.post(2, THREAT);
    await h.post(20, 'Загроза балістики триває.');
    await h.post(35, OVER);
    expect(h.nationwide().at(-1)).toBe('ballistic_over');
  });

  it('says it once, however many channels repeat it', async () => {
    const h = await running();
    await h.post(1, '☄️ Загроза застосування балістичного озброєння.', '@kpszsu');
    await h.post(10, '📢 Відбій загрози застосування балістичного озброєння.', '@kpszsu');
    await h.post(11, OVER);
    await h.post(12, '⚪️ Відбій загрози застосування балістичного озброєння', '@monitorwarr');
    expect(h.nationwide()).toEqual(['ballistic_threat', 'ballistic_over']);
  });

  it('nobody was warned, so nobody is told it is over', async () => {
    const h = await running();
    await h.post(1, OVER, '@kpszsu');
    expect(h.sent()).toEqual([]);
  });

  it('a channel that called it off and warns again is heard, even if another never called it off', async () => {
    const h = await running();
    await h.post(1, '‼️ Загроза балістики з Курська', '@monitorwarr');
    await h.post(2, THREAT);
    await h.post(12, OVER);
    await h.post(18, THREAT);
    await h.post(19, '‼️ Загроза балістики з Курська', '@monitorwarr');
    expect(h.nationwide()).toEqual(['ballistic_threat', 'ballistic_threat']);
    expect(h.sent().at(-1).wave).toBe(true);
  });
});

describe('a restart in the middle of a raid', () => {
  it('announces the post it missed, once, and not the one it had told', async () => {
    const before = await running();
    await before.post(1, THREAT);
    const saved = JSON.parse(JSON.stringify(before.states.at(-1)));

    const after = run({ initialState: () => saved });
    after.addPost(1, THREAT);
    after.addPost(3, '‼️ Київ — спуск балістики!');
    await after.at(6);
    await after.at(6.5);
    expect(after.nationwide()).toEqual(['ballistic_launch']);
    // It says when that was: three minutes ago is not now.
    expect(after.sent()[0].ageMs).toBe(3 * MIN);
  });

  it('remembers that a threat was sent, so its stand-down still arrives', async () => {
    const before = await running();
    await before.post(1, '☄️ Загроза застосування балістичного озброєння.', '@kpszsu');
    const saved = JSON.parse(JSON.stringify(before.states.at(-1)));
    const after = run({ initialState: () => saved });
    await after.post(9, '📢 Відбій загрози застосування балістичного озброєння.', '@kpszsu');
    expect(after.nationwide()).toEqual(['ballistic_over']);
  });

  it('with no saved state the first poll still only seeds', async () => {
    const h = run({ initialState: () => null });
    h.addPost(1, THREAT);
    await h.at(2);
    expect(h.sent()).toEqual([]);
  });

  it('a damaged saved state is no state', async () => {
    const h = run({ initialState: () => ({ seen: 5, waves: { ballistic_threat: 'x' }, open: null }) });
    h.addPost(1, THREAT);
    await h.at(2);
    expect(h.sent()).toEqual([]);
    await h.post(3, '‼️ Київ — спуск балістики!');
    expect(h.nationwide()).toEqual(['ballistic_launch']);
  });
});

describe('targetRegions — where a missile is going, not where it came from', () => {
  it('leaves the origin out', () => {
    const at = (text) => [...targetRegions(text)].sort();
    expect(at('3 групи КР Калібр з Херсонщини у напрямку Новий Буг, далі Кіровоградщина')).toEqual(['o:кіровоградська']);
    expect(at('Пуск балістики із Криму на Одесу')).toEqual(['c:одеса']);
    expect(at('9 груп КР Х-101 від Полтави у напрямку Черкаси')).toEqual(['c:черкаси']);
    expect(at('8 груп КР Х-101 повз Полтаву')).toEqual(['c:полтава']);
    expect(at('Київ — спуск балістики')).toEqual(['c:київ']);
  });
});

describe('the same words again', () => {
  const DESCENT = '‼️ Київ — спуск балістики!';

  it('twenty minutes later they are another missile (10 December, 22:00)', async () => {
    const h = await running();
    await h.post(1, DESCENT);
    await h.post(2, DESCENT);
    expect(h.sent()).toHaveLength(1);
    await h.post(21, DESCENT);
    expect(h.sent()).toHaveLength(2);
    expect(h.sent()[1]).toMatchObject({ kind: 'ballistic_launch', regions: ['c:київ'] });
  });

  it('from another channel, minutes later, they are a copy', async () => {
    const h = await running();
    await h.post(1, DESCENT, '@war_monitor');
    await h.post(8, DESCENT, '@monitorwarr');
    expect(h.sent()).toHaveLength(1);
  });

  it('a launch shouted in the same words after a quiet spell is a new wave', async () => {
    const h = await running();
    await h.post(1, 'Балістика на Київ!');
    await h.post(20, 'Балістика на Київ!');
    expect(h.nationwide()).toEqual(['ballistic_launch', 'ballistic_launch']);
    expect(h.sent()[1].wave).toBe(true);
  });

  it('cruise missiles fly for hours: the same post again is a reminder', async () => {
    const h = await running();
    await h.post(1, 'Пуски крилатих ракет з Ту-95МС');
    await h.post(20, 'Пуски крилатих ракет з Ту-95МС');
    expect(h.sent()).toHaveLength(1);
  });
});

describe('a post of several lines', () => {
  async function regionsOfSecond(text) {
    const h = await running();
    await h.post(1, 'КР повз Полтаву');
    await h.post(5, text);
    return h.sent().at(-1).regions;
  }

  it('the line after the missiles is about them too', async () => {
    // 5 December, 06:07, word for word.
    expect(await regionsOfSecond("Перша хвиля:\n❗️ до 10 груп КР Х-101 повз Новий Буг, Миколаївщина.\nДалі вектор Вознесенськ.\n\nДруга хвиля:\n❗️ 8 груп КР повз Горішні Плавні.\nДалі Кам'янський район Дніпропетровщини."))
      .toEqual(expect.arrayContaining(['o:миколаївська', 'o:дніпропетровська']));
  });

  it('and so is the one before them', async () => {
    expect(await regionsOfSecond('Перша хвиля:\n❗️ 4 групи далі у напрямку Умані.\n\nДруга хвиля:\n❗️ До 7 груп КР повз Кременчук.'))
      .toEqual(expect.arrayContaining(['c:умань', 'c:кременчук']));
  });

  it('but not a line about another weapon', async () => {
    const regions = await regionsOfSecond('КР на Черкаси.\nШахеди на Суми.\nТакож Конотоп.');
    expect(regions).toContain('c:черкаси');
    expect(regions).not.toContain('c:суми');
    expect(regions).not.toContain('c:конотоп');
  });
});

/**
 * A channel read late, after an outage or a restart, can deliver a stand-down
 * after a warning that was written later than it.
 */
describe('a stand-down ends only what is older than it', () => {
  const BALLISTIC_OVER = '📢 Відбій загрози застосування балістичного озброєння.';
  const MIG_OVER = '📢 Відбій загрози МіГ-31К';
  const takeoffs = (id, min) => ({
    threats: [{ id, type: 'mig31k', advisory: true, updatedAt: new Date(T0 + min * MIN).toISOString() }],
    missing: [],
  });

  /** `posts` written at their minute, all read together at minute 8. */
  async function late(options = {}) {
    const onBallistic = options.attack ? vi.fn() : null;
    const box = { snapshot: { threats: [], missing: [] } };
    const h = await running({
      getSnapshot: async () => box.snapshot,
      ...(onBallistic ? { onBallistic } : {}),
    });
    return { ...h, box, onBallistic };
  }
  const overs = (h) => h.kinds().filter((kind) => kind.endsWith('_over'));

  it.each([
    ['a new threat', '🟣 Загроза балістики з Брянська.', []],
    ['a launch', 'Пуск балістики на Київ!', [T0 + 6 * MIN]],
  ])('is not said over %s written after it, and leaves that in the air', async (_, newer, inTheAir) => {
    const h = await late();
    await h.post(1, THREAT, '@kpszsu');
    await h.post(6, newer);
    h.addPost(5, BALLISTIC_OVER, '@kpszsu');
    await h.at(8);
    expect(overs(h)).toEqual([]);
    expect(h.watcher.recent().map((event) => event.at)).toEqual(inTheAir);
    // Still open: a stand-down written after the newer one does end it.
    await h.post(9, BALLISTIC_OVER, '@kpszsu');
    expect(overs(h)).toEqual(['ballistic_over']);
    expect(h.watcher.recent()).toEqual([]);
  });

  it('gives the same end as when it is read first', async () => {
    const h = await late();
    await h.post(1, THREAT, '@kpszsu');
    await h.post(5, BALLISTIC_OVER, '@kpszsu');
    await h.post(6, 'Пуск балістики на Київ!');
    expect(h.watcher.recent().map((event) => event.at)).toEqual([T0 + 6 * MIN]);
    await h.post(9, BALLISTIC_OVER, '@kpszsu');
    expect(overs(h)).toEqual(['ballistic_over', 'ballistic_over']);
  });

  it('leaves its channel no voice for the threat', async () => {
    const h = await late();
    await h.post(1, THREAT, '@war_monitor');
    await h.post(6, THREAT, '@monitorwarr');
    h.addPost(5, BALLISTIC_OVER, '@war_monitor');
    await h.at(8);
    // @monitorwarr alone stands by it now, so its word is enough.
    await h.post(9, BALLISTIC_OVER, '@monitorwarr');
    expect(overs(h)).toEqual(['ballistic_over']);
  });

  it('is still handed to the attack, with the time it was written', async () => {
    const h = await late({ attack: true });
    await h.post(1, THREAT, '@kpszsu');
    await h.post(6, 'Пуск балістики на Київ!');
    h.addPost(5, BALLISTIC_OVER, '@kpszsu');
    await h.at(8);
    expect(h.onBallistic.mock.calls.at(-1)[0]).toMatchObject({ kind: 'ballistic_over', at: T0 + 5 * MIN });
    expect(h.watcher.recent().map((event) => event.kind)).toEqual(['ballistic_launch']);
  });

  it('is not handed on from a channel that could end nothing', async () => {
    const h = await late({ attack: true });
    await h.post(1, THREAT, '@monitorwarr');
    await h.post(6, THREAT, '@monitorwarr');
    h.addPost(5, BALLISTIC_OVER, '@war_monitor');
    await h.at(8);
    // The attack would take it as calling off every post written before it.
    expect(h.onBallistic.mock.calls.map(([post]) => post.kind)).not.toContain('ballistic_over');
  });

  it('is handed on from any channel when no channel raised what Kontur saw', async () => {
    const onBallistic = vi.fn();
    const h = await running({ onBallistic, ballisticRunning: () => true });
    await h.post(1, BALLISTIC_OVER, '@war_monitor');
    expect(onBallistic.mock.calls.map(([post]) => post.kind)).toEqual(['ballistic_over']);
  });

  it('of a MiG-31K is not said over a take-off post written after it', async () => {
    const h = await late();
    await h.post(1, 'Зліт МіГ-31К!', '@kpszsu');
    await h.post(6, 'МіГ-31К в повітрі!', '@monitorwarr');
    h.addPost(5, MIG_OVER, '@kpszsu');
    await h.at(8);
    expect(overs(h)).toEqual([]);
    expect(h.watcher.recent().map((event) => event.kind)).toEqual(['mig31k_takeoff']);
  });

  it.each([
    ['the take-off read first', true],
    ['the stand-down read first', false],
  ])('of a MiG-31K leaves Kontur\'s newer take-off standing, %s', async (_, takeoffFirst) => {
    const h = await late();
    await h.post(1, 'Зліт МіГ-31К!', '@kpszsu');
    const list = async () => { h.box.snapshot = takeoffs('m1', 6); await h.at(6); };
    const stand = async () => { h.addPost(5, MIG_OVER, '@kpszsu'); await h.at(takeoffFirst ? 8 : 5.5); };
    for (const step of takeoffFirst ? [list, stand] : [stand, list]) await step();
    expect(h.watcher.recent().map((event) => event.kind)).toEqual(['mig31k_takeoff']);
    await h.post(9, MIG_OVER, '@kpszsu');
    expect(h.watcher.recent()).toEqual([]);
  });

  it('of a MiG-31K is not said over a take-off only Kontur listed, also after a restart', async () => {
    const h = await late();
    await h.at(1);
    h.box.snapshot = takeoffs('m1', 6);
    await h.at(6);
    const next = run({ initialState: JSON.parse(JSON.stringify(h.states.at(-1))) });
    next.addPost(5, MIG_OVER, '@kpszsu');
    await next.at(8);
    expect(overs(next)).toEqual([]);
    expect(overs(h)).toEqual([]);
    await next.post(9, MIG_OVER, '@kpszsu');
    expect(overs(next)).toEqual(['mig31k_over']);
  });

  it('keeps the time a warning was written over a restart, not the time it was read', async () => {
    const h = await late();
    h.addPost(1, THREAT, '@kpszsu');
    await h.at(4);
    const next = run({ initialState: JSON.parse(JSON.stringify(h.states.at(-1))) });
    next.addPost(2, BALLISTIC_OVER, '@kpszsu');
    await next.at(5);
    expect(overs(next)).toEqual(['ballistic_over']);
  });

  it('remembers it over a restart, and loads a state saved without it', async () => {
    const h = await late();
    await h.post(1, THREAT, '@kpszsu');
    await h.post(6, 'Пуск балістики на Київ!');
    const saved = JSON.parse(JSON.stringify(h.states.at(-1)));

    const restart = async (state) => {
      const next = run({ initialState: state });
      next.addPost(5, BALLISTIC_OVER, '@kpszsu');
      await next.at(8);
      return next;
    };
    expect(overs(await restart(saved))).toEqual([]);

    for (const entry of Object.values(saved.open)) delete entry.newsAt;
    await expect(restart(saved)).resolves.toBeDefined();
  });
});
