import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { loadConfig } from './config.mjs';
import { parseAgyQuestionScreen } from './herdr-quiz-parser.mjs';
import { createHerdrQuizRelay } from './herdr-quiz-relay.mjs';
import { dispatchOnce } from './index.mjs';
import { createRouter } from './router.mjs';
import { openStore } from './store.mjs';

const owner = 12345;
const group = -10067890;
const identity = { botId: '123456', ownerId: owner, groupChatId: group };
const thread = 501;

function quizScreen({
  prompt = 'Choose the rollout strategy for the migration',
  option1 = 'Deploy now (Recommended)',
  option2 = 'Hold deployment',
  writeIn = true,
  selected = 1,
  lang = 'en',
  submit = 'Select',
  writeInMode = false,
} = {}) {
  const cursor = index => selected === index ? '> ' : '  ';
  const ru = lang === 'ru';
  const first = ru ? 'Применить проверенный вариант (Recommended)' : option1;
  const second = ru ? 'Оставить текущее состояние' : option2;
  const writeRow = writeIn ? `${cursor(3)}3. Write-in...\n` : '';
  const answer = writeInMode ? '  Your answer:\n    \n' : '';
  const footer = writeInMode ? '  enter Submit · esc Back' : `  → Next · enter ${submit} · esc Skip`;
  return `Question
────────────────────────

  Question 1/2: ${prompt}

${cursor(1)}1. ${first}
    Uses the verified build and
    keeps rollback ready
${cursor(2)}2. ${second}
    Waits for one more review
${writeRow}${answer}
${footer}
`;
}

function plainScreen() {
  return `Question
────────────────────────

  Question 1/2: Choose one

> 1. Alpha (Recommended)
    first wrapped detail
  2. Beta
    second detail
  3. Write-in...

  enter Submit · esc Skip
`;
}

function fingerprint(host, address, turn, quiz) {
  return createHash('sha256').update([host, address, turn, quiz.questionPrompt, ...quiz.options].join('|')).digest('hex');
}

