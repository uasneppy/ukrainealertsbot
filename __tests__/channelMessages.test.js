/**
 * Tests channelMessages.js module.
 * Verifies HTML parsing, formatting, and fetching behaviors.
 * Run with `npm test`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
  cleanMessageText,
  extractDatedMessages,
  extractMessageContents,
  fetchChannelFeed,
  fetchLatestChannelMessages,
  formatChannelMessages,
} from '../channelMessages.js';

describe('channelMessages utilities', () => {
  const sampleHtml = `
    <div class="tgme_widget_message_text js-message_text">
      Перший рядок<br>другий рядок &amp; більше деталей
      <a href="https://example.com">лінк</a>
    </div>
    <div class="tgme_widget_message_text js-message_text">
      <p>Третє повідомлення&nbsp;з <strong>жирним</strong> текстом</p>
      <ul><li>пункт 1</li><li>пункт 2</li></ul>
    </div>
  `;

  beforeEach(() => {
    // Ensure regex state is reset between tests
    extractMessageContents('', 1);
  });

  describe('cleanMessageText', () => {
    it('converts HTML fragments into clean readable text', () => {
      const html = '<p>Тест<br>рядок &amp; дані</p>';
      expect(cleanMessageText(html)).toBe('Тест\nрядок & дані');
    });

    it('throws when provided value is not a string', () => {
      expect(() => cleanMessageText(null)).toThrow('rawHtml must be a string');
    });

    it('survives numeric entities outside the Unicode range', () => {
      // Scraped, untrusted HTML: fromCodePoint throws past 0x10FFFF, and one
      // malformed entity must not take down the whole channel fetch.
      expect(cleanMessageText('до &#1114112; після')).toBe('до &#1114112; після');
      expect(cleanMessageText('до &#x110000; після')).toBe('до &#x110000; після');
      expect(cleanMessageText('ок: &#x1F680;')).toBe('ок: 🚀');
    });
  });

  describe('extractMessageContents', () => {
    it('extracts up to the requested number of messages', () => {
      const result = extractMessageContents(sampleHtml, 1);
      expect(result).toEqual(['Третє повідомлення з жирним текстом\n• пункт 1\n• пункт 2']);
    });

    it('returns multiple cleaned messages respecting the limit', () => {
      const result = extractMessageContents(sampleHtml, 5);
      expect(result).toEqual([
        'Третє повідомлення з жирним текстом\n• пункт 1\n• пункт 2',
        'Перший рядок\nдругий рядок & більше деталей лінк',
      ]);
    });

    it('returns the latest messages when limit is lower than total entries', () => {
      const extraHtml = `
        ${sampleHtml}
        <div class="tgme_widget_message_text js-message_text">Фінальне</div>
      `;
      const result = extractMessageContents(extraHtml, 2);
      expect(result).toEqual([
        'Фінальне',
        'Третє повідомлення з жирним текстом\n• пункт 1\n• пункт 2',
      ]);
    });

    it('throws when html is not a string', () => {
      expect(() => extractMessageContents(undefined, 2)).toThrow('html must be a string');
    });
  });

  describe('a reply', () => {
    // The quoted post stands before the answer, in a block of the same family.
    const post = (number, body) => `
      <div class="tgme_widget_message_wrap js-widget_message_wrap">
        <div class="tgme_widget_message" data-post="kpszsu/${number}">
          ${body}
          <time datetime="2026-12-26T00:0${number}:00+00:00">00:00</time>
        </div>
      </div>`;
    const quoted = `
      <a class="tgme_widget_message_reply" href="https://t.me/kpszsu/1">
        <div class="tgme_widget_message_text js-message_reply_text" dir="auto">☄️ Загроза застосування балістичного озброєння</div>
      </a>`;
    const page = post(2, `${quoted}
        <div class="tgme_widget_message_text js-message_text" dir="auto">📢 Відбій загрози застосування балістичного озброєння.</div>`)
      + post(3, `${quoted}<a class="tgme_widget_message_photo_wrap"></a>`);

    it('reads a reply by its own text', () => {
      const own = '📢 Відбій загрози застосування балістичного озброєння.';
      expect(extractDatedMessages(page).map((m) => [m.id, m.text])).toEqual([['kpszsu/2', own]]);
      expect(extractMessageContents(page, 10)).toEqual([own]);
    });
  });

  describe('fetchChannelFeed', () => {
    const answer = (html) => ({ ok: true, status: 200, text: async () => html });
    // As t.me answers `?after=` when nothing is newer.
    const nothingNewer = `<div class="tgme_widget_message_wrap js-widget_message_wrap">
      <div class="tgme_widget_message_centered"><div class="tme_no_messages_found">No posts found</div></div></div>`;
    const posts = (count, body) => Array.from({ length: count }, (_, index) => `
      <div class="tgme_widget_message_wrap js-widget_message_wrap">
        <div class="tgme_widget_message" data-post="kpszsu/${index + 1}">${body}</div>
      </div>`).join('');
    const photo = '<a class="tgme_widget_message_photo_wrap"></a>';
    const read = (html, options = {}) =>
      fetchChannelFeed('kpszsu', { ...options, fetchFn: vi.fn().mockResolvedValue(answer(html)) });

    it('reads a page that says it has no posts as nothing new, without a warning', async () => {
      const warn = vi.spyOn(console, 'warn');
      await expect(read(nothingNewer)).resolves.toEqual([]);
      await expect(read(nothingNewer, { after: 107900 })).resolves.toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('reads a few posts without text as nothing new', async () => {
      const warn = vi.spyOn(console, 'warn');
      await expect(read(posts(4, photo))).resolves.toEqual([]);
      await expect(read(posts(4, photo), { after: 1 })).resolves.toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('refuses a page with neither a post nor the «no posts» marker', async () => {
      // What a channel with its preview switched off redirects to.
      for (const html of ['<html><body><div class="tgme_page">@kpszsu</div></body></html>', '']) {
        await expect(read(html)).rejects.toMatchObject({ name: 'SourceError', status: 200 });
        await expect(read(html, { after: 5 })).rejects.toThrow('not a channel page');
      }
    });

    it('refuses five or more posts of which not one has readable text', async () => {
      const renamed = '<div class="tgme_widget_message_body">Київ: БпЛА</div>';
      await expect(read(posts(5, renamed))).rejects.toThrow('no readable text');
      await expect(read(posts(5, renamed), { after: 1 })).rejects.toThrow('no readable text');
    });

    describe('five posts without text after the last one read', () => {
      const renamed = '<div class="tgme_widget_message_body">Київ: БпЛА</div>';
      const text = '<div class="tgme_widget_message_text js-message_text" dir="auto">Київ: БпЛА</div>';
      const pages = (after, whole) => vi.fn()
        .mockResolvedValueOnce(answer(after)).mockResolvedValueOnce(answer(whole));

      it('are a run of photos when the whole page still has text', async () => {
        const fetchFn = pages(posts(5, photo), posts(3, text));
        await expect(fetchChannelFeed('kpszsu', { fetchFn, after: 3 })).resolves.toEqual([]);
        expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
          'https://t.me/s/kpszsu?after=3', 'https://t.me/s/kpszsu',
        ]);
      });

      it('give the newer posts the whole page has text for', async () => {
        const fetchFn = pages(posts(5, photo), posts(9, text));
        const read = await fetchChannelFeed('kpszsu', { fetchFn, after: 7 });
        expect(read.map((post) => post.id)).toEqual(['kpszsu/8', 'kpszsu/9']);
      });

      it('are an error when the whole page is unreadable too', async () => {
        const fetchFn = pages(posts(5, renamed), posts(20, renamed));
        await expect(fetchChannelFeed('kpszsu', { fetchFn, after: 3 })).rejects.toThrow('no readable text');
        expect(fetchFn).toHaveBeenCalledTimes(2);
      });

      it('cost no second request otherwise', async () => {
        for (const html of [posts(4, photo), nothingNewer, posts(2, text)]) {
          const fetchFn = vi.fn().mockResolvedValue(answer(html));
          await fetchChannelFeed('kpszsu', { fetchFn, after: 1 });
          expect(fetchFn).toHaveBeenCalledTimes(1);
        }
      });
    });

    it('asks for the whole page, or for what follows a post', async () => {
      const mockFetch = vi.fn().mockResolvedValue(answer(nothingNewer));
      await fetchChannelFeed('@kpszsu', { fetchFn: mockFetch });
      await fetchChannelFeed('@kpszsu', { fetchFn: mockFetch, after: 107900 });
      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
        'https://t.me/s/kpszsu',
        'https://t.me/s/kpszsu?after=107900',
      ]);
    });

    it('refuses with the status and the wait that was asked for', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false, status: 429, headers: new Headers({ 'retry-after': '37' }), text: async () => '',
      });
      await expect(fetchChannelFeed('kpszsu', { fetchFn: mockFetch })).rejects.toMatchObject({
        name: 'SourceError', status: 429, retryAfterMs: 37_000,
      });
    });
  });

  describe('fetchLatestChannelMessages', () => {
    it('fetches and parses channel messages via provided fetch implementation', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: async () => sampleHtml,
      });

      const messages = await fetchLatestChannelMessages({ limit: 2, fetchFn: mockFetch, url: 'https://example.com' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      expect(messages).toHaveLength(2);
    });

    it('aborts the request once the timeout elapses', async () => {
      // Never-settling fetch that only rejects when its signal fires — the
      // exact shape of a half-open connection to t.me.
      const mockFetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }));

      await expect(
        fetchLatestChannelMessages({ fetchFn: mockFetch, url: 'https://example.com', timeoutMs: 20 })
      ).rejects.toThrow('timed out after 20 ms');
    });

    it('fails when fetch returns a non-ok response', async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => '' });

      await expect(
        fetchLatestChannelMessages({ fetchFn: mockFetch })
      ).rejects.toThrow('Failed to load channel feed (status 500)');
    });

    it('validates custom fetch implementations', async () => {
      await expect(fetchLatestChannelMessages({ fetchFn: null })).rejects.toThrow('fetchFn must be a function');
    });
  });

  describe('formatChannelMessages', () => {
    it('formats an empty set into a friendly message', () => {
      expect(formatChannelMessages([], '@custom')).toBe('Немає нових повідомлень з каналу @custom.');
    });

    it('enumerates provided messages in order', () => {
      const result = formatChannelMessages(['Перше', 'Друге <b>']);
      // Telegram HTML: numbered bold, post text italic, third-party text escaped.
      expect(result).toBe('📢 <b>Останні повідомлення з каналу @kpszsu</b>\n\n<b>1.</b> <i>Перше</i>\n\n<b>2.</b> <i>Друге &lt;b&gt;</i>');
    });

    it('throws when messages is not an array', () => {
      expect(() => formatChannelMessages(null)).toThrow('messages must be an array');
    });
  });
});
