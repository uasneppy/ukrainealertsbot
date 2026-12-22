/**
 * In a busy group an answer has to land where it was asked and show which
 * question it answers. In a forum the bot used to answer into «General»; with
 * three people asking at once nobody could tell whose map was whose.
 */
import { describe, it, expect, vi } from 'vitest';

import { replyOptions, replyingTo, isWelcomeMoment, formatWelcome, addressedTo } from '../neptun/groupReplies.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const group = { id: -100, type: 'supergroup' };

describe('replyOptions', () => {
  it('attaches the answer to the question in a group', () => {
    expect(replyOptions({ chat: group, message_id: 7 })).toEqual({
      reply_parameters: { message_id: 7, allow_sending_without_reply: true },
    });
  });

  it('stays in the topic it was asked in', () => {
    expect(replyOptions({ chat: { ...group, is_forum: true }, message_id: 7, message_thread_id: 42, is_topic_message: true }))
      .toMatchObject({ message_thread_id: 42 });
  });

  it('a thread id without a topic is a reply chain, not somewhere to post', () => {
    expect(replyOptions({ chat: group, message_id: 7, message_thread_id: 5 })).not.toHaveProperty('message_thread_id');
  });

  it('a private chat is one conversation already', () => {
    expect(replyOptions({ chat: { id: 1, type: 'private' }, message_id: 7 })).toEqual({});
    expect(replyOptions(null)).toEqual({});
  });
});

describe('replyingTo', () => {
  const makeBot = () => ({
    sendMessage: vi.fn(async () => ({ message_id: 1 })),
    sendPhoto: vi.fn(async () => ({ message_id: 2 })),
    sendChatAction: vi.fn(async () => true),
  });
  const msg = { chat: { ...group, is_forum: true }, message_id: 7, message_thread_id: 42, is_topic_message: true };

  it('adds the reply to every way of answering and keeps the options given', async () => {
    const bot = makeBot();
    const out = replyingTo(bot, msg);
    await out.sendMessage(-100, 'x', { parse_mode: 'HTML' });
    await out.sendPhoto(-100, Buffer.from('p'), { caption: 'c' });
    await out.sendChatAction(-100, 'typing');
    const reply = { message_thread_id: 42, reply_parameters: { message_id: 7, allow_sending_without_reply: true } };
    expect(bot.sendMessage).toHaveBeenCalledWith(-100, 'x', { ...reply, parse_mode: 'HTML' });
    expect(bot.sendPhoto).toHaveBeenCalledWith(-100, expect.any(Buffer), { ...reply, caption: 'c' });
    expect(bot.sendChatAction).toHaveBeenCalledWith(-100, 'typing', { message_thread_id: 42 });
  });

  it('hands a failure on to whoever asked for the send', async () => {
    const bot = makeBot();
    bot.sendMessage.mockRejectedValue(new Error('429'));
    await expect(replyingTo(bot, msg).sendMessage(-100, 'x')).rejects.toThrow('429');
  });
});

describe('a command in a group with several bots', () => {
  it('is ours unless it names another bot', () => {
    expect(addressedTo('/status', 'neptun_bot')).toBe(true);
    expect(addressedTo('/map@Neptun_Bot київ', 'neptun_bot')).toBe(true);
    expect(addressedTo('/help@other_bot', 'neptun_bot')).toBe(false);
    expect(addressedTo('/subscribe київ @other_bot', 'neptun_bot')).toBe(true);
    // Our own name not learnt yet: answering twice beats not answering.
    expect(addressedTo('/help@other_bot', null)).toBe(true);
  });
});

describe('being added to a group', () => {
  const update = (from, to, chat = group, extra = {}) => ({ chat, old_chat_member: { status: from }, new_chat_member: { status: to, ...extra } });

  it('says hello once it can speak there', () => {
    expect(isWelcomeMoment(update('left', 'member'))).toBe(true);
    expect(isWelcomeMoment(update('kicked', 'administrator'))).toBe(true);
  });

  it('is quiet about everything else that happens to its membership', () => {
    expect(isWelcomeMoment(update('member', 'administrator'))).toBe(false);
    expect(isWelcomeMoment(update('administrator', 'member'))).toBe(false);
    expect(isWelcomeMoment(update('member', 'kicked'))).toBe(false);
    expect(isWelcomeMoment(update('left', 'restricted', group, { can_send_messages: false }))).toBe(false);
    expect(isWelcomeMoment(update('left', 'member', { id: 1, type: 'private' }))).toBe(false);
    expect(isWelcomeMoment(update('left', 'administrator', { id: -5, type: 'channel' }))).toBe(false);
    expect(isWelcomeMoment(null)).toBe(false);
  });

  it('says what to do first, what anyone can ask, and what it is not', () => {
    const text = stripHtml(formatWelcome({ canReadAll: true, note: 'не офіційна' }));
    expect(text).toContain('/subscribe київ');
    expect(text).toContain('/subscribe україна');
    expect(text).toContain('що летить');
    expect(text).toContain('підліт київ');
    expect(text).toContain('/settings');
    expect(text).toContain('не офіційна');
    expect(text.length).toBeLessThan(900);
  });

  it('offers only commands where ordinary messages never reach it', () => {
    const text = stripHtml(formatWelcome({ canReadAll: false, note: '' }));
    expect(text).toContain('/eta київ');
    expect(text).not.toContain('• «що летить»');
    expect(text).toMatch(/адміністратор/u);
  });
});