async function tempdir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-quiz-test-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function rows(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function terminal(overrides = {}) {
  return {
    address: 'tabc123',
    turn: 7,
    state: 'live',
    status: { state: 'blocked', kind: 'question' },
    name: 'CTO',
    argv: ['/bin/bash'],
    foreground: { name: 'agy', argv: ['agy', '--dangerously-skip-permissions'] },
    labels: { 'herdr.space': 'core', 'herdr.tab': 'CTO' },
    ...overrides,
  };
}

function relayFixture(t, {
  screen = plainScreen(),
  terminals = [terminal()],
  sendResult = { message_id: 9001 },
  hosts = ['cloud-worker'],
} = {}) {
  const hcCalls = [];
  const apiCalls = [];
  const hcExec = async (host, argv) => {
    hcCalls.push({ host, argv: [...argv] });
    if (argv[0] === 'ls') return JSON.stringify({ terminals });
    if (argv[0] === 'get') return JSON.stringify(terminals.find(row => row.address === argv[1]) ?? null);
    if (argv[0] === 'read') return screen;
    if (argv[0] === 'keys' || argv[0] === 'send') return '';
    throw new Error(`unexpected hc argv ${argv[0]}`);
  };
  const api = { call: async (method, params) => {
    apiCalls.push({ method, params });
    if (method === 'sendMessage') return sendResult;
    return { ok: true };
  } };
  return { hcCalls, apiCalls, hcExec, api, hosts };
}

async function storeFixture(t) {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('needs-you', group, thread);
  t.after(() => store.close());
  return { dir, dbPath, store };
}

function callbackUpdate(updateId, data, messageId = 9001, fromId = owner) {
  return { update_id: updateId, callback_query: {
    id: `cb${updateId}`,
    from: { id: fromId, is_bot: false, first_name: 'Owner' },
    message: {
      message_id: messageId,
      message_thread_id: thread,
      date: 1700000000,
      from: { id: Number(identity.botId), is_bot: true, first_name: 'Bot' },
      chat: { id: group, type: 'supergroup' },
    },
    data,
  } };
}

function replyMessage(updateId, messageId = 9001, extra = {}) {
  return { update_id: updateId, message: {
    message_id: updateId * 10,
    message_thread_id: thread,
    date: 1700000000,
    from: { id: owner, is_bot: false, first_name: 'Owner' },
    chat: { id: group, type: 'supergroup' },
    reply_to_message: { message_id: messageId, from: { id: Number(identity.botId), is_bot: true }, chat: { id: group, type: 'supergroup' } },
    ...extra,
  } };
}

test('parser accepts realistic English and Russian agy question panels, wrapping, CRLF and SGR', () => {
  for (const lang of ['en', 'ru']) {
    const parsed = parseAgyQuestionScreen(`\u001b[0m${quizScreen({ lang, prompt: lang === 'ru' ? 'Выберите безопасную стратегию миграции' : 'Choose the rollout strategy for the migration' }).replaceAll('\n', '\r\n')}\u001b[0m`, { host: 'cloud-worker', address: 'tabc123', turn: 7 });
    assert.ok(parsed, lang);
    assert.equal(parsed.questionIndex, 1);
    assert.equal(parsed.questionCount, 2);
    assert.equal(parsed.selectedIndex, 1);
    assert.equal(parsed.writeInIndex, 3);
    assert.equal(parsed.options.length, 3);
    assert.match(parsed.questionPrompt, lang === 'ru' ? /мигр\s*ации/ : /migration/);
    assert.ok(parsed.options[0].includes('(Recommended)'));
    assert.ok(parsed.options[0].includes('keeps rollback ready') || parsed.options[0].includes('first'));
    assert.match(parsed.quizFingerprint, /^[0-9a-f]{64}$/);
  }
  const plain = parseAgyQuestionScreen(plainScreen(), { host: 'cloud-worker', address: 'tabc123', turn: 7 });
  assert.deepEqual(plain.options, [
    'Alpha (Recommended)\nfirst wrapped detail',
    'Beta\nsecond detail',
    'Write-in...',
  ]);
  assert.equal(plain.quizFingerprint, fingerprint('cloud-worker', 'tabc123', 7, plain));
});

test('parser recognizes selection away from the first row and write-in input mode separately', () => {
  const parsed = parseAgyQuestionScreen(plainScreen().replace('> 1. Alpha', '  1. Alpha').replace('  2. Beta', '> 2. Beta'));
  assert.equal(parsed.selectedIndex, 2);
  const writeInScreen = quizScreen({ writeInMode: true, selected: 3 });
  const writeIn = parseAgyQuestionScreen(writeInScreen);
  assert.ok(writeIn);
  assert.equal(writeIn.writeInActive, true);
  assert.equal(writeIn.selectedIndex, null);
  assert.equal(parseAgyQuestionScreen(writeInScreen.replace('esc Back', 'esc Skip')), null);
  assert.equal(parseAgyQuestionScreen(writeInScreen.replace('  Your answer:\n    \n', '  Your answer:\n    filled\n')), null);
});

test('parser fail-closes on transcript, multi-select, malformed progress, ambiguity, no selected origin and trailing shell prompt', () => {
  const valid = plainScreen();
  const invalid = [
    valid.replace('Question\n────────────────────────', 'transcript\n────────────────────────'),
    valid.replace('> 1. Alpha', '  1. Alpha'),
    valid.replace('  2. Beta', '> 2. Beta'),
    valid.replace('Question 1/2:', 'Question 0/2:'),
    valid.replace('Question 1/2:', 'Question 1/0:'),
    valid.replace('  2. Beta', '  3. Beta').replace('  3. Write-in...', '  4. Write-in...'),
    valid.replace('> 1. Alpha (Recommended)', '> 1. Alpha [ ]'),
    `${valid}\n$ `,
    valid.replace('enter Submit · esc Skip', 'space Toggle · enter Submit · esc Skip'),
    `${valid}\n${valid}`,
    valid.replace('enter Submit · esc Skip', 'enter Submit'),
  ];
  for (const [index, text] of invalid.entries()) assert.equal(parseAgyQuestionScreen(text), null, `case ${index}`);
});

test('config parses optional cloud quiz hosts and rejects malformed host configuration', () => {
  const base = { TELEGRAM_BOT_TOKEN: '123456:synthetic', TELEGRAM_OWNER_USER_ID: String(owner) };
  assert.equal(loadConfig(base).TELEGRAM_HERDR_QUIZ_HOSTS, undefined);
  assert.deepEqual(loadConfig({ ...base, TELEGRAM_HERDR_QUIZ_HOSTS: 'cloud-worker,cloud-hub' }).TELEGRAM_HERDR_QUIZ_HOSTS, ['cloud-worker', 'cloud-hub']);
  for (const value of ['', 'cloud-worker,', 'example.com', 'cloud-worker cloud-hub', 'df-worker']) {
    assert.throws(() => loadConfig({ ...base, TELEGRAM_HERDR_QUIZ_HOSTS: value }), { code: 'config_insecure_or_missing' }, value);
  }
});

test('poll filters to live blocked interactive agy terminals only', async t => {
  const candidates = [
    terminal({ address: 'tok11111' }),
    terminal({ address: 'tok11112', foreground: null, argv: ['/usr/local/bin/agy', '--dangerously-skip-permissions'] }),
    terminal({ address: 'tok22222', state: 'dead' }),
    terminal({ address: 'tok33333', status: { state: 'working', kind: 'question' } }),
    terminal({ address: 'tok44444', foreground: { name: 'agy', argv: ['agy', '-p', 'x'] } }),
    terminal({ address: 'tok44445', foreground: { name: 'agy', argv: ['agy', '-p=x'] } }),
    terminal({ address: 'tok44446', foreground: { name: 'agy', argv: ['agy', '--prompt=x'] } }),
    terminal({ address: 'tok44447', foreground: { name: 'agy', argv: ['agy', 'acp'] } }),
    terminal({ address: 'tok44448', status: { state: 'blocked', kind: 'unknown' } }),
    terminal({ address: 'tok44449', blocked: true, status: { state: 'working', kind: 'question' } }),
    terminal({ address: 'tok44450', foreground: { name: 'node', argv: ['/usr/bin/agy'] } }),
    terminal({ address: 'tok44451', foreground: 'agy', argv: ['/usr/bin/agy'] }),
    terminal({ address: 'tok55555', foreground: { name: 'bash', argv: ['bash'] }, argv: ['bash'] }),
    terminal({ address: 'tok66666', labels: { 'herdr.space': 'x', 'herdr.tab': 'y', 'darkfactory.task': '9' } }),
    terminal({ address: 'tok66667', name: 'df-worker' }),
    terminal({ address: 'bad!', turn: 7 }),
    terminal({ address: 'tok88888', status: null }),
    terminal({ address: 'tok77777', kind: 'permission' }),
  ];
  const screens = new Map([['tok11111', plainScreen()], ['tok11112', plainScreen()]]);
  const readAddresses = [];
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') return JSON.stringify({ terminals: candidates });
    if (argv[0] === 'read') { readAddresses.push(argv[1]); return screens.get(argv[1]) ?? 'no quiz'; }
    if (argv[0] === 'get') return JSON.stringify(candidates.find(row => row.address === argv[1]));
    return '';
  };
  const { store } = await storeFixture(t);
  const apiCalls = [];
  const relay = createHerdrQuizRelay({ store, api: { call: async (method, params) => { apiCalls.push({ method, params }); return { message_id: 9001 }; } }, hosts: ['cloud-worker'], ownerId: owner, hcExec });
  await relay.pollOnce();
  assert.equal(apiCalls.filter(call => call.method === 'sendMessage').length, 2);
  assert.deepEqual(readAddresses, ['tok11111', 'tok11112', 'tok77777']);
});

test('poll sends exactly one escaped card even with racing polls and uses durable one-shot hq tokens', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await Promise.all([relay.pollOnce(), relay.pollOnce(), relay.pollOnce()]);
  const sends = fixture.apiCalls.filter(call => call.method === 'sendMessage');
  assert.equal(sends.length, 1);
  const wire = sends[0].params;
  assert.equal(wire.chat_id, group);
  assert.equal(wire.message_thread_id, thread);
  assert.equal(wire.parse_mode, 'HTML');
  assert.ok(wire.text.length < 4096);
  assert.match(wire.text, /<b>\[core \/ CTO\]<\/b> · <code>tabc123<\/code>/);
  assert.match(wire.text, /Reply to this card with text or voice for a write-in answer\./);
  assert.equal(wire.text.includes('…'), false);
  assert.ok(!wire.text.includes('<b>Alpha'));
  const keyboard = wire.reply_markup.inline_keyboard.flat();
  assert.equal(keyboard.length, 3);
  assert.match(keyboard[0].callback_data, /^hq:[0-9a-f]{24}$/);
  assert.equal(keyboard[0].style, 'primary');
  assert.equal(keyboard[1].style, undefined);
  assert.equal(keyboard[2].style, undefined);
  const tokenRows = rows(dbPath, 'SELECT * FROM callback_tokens WHERE item_key IS NOT NULL');
  assert.equal(tokenRows.length, 4);
  assert.equal(tokenRows.filter(row => row.option_index === 0).length, 1);
  assert.ok(tokenRows.every(row => row.expires_at > Date.now() + 23 * 60 * 60 * 1000));
  const relayRows = rows(dbPath, 'SELECT quiz_json FROM herdr_quiz_relays');
  assert.equal(relayRows.length, 1);
  assert.equal(relayRows[0].quiz_json.includes('--dangerously-skip-permissions'), false);
});

