import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { assertRemoteHttpUrl, loadWatchlist, validateWatchlist } from './watchlist.mjs';

const schema = 'df-ecosystem-watchlist.v1';
const githubSource = () => ({
  id: 'node-releases',
  type: 'github_release',
  component: 'node',
  url: 'https://api.github.com/repos/nodejs/node/releases',
});
const watchlist = source => ({ schema, sources: [source] });

test('starter watchlist is valid and covers the full ecosystem stack and source types', async () => {
  const path = fileURLToPath(new URL('../../config/ecosystem-watchlist.yaml', import.meta.url));
  const config = await loadWatchlist(path);
  assert.equal(config.schema, schema);
  const components = new Set(config.sources.map(source => source.component));
  assert.deepEqual([...components].sort(), [
    'agy', 'bb', 'devin', 'eve', 'herdr-core', 'hex', 'landlock', 'lean4', 'mcp-sdk',
    'node', 'orca', 'pi', 'tailscale', 'telegram-bot-api', 'tla-plus',
  ].sort());
  assert.deepEqual([...new Set(config.sources.map(source => source.type))].sort(), [
    'feed_url', 'github_release', 'local_sdk_diff', 'second_brain_query',
  ].sort());
  const herdr = config.sources.find(source => source.type === 'local_sdk_diff');
  assert.equal(herdr.component, 'herdr-core');
  assert.deepEqual(herdr.files, ['updates/notes', 'herdr.d.ts', 'AGENTS.md']);
  assert.equal(herdr.cli.command, 'hc');
});

test('closed schema rejects minimal, malformed, duplicate, and unknown shapes', () => {
  for (const candidate of [null, undefined, {}, { schema }, { schema, sources: [] }, { schema, sources: [{}] }]) {
    assert.throws(() => validateWatchlist(candidate), /ecosystem_watchlist_invalid/);
  }
  assert.throws(() => validateWatchlist({ schema, extra: 1, sources: [githubSource()] }), /unknown top-level key/);
  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), extra: 1 })), /unknown source key/);
  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), type: 'wiki_page' })), /unknown source type/);
  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), component: 'unknown-component' })), /unknown component/);
  assert.throws(() => validateWatchlist({ schema, sources: [githubSource(), githubSource()] }), /duplicate source id/);
  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), id: 'Bad ID' })), /source id/);
});

test('remote URL validation blocks loopback, RFC1918, link-local, metadata, and helper hostnames', () => {
  for (const url of [
    'https://127.0.0.1/feed', 'https://127.1/feed', 'https://0x7f000001/feed',
    'https://10.0.0.1/feed', 'https://172.16.0.1/feed', 'https://172.31.255.255/feed',
    'https://192.168.1.1/feed', 'https://169.254.1.1/feed', 'https://169.254.169.254/latest',
    'https://[::1]/feed', 'https://[fe80::1]/feed', 'https://[fd00::1]/feed',
    'https://[::ffff:127.0.0.1]/feed', 'https://[::ffff:10.0.0.1]/feed',
    'https://localhost/feed', 'https://service.localhost/feed', 'https://metadata.google.internal/feed',
    'https://printer.local/feed', 'https://nas.internal/feed', 'https://169.254.169.254./feed',
  ]) {
    assert.throws(() => assertRemoteHttpUrl(url, 'feed.url'), /ecosystem_watchlist_invalid/, url);
  }
  assert.equal(assertRemoteHttpUrl('https://172.15.255.255/feed', 'feed.url'), 'https://172.15.255.255/feed');
  assert.equal(assertRemoteHttpUrl('https://172.32.0.0/feed', 'feed.url'), 'https://172.32.0.0/feed');
  assert.equal(assertRemoteHttpUrl('https://example.com/feed.xml', 'feed.url'), 'https://example.com/feed.xml');
});

test('remote URLs are HTTPS-only, credentialess, default-port, and GitHub release endpoints are closed', () => {
  for (const url of [
    'http://example.com/feed', 'ftp://example.com/feed', 'https://user@example.com/feed',
    'https://user:pass@example.com/feed', 'https://example.com:8443/feed', 'https://example.com/feed#fragment',
  ]) assert.throws(() => assertRemoteHttpUrl(url, 'feed.url'), /ecosystem_watchlist_invalid/);
  assert.equal(assertRemoteHttpUrl('https://example.com:443/feed', 'feed.url'), 'https://example.com/feed');

  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), url: 'https://github.com/nodejs/node' })), /GitHub release/);
  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), url: 'https://api.github.com/repos/nodejs/node' })), /GitHub release/);
  assert.throws(() => validateWatchlist(watchlist({ ...githubSource(), url: 'https://api.github.com/repos/nodejs/node/releases?per_page=100' })), /GitHub release/);
  assert.doesNotThrow(() => validateWatchlist(watchlist(githubSource())));
});

test('type-specific fields are strict and local or second-brain paths are explicit', () => {
  const secondBrain = {
    id: 'bb-notes', type: 'second_brain_query', component: 'bb', query: 'bb release changelog',
    archive_path_env: 'DF_ARCHIVE_DB', limit: 3,
  };
  assert.doesNotThrow(() => validateWatchlist(watchlist(secondBrain)));
  assert.throws(() => validateWatchlist(watchlist({ ...secondBrain, archive_path: '/tmp/a.db' })), /exactly one/);
  assert.throws(() => validateWatchlist(watchlist({ ...secondBrain, archive_path_env: 'bad-name' })), /environment variable/);
  assert.throws(() => validateWatchlist(watchlist({ ...secondBrain, query: '' })), /query/);
  assert.throws(() => validateWatchlist(watchlist({ ...secondBrain, limit: 0 })), /limit/);

  const local = {
    id: 'herdr-local-sdk', type: 'local_sdk_diff', component: 'herdr-core', root_env: 'DF_HERDR_SDK_ROOT',
    files: ['updates/notes', 'herdr.d.ts', 'AGENTS.md'],
    cli: { command: 'hc', version_args: ['--version'], help_args: ['--help'] },
  };
  assert.doesNotThrow(() => validateWatchlist(watchlist(local)));
  assert.throws(() => validateWatchlist(watchlist({ ...local, root: '/tmp/herdr' })), /exactly one/);
  assert.throws(() => validateWatchlist(watchlist({ ...local, files: ['../AGENTS.md'] })), /relative/);
  assert.throws(() => validateWatchlist(watchlist({ ...local, files: ['/tmp/AGENTS.md'] })), /relative/);
  assert.throws(() => validateWatchlist(watchlist({ ...local, cli: { ...local.cli, command: 'sh' } })), /command/);
});
