// What operators set and what people read has to follow the code: a setting
// left out of compose silently does nothing inside the container, and a word
// about a source the bot no longer reads tells people the wrong thing.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseAst } from 'vite';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const modulesIn = (dir) => readdirSync(new URL(`../${dir}`, import.meta.url))
  .filter((name) => name.endsWith('.js'))
  .map((name) => `${dir}/${name}`);
const SOURCES = [
  'bot.js', 'aiAnalysis.js', 'telegramSender.js', 'channelMessages.js', 'fetchWithTimeout.js',
  ...modulesIn('neptun'), ...modulesIn('sources'),
];

/** Read once more only to tell an operator that they do nothing now. */
const GONE = ['EXTRA_CHANNELS', 'EXTRA_CHANNELS_POLL_MS', 'NEPTUN_GEO_DIR'];
/** Set by the tests and the image to say what kind of run this is; not a setting. */
const NOT_A_SETTING = ['NODE_ENV'];

const settings = () => {
  const names = new Set();
  for (const file of SOURCES) {
    for (const match of read(file).matchAll(/\b(?:env\.|numEnv\(')([A-Z][A-Z0-9_]*)/g)) names.add(match[1]);
  }
  return [...names].filter((name) => !GONE.includes(name) && !NOT_A_SETTING.includes(name)).sort();
};

// A compose file that passes an empty value replaces what the image set.
const setByImage = [...read('Dockerfile').matchAll(/^(?:ENV)?\s+([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);

const listedInEnvExample = (name) => new RegExp(`^(?:# )?${name}=`, 'm').test(read('.env.example'));
const listedInCompose = (file, name) => new RegExp(`^\\s+- ${name}=`, 'm').test(read(file));

describe('settings', () => {
  it('every setting the code reads is in .env.example and both compose files', () => {
    const names = settings();
    expect(names).toContain('KONTUR_API_KEY');
    expect(names).toContain('BALLISTIC_WAVE_GAP_MS');
    const missing = {
      '.env.example': names.filter((name) => !listedInEnvExample(name)),
      'docker-compose.yml': names.filter((name) => !setByImage.includes(name) && !listedInCompose('docker-compose.yml', name)),
      'casaos/docker-compose.yml': names.filter((name) => !setByImage.includes(name) && !listedInCompose('casaos/docker-compose.yml', name)),
    };
    expect(missing).toEqual({ '.env.example': [], 'docker-compose.yml': [], 'casaos/docker-compose.yml': [] });
  });

  it('a setting that is gone is offered nowhere', () => {
    for (const file of ['.env.example', 'docker-compose.yml', 'casaos/docker-compose.yml', 'README.md', 'docs/INSTALL-CasaOS.md']) {
      expect({ file, gone: GONE.filter((name) => read(file).includes(name)) }).toEqual({ file, gone: [] });
    }
  });

  it('keeps nothing for the boundaries, which ship with the bot', () => {
    for (const file of ['docker-compose.yml', 'casaos/docker-compose.yml', 'README.md', 'docs/INSTALL-CasaOS.md', 'replit.md']) {
      expect({ file, mentions: /geo-cache|neptun\/geo\b|ukrainealerts-geo/.test(read(file)) }).toEqual({ file, mentions: false });
    }
  });
});

/** Every string and template literal of a module, import paths left out. */
function literals(code) {
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string') found.push(node.value);
    else if (node.type === 'TemplateElement') found.push(node.value.cooked ?? node.value.raw);
    else {
      for (const [key, value] of Object.entries(node)) {
        // An import path names a directory, which nobody is shown.
        if (key !== 'source') walk(value);
      }
    }
  };
  walk(parseAst(code));
  return found;
}

describe('words', () => {
  it('no text a person sees names NEPTUN', () => {
    const named = SOURCES.flatMap((file) => literals(read(file))
      .filter((text) => /neptun|нептун/i.test(text))
      .map((text) => `${file}: ${text}`));
    expect(named).toEqual([]);
  });
});