test('owner callback routes through router, revalidates fresh terminal state and sends exact safe keys once', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=2')[0].token;
  const router = createRouter({ herdrQuizRelay: relay, rolesPath: join(t.dir ?? '/missing', 'roles.json'), hibernatedPath: '/missing', inboxDir: '/missing' });
  store.ingest([callbackUpdate(1, token)]);
  await router.processInbound(store, fixture.api);
  const keys = fixture.hcCalls.filter(call => call.argv[0] === 'keys');
  assert.equal(keys.length, 1);
  assert.deepEqual(keys[0].argv, ['keys', 'tabc123', 'down', 'enter']);
  assert.equal(rows(dbPath, "SELECT * FROM callback_tokens WHERE item_key IS NOT NULL").length, 0);
  assert.equal(rows(dbPath, "SELECT state FROM herdr_quiz_relays")[0].state, 'answered');
  const edits = rows(dbPath, "SELECT payload FROM outbox_queue WHERE method='editMessageText'");
  assert.equal(edits.length, 1);
  assert.match(JSON.parse(edits[0].payload).text, /Receipt: answered/);
});

test('competing options, non-owner callbacks, stale turn and unavailable get never send duplicate or unsafe keys', async t => {
  const { store, dbPath } = await storeFixture(t);
  let currentTerminal = terminal();
  const fixture = relayFixture(t, { terminals: [currentTerminal] });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const tokens = rows(dbPath, 'SELECT token,option_index FROM callback_tokens WHERE option_index>0 ORDER BY option_index');
  await Promise.all([
    relay.submitQuizChoice(callbackUpdate(10, tokens[0].token).callback_query),
    relay.submitQuizChoice(callbackUpdate(11, tokens[1].token).callback_query),
    relay.submitQuizChoice(callbackUpdate(12, tokens[0].token).callback_query),
  ]);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 1);
  await relay.submitQuizChoice(callbackUpdate(13, tokens[1].token, 9001, owner + 1).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 1);

  const second = await storeFixture(t);
  const changed = terminal({ turn: 8 });
  const changingList = [changed];
  const fixture2 = relayFixture(t, { terminals: changingList });
  const relay2 = createHerdrQuizRelay({ store: second.store, api: fixture2.api, hosts: fixture2.hosts, ownerId: owner, hcExec: fixture2.hcExec });
  await relay2.pollOnce();
  const token2 = rows(second.dbPath, 'SELECT token FROM callback_tokens LIMIT 1')[0].token;
  changingList[0] = { ...changed, turn: 9 };
  fixture2.hcCalls.length = 0;
  await relay2.submitQuizChoice(callbackUpdate(20, token2).callback_query);
  assert.equal(fixture2.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
});

test('direct voice reply goes through ASR, exact write-in mode is confirmed and text is sanitized', async t => {
  const { store, dbPath } = await storeFixture(t);
  let mode = false;
  const screenFor = () => mode ? quizScreen({ writeInMode: true, selected: 3 }) : quizScreen({ selected: 1 });
  const hcCalls = [];
  const hcExec = async (host, argv) => {
    hcCalls.push({ host, argv: [...argv] });
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [terminal()] });
    if (argv[0] === 'get') return JSON.stringify(terminal());
    if (argv[0] === 'read') return screenFor();
    if (argv[0] === 'keys') { mode = true; return ''; }
    if (argv[0] === 'send') return '';
    throw new Error('unexpected');
  };
  const apiCalls = [];
  const api = { call: async (method, params) => { apiCalls.push({ method, params }); return method === 'sendMessage' ? { message_id: 9001 } : { ok: true }; } };
  const relay = createHerdrQuizRelay({ store, api, hosts: ['cloud-worker'], ownerId: owner, hcExec });
  await relay.pollOnce();
  const downloads = [];
  const fetchImpl = async () => ({ status: 200, json: async () => ({ text: '  use blue-green\nwith rollback  ' }) });
  const router = createRouter({
    herdrQuizRelay: relay,
    rolesPath: '/missing/roles.json',
    hibernatedPath: '/missing',
    inboxDir: '/missing',
    fetchImpl,
    downloadFileImpl: async (_api, fileId) => { downloads.push(fileId); return new Uint8Array([1, 2, 3]); },
  });
  const voice = replyMessage(31, 9001, { voice: { file_id: 'voice-file', file_size: 3, duration: 1 } });
  store.ingest([voice]);
  await router.processInbound(store, api);
  assert.deepEqual(downloads, ['voice-file']);
  const keyCalls = hcCalls.filter(call => call.argv[0] === 'keys');
  assert.equal(keyCalls.length, 1);
  assert.deepEqual(keyCalls[0].argv.slice(0, 2), ['keys', 'tabc123']);
  const sends = hcCalls.filter(call => call.argv[0] === 'send');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].argv, ['send', '--force', 'tabc123', '--', 'use blue-green with rollback']);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'answered');
});

test('ambiguous write-in context or mismatched fresh screen means no paste and a fail-closed receipt', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t, { screen: quizScreen({ writeInMode: false }) });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const handled = await relay.submitQuizWriteIn(replyMessage(41).message, async () => 'safe answer');
  assert.equal(handled, true);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'send').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'uncertain');
});

test('a stale overlapping poll cannot clean up a card newly reserved by a fresher poll', async t => {
  const { store, dbPath } = await storeFixture(t);
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let listings = 0;
  const fixture = relayFixture(t);
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') {
      listings += 1;
      if (listings === 1) {
        await firstGate;
        return JSON.stringify({ terminals: [] });
      }
      return JSON.stringify({ terminals: [terminal()] });
    }
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: ['cloud-worker'], ownerId: owner, hcExec });
  const stalePoll = relay.pollOnce();
  await new Promise(resolve => setTimeout(resolve, 10));
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0]?.state, 'delivered');
  releaseFirst();
  await stalePoll;
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0]?.state, 'delivered');
});

