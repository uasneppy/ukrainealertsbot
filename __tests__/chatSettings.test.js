/**
 * Settings persist beside subscriptions for the same reason: one silently
 * reset on redeploy is a chat that muted ballistics and gets them at 3 a.m.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import {
  NOTIFY_CATEGORIES,
  isNotifyCategory,
  loadChatSettings,
  flushChatSettings,
  getChatSettings,
  setChatSetting,
  toggleChatSetting,
  formatSettingsMessage,
  getChatSettingsFile,
  __resetChatSettings,
  getChatThread,
  setChatThread,
  migrateChatSettings,
  CHAT_MODES,
  DEFAULT_CHAT_MODE,
  getChatMode,
  setChatMode,
} from '../neptun/chatSettings.js';
import { stripHtml } from '../neptun/telegramFormat.js';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-settings-'));
  process.env.CHAT_SETTINGS_FILE = path.join(dir, 'chatSettings.json');
  __resetChatSettings();
});

afterEach(async () => {
  await flushChatSettings();
  await fs.rm(dir, { recursive: true, force: true });
  delete process.env.CHAT_SETTINGS_FILE;
});

describe('chat settings', () => {
  it('defaults every category to on, except the ones a chat has to ask for', () => {
    const settings = getChatSettings(42);
    for (const { key, defaultOff } of NOTIFY_CATEGORIES) expect(settings[key]).toBe(!defaultOff);
  });

  // A drone push for every Shahed near a city is noise most chats would mute
  // the whole bot over; it exists for the ones that ask.
  it('keeps drone pushes off until a chat switches them on, and remembers that', async () => {
    expect(getChatSettings(42).drones).toBe(false);
    expect(toggleChatSetting(42, 'drones')).toMatchObject({ drones: true, alert: true });
    await flushChatSettings();
    const stored = JSON.parse(await fs.readFile(getChatSettingsFile(), 'utf8'));
    expect(stored.chats['42']).toEqual({ drones: true });

    __resetChatSettings();
    await loadChatSettings();
    expect(getChatSettings(42).drones).toBe(true);

    expect(toggleChatSetting(42, 'drones')).toMatchObject({ drones: false });
    await flushChatSettings();
    const after = JSON.parse(await fs.readFile(getChatSettingsFile(), 'utf8'));
    expect(after.chats['42']).toBeUndefined();
  });

  it('toggles and persists only the overrides', async () => {
    expect(toggleChatSetting(42, 'kalibr')).toMatchObject({ kalibr: false, alert: true });
    await flushChatSettings();

    const stored = JSON.parse(await fs.readFile(getChatSettingsFile(), 'utf8'));
    expect(stored.chats['42']).toEqual({ kalibr: false });

    expect(toggleChatSetting(42, 'kalibr')).toMatchObject({ kalibr: true });
    await flushChatSettings();
    const after = JSON.parse(await fs.readFile(getChatSettingsFile(), 'utf8'));
    expect(after.chats['42']).toBeUndefined();
  });

  it('rejects unknown keys instead of storing them', () => {
    expect(setChatSetting(42, 'nonsense', false)).toBeNull();
    expect(toggleChatSetting(42, '')).toBeNull();
    expect(isNotifyCategory('alert')).toBe(true);
    expect(isNotifyCategory('nonsense')).toBe(false);
  });

  it('survives a reload', async () => {
    setChatSetting(7, 'uav', false);
    setChatSetting(7, 'strategic', false);
    await flushChatSettings();

    __resetChatSettings();
    await loadChatSettings();

    expect(getChatSettings(7)).toMatchObject({ uav: false, strategic: false, alert: true });
  });

  it('starts empty on a corrupt file rather than failing to boot', async () => {
    await fs.writeFile(getChatSettingsFile(), '{ not json', 'utf8');
    await expect(loadChatSettings()).resolves.toBeUndefined();
    expect(getChatSettings(1).alert).toBe(true);
  });

  it('drops unknown or non-false values on load', async () => {
    await fs.writeFile(getChatSettingsFile(), JSON.stringify({
      version: 1, chats: { 9: { alert: 'no', bogus: false, uav: false } },
    }), 'utf8');
    await loadChatSettings();
    expect(getChatSettings(9)).toMatchObject({ alert: true, uav: false });
  });
});

describe('chat mode', () => {
  it('promises «Максимальний» only what is still sent', () => {
    expect(CHAT_MODES.find((m) => m.key === 'max').hint).toBe('те саме й цілі на курсі, що ще далеко');
  });

  it('is standard unless the chat chose otherwise', () => {
    expect(DEFAULT_CHAT_MODE).toBe('standard');
    expect(CHAT_MODES.map((m) => m.key)).toEqual(['calm', 'standard', 'max']);
    expect(getChatMode(5)).toBe('standard');
  });

  it('is stored as an override, survives a reload, and the default is not stored', async () => {
    expect(setChatMode(5, 'max')).toBe('max');
    setChatSetting(5, 'uav', false);
    await flushChatSettings();
    const stored = JSON.parse(await fs.readFile(getChatSettingsFile(), 'utf8'));
    expect(stored.modes).toEqual({ 5: 'max' });

    __resetChatSettings();
    await loadChatSettings();
    expect(getChatMode(5)).toBe('max');
    expect(getChatSettings(5).uav).toBe(false);

    setChatMode(5, 'standard');
    await flushChatSettings();
    const after = JSON.parse(await fs.readFile(getChatSettingsFile(), 'utf8'));
    expect(after.modes).toEqual({});
  });

  it('rejects an unknown mode and ignores one in the file', async () => {
    expect(setChatMode(5, 'loud')).toBeNull();
    expect(getChatMode(5)).toBe('standard');
    await fs.writeFile(getChatSettingsFile(), JSON.stringify({ version: 1, chats: {}, modes: { 9: 'loud', 8: 'calm' } }), 'utf8');
    await loadChatSettings();
    expect(getChatMode(9)).toBe('standard');
    expect(getChatMode(8)).toBe('calm');
  });

  it('follows a group to its supergroup id', () => {
    setChatMode(-1, 'calm');
    migrateChatSettings(-1, -1001);
    expect(getChatMode(-1001)).toBe('calm');
    expect(getChatMode(-1)).toBe('standard');
  });
});

describe('formatSettingsMessage', () => {
  it('names the mode in use and what it means', () => {
    const text = stripHtml(formatSettingsMessage(getChatSettings(1), { mode: 'calm' }));
    expect(text).toContain('Режим: спокійний');
    expect(stripHtml(formatSettingsMessage(getChatSettings(1)))).toContain('Режим: стандартний');
  });

  it('lists every category with its state', () => {
    const text = stripHtml(formatSettingsMessage({ ...getChatSettings(1), kalibr: false }));
    expect(text).toContain('✅ 🔴 Тривога / відбій');
    expect(text).toContain('🔕 🚢 «Калібри»');
    expect(text).not.toContain('адміністратори');
  });

  it('tells a group who may change it', () => {
    expect(stripHtml(formatSettingsMessage(getChatSettings(1), { isGroup: true }))).toContain('адміністратори');
  });
});

describe('forum topics and group migration', () => {
  it('remembers the topic a chat subscribed from, across a restart', async () => {
    setChatThread(-100, 7);
    expect(getChatThread(-100)).toBe(7);
    await flushChatSettings();
    __resetChatSettings();
    await loadChatSettings();
    expect(getChatThread(-100)).toBe(7);
    setChatThread(-100, null);
    expect(getChatThread(-100)).toBeNull();
  });

  it('ignores a topic id that is not a positive integer', () => {
    setChatThread(-100, 0);
    setChatThread(-101, 'x');
    expect(getChatThread(-100)).toBeNull();
    expect(getChatThread(-101)).toBeNull();
  });

  it('moves settings to the new supergroup id', () => {
    setChatSetting(-1, 'uav', false);
    migrateChatSettings(-1, -1001);
    expect(getChatSettings(-1001).uav).toBe(false);
    expect(getChatSettings(-1).uav).toBe(true);
  });

  it('keeps launch counts quiet at night by default', () => {
    expect(isNotifyCategory('nightSilent')).toBe(true);
    expect(getChatSettings(1).nightSilent).toBe(true);
  });
});
