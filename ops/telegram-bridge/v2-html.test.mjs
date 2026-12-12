import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clean, keyboard, progress, render, short, splitHtml, telegramText } from './v2/html-cards.mjs';
import { escapeHtml } from './format.mjs';

test('technical glob and multiplication stay exact, Markdown decoration and mentions stay out', () => {
  const proof = 'node --test checks/*.test.mjs · 3*4';
  const html = render({ title: '**Тест**', lead: 'Готово', proof: [proof, '@fixture_bot'] });
  assert.doesNotMatch(html, /\*|@fixture_bot/);
  assert.match(html, /<b>Тест<\/b>/);
  assert.ok(telegramText(html).includes(proof));
  assert.equal(telegramText('&amp;lt;'), '&lt;');
});

test('source is DATA_ONLY, entities and complete graphemes survive chunking', () => {
  const source = '️🤝🏾👩‍🚀e\u0301🇷🇺<&>\'"\n'.repeat(500) + '\ud800';
  for (const details of [false, true]) {
    for (const limit of [64, 4096]) {
      const chunks = [...splitHtml(source, { details, limit })];
      assert.ok(chunks.length > 1);
      let body = '';
      for (const chunk of chunks) {
        assert.ok(chunk.isWellFormed() && chunk.length <= limit);
        if (details) assert.match(chunk, /^<blockquote expandable>[^<>]+<\/blockquote>$/);
        const text = chunk.replace(/<[^>]+>/g, '');
        assert.doesNotMatch(text, /[<>]|&(?!amp;|lt;|gt;|quot;|#39;)|^(?:🏾|‍|🚀|\u0301|🇺)/u);
        body += text;
      }
      assert.equal(body, escapeHtml(source.toWellFormed()));
    }
  }
  assert.deepEqual([...splitHtml('')], []);
  assert.throws(() => [...splitHtml('a', { limit: 8, details: true })]);
  assert.equal([...splitHtml('е' + '\u0301'.repeat(5000))].join('').length, 5001);
});

test('header and decision survive a proof flood, timestamps and bars are honest', () => {
  assert.equal(progress(1, 2), '▰▰▰▰▱▱▱▱  1/2');
  for (const a of [[0, 0], [2, 1], [null, 1]]) assert.equal(progress(...a), 'нет данных');
  assert.equal(short('А👨‍👩‍👧‍👦Б', 4), 'А…');
  const hostile = '<i>*Заголовок*</i>\u202e\u0000\n\x1b[31m&'.repeat(1000);
  const view = render({ title: hostile, lead: hostile, lines: Array(40).fill(hostile),
    clock: { at: Date.UTC(2030, 1, 2, 3, 4), label: 'Автовыбор' }, status: '🛑 Стоп',
    proof: [hostile, '&'.repeat(9999)] });
  assert.ok(view.length <= 4096);
  assert.match(view, /^<b>Заголовок &amp;/);
  assert.match(view, /<tg-time unix="\d+" format="r">03:04 UTC<\/tg-time>/);
  assert.match(view, /<b>🛑 Стоп<\/b>\n<blockquote expandable>[^<>]+…<\/blockquote>$/);
  assert.doesNotMatch(view, /<i>|\*|\x1b|\u202e|\x00|&(?!amp;)/);
  assert.equal(clean('token=example https://invalid.example?q=123'), '[скрыто] [скрыто]');
  const rows = [[{ label: 'Принять', style: 'success', action: 'internal' }]];
  const { inline_keyboard: [[button]] } = keyboard(rows, 'a'.repeat(22));
  assert.deepEqual(button, { text: 'Принять', style: 'success', callback_data: 'v2.' + 'a'.repeat(22) + '.0' });
  assert.throws(() => keyboard(rows, 'а'.repeat(40)));
});