test('ambiguous initial Telegram send is never retried automatically', async t => {
  const { store, dbPath } = await storeFixture(t);
  let sends = 0;
  const api = { call: async method => {
    if (method === 'sendMessage') {
      sends += 1;
      throw Object.assign(new Error('network lost'), { code: 'telegram_unavailable' });
    }
    return { ok: true };
  } };
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api, hosts: ['cloud-worker'], ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  await relay.pollOnce();
  assert.equal(sends, 1);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'uncertain');
});

test('raw control characters in a written answer are rejected without paste', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t, { screen: quizScreen() });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const handled = await relay.submitQuizWriteIn(replyMessage(51).message, async () => 'unsafe\u001b[2Janswer');
  assert.equal(handled, true);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'send').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'delivered');
});

test('cross-poll cleanup edits exactly once and transport failure leaves cards untouched', async t => {
  const { store, dbPath } = await storeFixture(t);
  let listed = [terminal()];
  const fixture = relayFixture(t, { terminals: listed });
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') {
      if (listed instanceof Error) throw listed;
      return JSON.stringify({ terminals: listed });
    }
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  listed = [];
  await relay.pollOnce();
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved');
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE method='editMessageText'").length, 1);

  const second = await storeFixture(t);
  const failFixture = relayFixture(t);
  const failing = createHerdrQuizRelay({ store: second.store, api: failFixture.api, hosts: ['cloud-worker'], ownerId: owner, hcExec: async () => { throw new Error('ssh failed'); } });
  await failing.pollOnce();
  assert.equal(failFixture.apiCalls.filter(call => call.method === 'sendMessage').length, 0);
  assert.equal(rows(second.dbPath, 'SELECT * FROM herdr_quiz_relays').length, 0);
});

test('read failure is isolated and neither starves peers nor resolves the unreadable card', async t => {
  const { store, dbPath } = await storeFixture(t);
  const first = terminal({ address: 'tok11111' });
  const second = terminal({ address: 'tok22222' });
  let listed = [first];
  let failFirst = false;
  const apiCalls = [];
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') return JSON.stringify({ terminals: listed });
    if (argv[0] === 'get') return JSON.stringify([...listed, second].find(row => row.address === argv[1]) ?? null);
    if (argv[0] === 'read') {
      if (argv[1] === first.address && failFirst) throw new Error('ssh reset');
      return plainScreen();
    }
    return '';
  };
  const relay = createHerdrQuizRelay({ store, api: { call: async (method, params) => { apiCalls.push({ method, params }); return { message_id: 9001 + apiCalls.length }; } }, hosts: ['cloud-worker'], ownerId: owner, hcExec });
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays').length, 1);
  failFirst = true;
  listed = [first, second];
  await relay.pollOnce();
  const states = rows(dbPath, 'SELECT address,state FROM herdr_quiz_relays ORDER BY address');
  assert.equal(states.find(row => row.address === first.address).state, 'delivered');
  assert.equal(states.find(row => row.address === second.address).state, 'delivered');
  assert.equal(apiCalls.filter(call => call.method === 'sendMessage').length, 2);
});

test('direct text write-in needs no button click and failed ASR leaves the card answerable', async t => {
  const { store, dbPath } = await storeFixture(t);
  let mode = false;
  const hcCalls = [];
  const hcExec = async (host, argv) => {
    hcCalls.push([...argv]);
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [terminal()] });
    if (argv[0] === 'get') return JSON.stringify(terminal());
    if (argv[0] === 'read') return quizScreen({ writeInMode: mode, selected: mode ? 3 : 1 });
    if (argv[0] === 'keys') { mode = true; return ''; }
    return '';
  };
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: ['cloud-worker'], ownerId: owner, hcExec });
  await relay.pollOnce();
  const before = hcCalls.length;
  assert.equal(await relay.submitQuizWriteIn(replyMessage(60).message, async () => { throw new Error('asr down'); }), true);
  assert.equal(hcCalls.length, before, 'failed ASR does not even revalidate or mutate');
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'delivered');
  assert.equal(await relay.submitQuizWriteIn(replyMessage(61).message, async () => 'direct text answer'), true);
  assert.equal(hcCalls.filter(argv => argv[0] === 'send').length, 1);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'answered');
});

test('wrong owner and expired tokens are rejected before the legitimate owner can use the same token', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  await relay.submitQuizChoice(callbackUpdate(70, token, 9001, owner + 1).callback_query);
  await relay.submitQuizChoice(callbackUpdate(69, token, 9002).callback_query);
  const wrongChat = callbackUpdate(68, token).callback_query;
  wrongChat.message.chat.id = group - 1;
  await relay.submitQuizChoice(wrongChat);
  const wrongThread = callbackUpdate(67, token).callback_query;
  wrongThread.message.message_thread_id = thread + 1;
  await relay.submitQuizChoice(wrongThread);
  const botSender = callbackUpdate(66, token).callback_query;
  botSender.from.is_bot = true;
  await relay.submitQuizChoice(botSender);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
  await relay.submitQuizChoice(callbackUpdate(71, token).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 1);

  const second = await storeFixture(t);
  const fixture2 = relayFixture(t);
  const relay2 = createHerdrQuizRelay({ store: second.store, api: fixture2.api, hosts: fixture2.hosts, ownerId: owner, hcExec: fixture2.hcExec });
  await relay2.pollOnce();
  const db = new DatabaseSync(second.dbPath);
  db.prepare('UPDATE callback_tokens SET expires_at=?').run(Date.now() - 1);
  db.close();
  const expired = rows(second.dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  await relay2.submitQuizChoice(callbackUpdate(72, expired).callback_query);
  assert.equal(fixture2.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
});

test('stale handler resolution enqueues exact Resolved in Herdr edit and dispatch sends it to the same message with no buttons', async t => {
  const { store, dbPath } = await storeFixture(t);
  const current = terminal();
  const listed = [current];
  const fixture = relayFixture(t, { terminals: listed });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  listed[0] = { ...current, turn: 8 };
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  await relay.submitQuizChoice(callbackUpdate(80, token).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved');
  const apiCalls = [];
  const api = { call: async (method, params) => { apiCalls.push({ method, params }); return { message_id: params.message_id ?? 9001 }; } };
  assert.equal(await dispatchOnce(store, api), true);
  const edit = apiCalls.find(call => call.method === 'editMessageText');
  assert.ok(edit);
  assert.equal(edit.params.chat_id, group);
  assert.equal(edit.params.message_id, 9001);
  assert.match(edit.params.text, /Resolved in Herdr/);
  assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [] });
});

test('untrusted tags and options are HTML escaped and oversized cards fit the wire budget with an explicit ellipsis', async t => {
  const { store } = await storeFixture(t);
  const evil = terminal({ labels: { 'herdr.space': '<space&>', 'herdr.tab': '<CTO&>' } });
  const chunk = '&'.repeat(850);
  const long = `<${Array.from({ length: 4 }, () => chunk).join('\n    ')}>`;
  const screen = plainScreen().replace('Choose one', `Choose ${long}`).replace('Alpha (Recommended)', 'Alpha <&> (Recommended)');
  const fixture = relayFixture(t, { terminals: [evil], screen });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const wire = fixture.apiCalls.find(call => call.method === 'sendMessage')?.params;
  assert.ok(wire);
  assert.ok(wire.text.length <= 4096);
  assert.match(wire.text, /&lt;space&amp;&gt; \/ &lt;CTO&amp;&gt;/);
  assert.match(wire.text, /Alpha &lt;&amp;&gt; \(Recommended\)/);
  assert.equal(wire.text.includes('<space&>'), false);
  assert.match(wire.text, /…/);
});

test('parser rejects unknown controls and malformed numbering but accepts box borders and literal option pipes', () => {
  const valid = plainScreen();
  assert.equal(parseAgyQuestionScreen(valid.replace('enter Submit', 'enter Submit\u001b[2K')), null);
  assert.equal(parseAgyQuestionScreen(valid.replace('enter Submit', 'enter Submit\u001b]8;;x\u0007')), null);
  assert.equal(parseAgyQuestionScreen(valid.replace('> 1. Alpha', '> 01. Alpha')), null);
  assert.equal(parseAgyQuestionScreen(valid.replace('> 1. Alpha', '> 100. Alpha')), null);
  assert.equal(parseAgyQuestionScreen(valid.replace('  2. Beta', '  0. Beta')), null);
  const literal = valid.replace('Beta\n', 'Beta |\n');
  assert.ok(parseAgyQuestionScreen(literal)?.options[1].includes('Beta |'));
  const boxedBody = [
    '╭─Question────────────────────────────────╮',
    '│  Question 1/2: Choose one               │',
    '│                                         │',
    '│  > 1. Alpha (Recommended)               │',
    '│      first wrapped detail               │',
    '│    2. Beta                              │',
    '│    3. Write-in...                       │',
    '│                                         │',
    '│    enter Submit · esc Skip              │',
    '╰─────────────────────────────────────────╯',
  ].join('\n');
  const boxed = parseAgyQuestionScreen(boxedBody);
  assert.ok(boxed, 'boxed active panel');
  assert.equal(boxed.options.length, 3);
  const wrappedFooter = valid.replace('  enter Submit · esc Skip', '  enter Submit ·\n  esc Skip');
  assert.ok(parseAgyQuestionScreen(wrappedFooter), 'genuinely wrapped footer hints');
  const tokenWrappedFooter = valid.replace('  enter Submit · esc Skip', '  enter Submit\n  · esc Skip');
  assert.ok(parseAgyQuestionScreen(tokenWrappedFooter), 'footer wrapped before a separator token');
  const fullyWrappedFooter = valid.replace('  enter Submit · esc Skip', '  enter Submit\n  ·\n  esc\n  Skip');
  assert.ok(parseAgyQuestionScreen(fullyWrappedFooter), 'footer wrapped across several hint lines');
  assert.equal(parseAgyQuestionScreen(valid.replace('enter Submit', 'enter Submit All')), null, 'Submit All before the final question');
  assert.ok(parseAgyQuestionScreen(valid.replace('Question 1/2:', 'Question 2/2:').replace('enter Submit', 'enter Submit All')), 'final-question Submit All footer');
});

test('malformed or duplicate-address listings are not authoritative and do not resolve existing cards', async t => {
  const { store, dbPath } = await storeFixture(t);
  const base = terminal();
  let terminals = [base];
  const fixture = relayFixture(t, { terminals });
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') {
      if (terminals instanceof Error) throw terminals;
      return JSON.stringify({ terminals });
    }
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  terminals = [base, { ...base }];
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'delivered');
  terminals = new Error('ssh reset');
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'delivered');
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE method='editMessageText'").length, 0);
});

test('selection away from row one releases the claim and the same owner click can be retried after selection returns', async t => {
  const { store, dbPath } = await storeFixture(t);
  let screen = quizScreen({ selected: 2 });
  const fixture = relayFixture(t, { screen: 'dynamic' });
  const localHcCalls = [];
  const hcExec = async (host, argv) => {
    localHcCalls.push([...argv]);
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [terminal()] });
    if (argv[0] === 'get') return JSON.stringify(terminal());
    if (argv[0] === 'read') return screen;
    if (argv[0] === 'keys') return '';
    return '';
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  localHcCalls.length = 0;
  await relay.submitQuizChoice(callbackUpdate(90, token).callback_query);
  assert.equal(localHcCalls.filter(argv => argv[0] === 'keys').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'delivered');
  screen = quizScreen({ selected: 1 });
  await relay.submitQuizChoice(callbackUpdate(91, token).callback_query);
  assert.equal(localHcCalls.filter(argv => argv[0] === 'keys').length, 1);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'answered');
});

test('restart with the same fingerprint does not send a duplicate card', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const fixture = relayFixture(t);
  const firstStore = openStore(dbPath, identity);
  firstStore.bindTopic('needs-you', group, thread);
  const first = createHerdrQuizRelay({ store: firstStore, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await first.pollOnce();
  firstStore.close();
  const secondStore = openStore(dbPath, identity);
  t.after(() => secondStore.close());
  const second = createHerdrQuizRelay({ store: secondStore, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await second.pollOnce();
  assert.equal(fixture.apiCalls.filter(call => call.method === 'sendMessage').length, 1);
  assert.equal(rows(dbPath, 'SELECT * FROM herdr_quiz_relays').length, 1);
});

test('competing direct write-in and option callback produce exactly one answer mutation', async t => {
  const { store, dbPath } = await storeFixture(t);
  let mode = false;
  const hcCalls = [];
  const hcExec = async (host, argv) => {
    hcCalls.push([...argv]);
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [terminal()] });
    if (argv[0] === 'get') return JSON.stringify(terminal());
    if (argv[0] === 'read') return quizScreen({ writeInMode: mode, selected: mode ? 3 : 1 });
    if (argv[0] === 'keys') { if (argv.length === 5) mode = true; return ''; }
    return '';
  };
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  await Promise.all([
    relay.submitQuizWriteIn(replyMessage(95).message, async () => 'race writein'),
    relay.submitQuizChoice(callbackUpdate(96, token).callback_query),
  ]);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'answered');
  assert.equal(hcCalls.filter(argv => argv[0] === 'keys').length, 1);
  assert.ok(hcCalls.filter(argv => argv[0] === 'send').length <= 1);
});

test('write-in mode overlap does not resolve an active claim', async t => {
  const { store, dbPath } = await storeFixture(t);
  let mode = false;
  let holdKeys;
  const keysGate = new Promise(resolve => { holdKeys = resolve; });
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [terminal()] });
    if (argv[0] === 'get') return JSON.stringify(terminal());
    if (argv[0] === 'read') return quizScreen({ writeInMode: mode, selected: mode ? 3 : 1 });
    if (argv[0] === 'keys') { mode = true; await keysGate; return ''; }
    return '';
  };
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  const pending = relay.submitQuizWriteIn(replyMessage(97).message, async () => 'overlap answer');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(mode, true);
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'claiming');
  holdKeys();
  await pending;
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'answered');
});

test('resolution while initial send is in flight edits the delivered card as Resolved in Herdr', async t => {
  const { store, dbPath } = await storeFixture(t);
  let listed = [terminal()];
  let sendStarted;
  let releaseSend;
  const started = new Promise(resolve => { sendStarted = resolve; });
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  const api = { call: async method => {
    if (method === 'sendMessage') {
      sendStarted();
      await sendGate;
      return { message_id: 9001 };
    }
    return { ok: true };
  } };
  const fixture = relayFixture(t);
  const hcExec = async (host, argv) => {
    if (argv[0] === 'ls') return JSON.stringify({ terminals: listed });
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api, hosts: fixture.hosts, ownerId: owner, hcExec });
  const pending = relay.pollOnce();
  await started;
  listed = [];
  await relay.pollOnce();
  releaseSend();
  await pending;
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved');
  assert.match(rows(dbPath, "SELECT payload FROM outbox_queue WHERE method='editMessageText'")[0].payload, /Resolved in Herdr/);
});

test('write-in shortcut on a stale quiz removes capabilities and enqueues Resolved in Herdr', async t => {
  const { store, dbPath } = await storeFixture(t);
  const changed = terminal({ turn: 8 });
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: async (host, argv) => {
    if (argv[0] === 'get') return JSON.stringify(changed);
    return fixture.hcExec(host, argv);
  } });
  await relay.pollOnce();
  const shortcut = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=3')[0].token;
  await relay.submitQuizChoice(callbackUpdate(98, shortcut).callback_query);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved');
  assert.equal(rows(dbPath, 'SELECT * FROM callback_tokens').length, 0);
  assert.match(rows(dbPath, "SELECT payload FROM outbox_queue WHERE method='editMessageText'")[0].payload, /Resolved in Herdr/);
});

test('changed terminal identity tag is stale and produces zero keys', async t => {
  const { store, dbPath } = await storeFixture(t);
  const original = terminal();
  const renamed = terminal({ labels: { 'herdr.space': 'other', 'herdr.tab': 'CTO' } });
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: async (host, argv) => {
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [original] });
    if (argv[0] === 'get') return JSON.stringify(renamed);
    return fixture.hcExec(host, argv);
  } });
  await relay.pollOnce();
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  fixture.hcCalls.length = 0;
  await relay.submitQuizChoice(callbackUpdate(99, token).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved');
});

test('working state, changed fingerprint, and get address mismatch each mean zero keys plus Resolved in Herdr', async t => {
  for (const mode of ['working', 'different-screen', 'missing-get']) {
    const { store, dbPath } = await storeFixture(t);
    const fixture = relayFixture(t);
    const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: async (host, argv) => {
      if (argv[0] === 'get') {
        if (mode === 'missing-get') return JSON.stringify(null);
        if (mode === 'working') return JSON.stringify(terminal({ status: { state: 'working', kind: 'question' } }));
      }
      if (argv[0] === 'read' && mode === 'different-screen' && stale) return plainScreen().replace('Choose one', 'Choose another');
      return fixture.hcExec(host, argv);
    } });
    let stale = false;
    await relay.pollOnce();
    stale = true;
    const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
    fixture.hcCalls.length = 0;
    await relay.submitQuizChoice(callbackUpdate(100, token).callback_query);
    assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0, mode);
    assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved', mode);
    assert.match(rows(dbPath, "SELECT payload FROM outbox_queue WHERE method='editMessageText'")[0].payload, /Resolved in Herdr/, mode);
  }
});

test('poll cleanup handles working state and advancing turn exactly once', async t => {
  for (const mutate of ['working', 'turn']) {
    const { store, dbPath } = await storeFixture(t);
    const listed = [terminal()];
    const fixture = relayFixture(t, { terminals: listed });
    const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
    await relay.pollOnce();
    const originalFingerprint = rows(dbPath, 'SELECT fingerprint FROM herdr_quiz_relays')[0].fingerprint;
    listed[0] = mutate === 'working'
      ? { ...listed[0], status: { state: 'working', kind: 'question' } }
      : { ...listed[0], turn: 8 };
    await relay.pollOnce();
    await relay.pollOnce();
    assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays WHERE fingerprint=?', [originalFingerprint])[0].state, 'resolved', mutate);
    assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE method='editMessageText'").length, 1, mutate);
  }
});

test('post-keys resolution edits stay within the escaped edit budget for oversized multibyte cards', async t => {
  const { store, dbPath } = await storeFixture(t);
  const chunk = `<é😀&`.repeat(180);
  const prompt = `Choose ${Array.from({ length: 4 }, () => chunk).join('\n    ')}`;
  const screen = plainScreen().replace('Choose one', prompt);
  const fixture = relayFixture(t, { screen });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const wire = fixture.apiCalls.find(call => call.method === 'sendMessage')?.params;
  assert.ok(wire);
  assert.ok(wire.text.length <= 4096);
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  await relay.submitQuizChoice(callbackUpdate(110, token).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 1);
  const apiCalls = [];
  const api = { call: async (method, params) => { apiCalls.push({ method, params }); return { message_id: params.message_id ?? 9001 }; } };
  assert.equal(await dispatchOnce(store, api), true);
  const edit = apiCalls.find(call => call.method === 'editMessageText');
  assert.ok(edit);
  assert.ok(edit.params.text.length <= 3900, `edit length ${edit.params.text.length}`);
  assert.match(edit.params.text, /Receipt: answered option 1$/);
});

test('recognized cards without write-in or already closed are handled before any ASR or hc revalidation', async t => {
  const { store } = await storeFixture(t);
  const fixture = relayFixture(t, { screen: quizScreen({ writeIn: false }) });
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  fixture.hcCalls.length = 0;
  let transcribed = 0;
  assert.equal(await relay.submitQuizWriteIn(replyMessage(120).message, async () => { transcribed += 1; return 'answer'; }), true);
  assert.equal(transcribed, 0);
  assert.equal(fixture.hcCalls.length, 0);
});

test('host polling is isolated: one unavailable host does not starve the other allowlisted host', async t => {
  const { store } = await storeFixture(t);
  const fixture = relayFixture(t, { hosts: ['cloud-worker', 'cloud-hub'] });
  const attemptedHosts = [];
  const hcExec = async (host, argv) => {
    attemptedHosts.push(host);
    if (host === 'cloud-worker') throw new Error('ssh unavailable');
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: ['cloud-worker', 'cloud-hub'], ownerId: owner, hcExec });
  await relay.pollOnce();
  assert.equal(fixture.apiCalls.filter(call => call.method === 'sendMessage').length, 1);
  assert.ok(attemptedHosts.includes('cloud-worker'));
  assert.ok(fixture.hcCalls.some(call => call.host === 'cloud-hub' && call.argv[0] === 'read'));
});

test('polls do not resolve an in-flight option claim while keys are still being delivered', async t => {
  const { store, dbPath } = await storeFixture(t);
  const listed = [terminal()];
  let releaseKeys;
  const gate = new Promise(resolve => { releaseKeys = resolve; });
  const fixture = relayFixture(t, { terminals: listed });
  const hcExec = async (host, argv) => {
    if (argv[0] === 'keys') await gate;
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  const pending = relay.submitQuizChoice(callbackUpdate(130, token).callback_query);
  await new Promise(resolve => setTimeout(resolve, 30));
  listed[0] = { ...listed[0], status: { state: 'working', kind: 'question' } };
  await relay.pollOnce();
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'claiming');
  releaseKeys();
  await pending;
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'answered');
});

test('route movement during validation prevents the mutating keys call', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t);
  let armMove = false;
  const hcExec = async (host, argv) => {
    if (argv[0] === 'read' && armMove) {
      armMove = false;
      store.bindTopic('needs-you', group, thread + 1);
    }
    return fixture.hcExec(host, argv);
  };
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec });
  await relay.pollOnce();
  armMove = true;
  const token = rows(dbPath, 'SELECT token FROM callback_tokens WHERE option_index=1')[0].token;
  fixture.hcCalls.length = 0;
  await relay.submitQuizChoice(callbackUpdate(140, token).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'resolved');
});

test('independent SQLite connections reserve the same fingerprint only once', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const firstStore = openStore(dbPath, identity);
  const secondStore = openStore(dbPath, identity);
  t.after(() => { firstStore.close(); secondStore.close(); });
  firstStore.bindTopic('needs-you', group, thread);
  const fixture = relayFixture(t);
  const first = createHerdrQuizRelay({ store: firstStore, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  const second = createHerdrQuizRelay({ store: secondStore, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await Promise.all([first.pollOnce(), second.pollOnce()]);
  assert.equal(fixture.apiCalls.filter(call => call.method === 'sendMessage').length, 1);
  assert.equal(rows(dbPath, 'SELECT * FROM herdr_quiz_relays').length, 1);
});

test('parser accepts actual renderer navigation and review hints with optional header padding in English and Russian', () => {
  for (const lang of ['en', 'ru']) {
    const prompt = lang === 'ru'
      ? 'Выберите вариант\n    с продолжением вопроса'
      : 'Choose the rollout mode\n    with a second prompt line';
    const first = lang === 'ru' ? 'Применить (Recommended)' : 'Apply now (Recommended)';
    const second = lang === 'ru' ? 'Подождать' : 'Wait';
    const screen = `Question
────────────────────────

Question 1/2: ${prompt}

> 1. ${first}
    wrapped detail
  2. ${second}
  3. Write-in...

  ↑/↓ Navigate · → Next · enter Select · esc Skip · ctrl+r Review
`;
    const parsed = parseAgyQuestionScreen(screen);
    assert.ok(parsed, lang);
    assert.equal(parsed.questionPrompt, prompt.split('\n').map(line => line.trim()).join('\n'));
    assert.equal(parsed.options.length, 3);
  }
  const reviewWithTab = plainScreen().replace('  enter Submit · esc Skip', '  ↑/↓ Navigate · ← Back · enter Submit All · esc Skip · tab Review').replace('Question 1/2:', 'Question 2/2:');
  assert.ok(parseAgyQuestionScreen(reviewWithTab), 'tab Review hint on final question');
});

test('parser accepts hc-trimmed empty write-in editor and rejects conflicting selected row or visible editor text', () => {
  const spaced = quizScreen({ writeInMode: true, selected: 3 });
  const trimmed = spaced.replace('  Your answer:\n    \n', '  Your answer:\n\n');
  const parsed = parseAgyQuestionScreen(trimmed);
  assert.ok(parsed, 'zero-length blank editor lines after hc trimming');
  assert.equal(parsed.writeInActive, true);
  assert.equal(parseAgyQuestionScreen(trimmed.replace('> 3. Write-in...', '  3. Write-in...').replace('  1. Deploy', '> 1. Deploy')), null, 'cursor on a non-write-in row');
  assert.equal(parseAgyQuestionScreen(trimmed.replace('  Your answer:\n\n', '  Your answer:\nvisible\n')), null, 'visible editor text');
});

test('parser accepts a single otherwise valid numbered option', () => {
  const screen = `Question
────────────────────────

  Question 1/1: Confirm

> 1. Continue

  ↑/↓ Navigate · enter Submit All · esc Skip
`;
  const parsed = parseAgyQuestionScreen(screen);
  assert.ok(parsed);
  assert.equal(parsed.options.length, 1);
});

test('poll accepts nullable status kind as absent but rejects unknown permission kinds', async t => {
  const candidates = [
    terminal({ address: 'tok11111', status: { state: 'blocked', kind: null } }),
    terminal({ address: 'tok22222', status: { state: 'blocked', kind: 'permission' } }),
    terminal({ address: 'tok33333', status: { state: 'blocked', kind: 1 } }),
  ];
  const fixture = relayFixture(t, { terminals: candidates });
  const { store } = await storeFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  assert.equal(fixture.apiCalls.filter(call => call.method === 'sendMessage').length, 1);
  assert.deepEqual(fixture.hcCalls.filter(call => call.argv[0] === 'read').map(call => call.argv[1]), ['tok11111']);
});

test('private write-in callback token is rejected without consumption or keys', async t => {
  const { store, dbPath } = await storeFixture(t);
  const fixture = relayFixture(t);
  const relay = createHerdrQuizRelay({ store, api: fixture.api, hosts: fixture.hosts, ownerId: owner, hcExec: fixture.hcExec });
  await relay.pollOnce();
  const privateToken = rows(dbPath, 'SELECT token,consumed_at FROM callback_tokens WHERE option_index=0')[0];
  await relay.submitQuizChoice(callbackUpdate(150, privateToken.token).callback_query);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
  assert.equal(rows(dbPath, 'SELECT consumed_at FROM callback_tokens WHERE option_index=0')[0].consumed_at, null);
  const outOfRangeToken = `hq:${'f'.repeat(24)}`;
  const writable = new DatabaseSync(dbPath);
  writable.prepare(`INSERT INTO callback_tokens(token,action,expires_at,item_key,option_index,consumed_at)
    VALUES(?,?,?,?,?,NULL)`).run(outOfRangeToken, JSON.stringify({ kind: 'herdr-quiz' }), Date.now() + 60_000, rows(dbPath, 'SELECT fingerprint FROM herdr_quiz_relays')[0].fingerprint, 99);
  writable.close();
  await relay.submitQuizChoice(callbackUpdate(151, outOfRangeToken).callback_query);
  assert.equal(rows(dbPath, 'SELECT consumed_at FROM callback_tokens WHERE token=?', [outOfRangeToken])[0].consumed_at, null);
  assert.equal(fixture.hcCalls.filter(call => call.argv[0] === 'keys').length, 0);
  assert.equal(rows(dbPath, 'SELECT state FROM herdr_quiz_relays')[0].state, 'delivered');
});

test('parser accepts real agy bottom status bar below footer and rejects extra lines', () => {
  const withStatusBar = [
    'Question',
    '────────────────────────',
    '',
    'Question 1/1: Ship the fix now?',
    '',
    '> 1. (Recommended) Yes',
    '  2. No',
    '  3. Write-in...',
    '',
    '  enter Select · esc Skip',
    'esc to cancel                                              Gemini 4 Neon · xhigh',
    '',
  ].join('\n');
  const parsed = parseAgyQuestionScreen(withStatusBar, { host: 'cloud-worker', address: 't12', turn: 26 });
  assert.ok(parsed);
  assert.equal(parsed.selectedIndex, 1);
  assert.equal(parsed.writeInIndex, 3);
  assert.equal(parsed.options.length, 3);

  const withExtraTrailing = `${withStatusBar}$ ls\n`;
  assert.equal(parseAgyQuestionScreen(withExtraTrailing, { host: 'cloud-worker', address: 't12', turn: 26 }), null);
});

test('poll hydrates compact hc ls blocked summaries via hc get and uses labels.where tag', async t => {
  const compactRow = {
    address: 't12',
    agent: 'antigravity',
    cwd: '/home/user/project',
    state: 'live',
    status: 'blocked',
    turn: 26,
    where: 'MOML Course / Lead',
  };
  const fullRow = terminal({
    address: 't12',
    turn: 26,
    labels: {
      'herdr.space': 'spda8908ee38dfc84f819efa88136a4260',
      'herdr.tab': 'tb02d854cf648e840d5e74127d3776b755',
      where: 'MOML Course / Lead',
    },
    status: { app: 'antigravity', kind: 'question', state: 'blocked' },
  });
  const screen = [
    'Question',
    '────────────────────────',
    'Question 1/1: Pick prototype?',
    '> 1. (Recommended) Hybrid A+B',
    '  2. Monograph B',
    '  3. Write-in...',
    '  enter Select · esc Skip',
    'esc to cancel                                              Gemini 4 Neon · xhigh',
  ].join('\n');
  const apiCalls = [];
  const api = {
    async call(method, payload) {
      apiCalls.push({ method, payload });
      return { message_id: 901 };
    },
  };
  const hcCalls = [];
  const hcExec = async (host, argv) => {
    hcCalls.push({ host, argv });
    if (argv[0] === 'ls') return JSON.stringify({ terminals: [compactRow] });
    if (argv[0] === 'get' && argv[1] === 't12') return JSON.stringify(fullRow);
    if (argv[0] === 'read' && argv[1] === 't12') return screen;
    throw new Error(`unexpected hc argv: ${argv.join(' ')}`);
  };
  const { store } = await storeFixture(t);
  const relay = createHerdrQuizRelay({ store, api, hosts: ['cloud-worker'], ownerId: owner, hcExec });
  await relay.pollOnce();
  const sent = apiCalls.filter(call => call.method === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.match(sent[0].payload.text, /\[MOML Course \/ Lead\]/);
  assert.ok(hcCalls.some(call => call.argv[0] === 'get' && call.argv[1] === 't12'));
});

test('remote relay SSH uses bounded keepalive probes', async t => {
  const dir = await tempdir(t);
  await writeFile(join(dir, 'ssh'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\nprintf \'{"terminals":[]}\\n\'\n', { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const { store } = await storeFixture(t);
    const remoteHost = hostname() === 'cloud-worker' ? 'cloud-hub' : 'cloud-worker';
    await createHerdrQuizRelay({ store, api: relayFixture(t).api, hosts: [remoteHost], ownerId: owner }).pollOnce();
    const args = (await readFile(join(dir, 'ssh.args'), 'utf8')).split('\n');
    assert.deepEqual(args.filter((_, i) => args[i - 1] === '-o').filter(s => s.startsWith('ServerAlive')).sort(),
      ['ServerAliveCountMax=3', 'ServerAliveInterval=10']);
  } finally { process.env.PATH = path; }
});
