import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { assertPublicHttpUrl, normalizeComponentName } from './scout.mjs';

export const SECURITY_WATCHLIST_SCHEMA = 'df-security-watchlist.v1';

const CONTROL = /[\u0000-\u001f\u007f]/;
const ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
const FEED_TYPES = new Set(['ubuntu_usn_json', 'cisa_kev_json', 'nvd_json', 'node_security_json']);

function invalid(message) {
  const error = new Error(`security_watchlist_invalid: ${message}`);
  error.code = 'security_watchlist_invalid';
  throw error;
}

function record(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${field} must be an object`);
}

function text(value, field, max = 180) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || CONTROL.test(value)) invalid(`${field} invalid`);
  return value.trim();
}

function exactKeys(row, allowed, field) {
  const set = new Set(allowed);
  for (const key of Object.keys(row)) {
    if (!set.has(key)) invalid(`unknown ${field} key ${key}`);
  }
}

function validateComponent(row, index) {
  record(row, `components[${index}]`);
  exactKeys(row, ['id', 'package', 'aliases', 'critical'], `components[${index}]`);
  const id = text(row.id, `components[${index}].id`, 90);
  if (!ID.test(id)) invalid(`components[${index}].id invalid`);
  const packageName = normalizeComponentName(text(row.package, `components[${index}].package`, 120));
  if (!packageName) invalid(`components[${index}].package invalid`);
  if (!Array.isArray(row.aliases) || row.aliases.length === 0 || row.aliases.length > 24) invalid(`components[${index}].aliases invalid`);
  const aliases = row.aliases.map((alias, aliasIndex) => {
    const normalized = normalizeComponentName(text(alias, `components[${index}].aliases[${aliasIndex}]`, 120));
    if (!normalized) invalid(`components[${index}].aliases[${aliasIndex}] invalid`);
    return normalized;
  });
  return {
    id,
    package: packageName,
    aliases: [...new Set([id, packageName, ...aliases])].sort(),
    critical: row.critical !== false,
  };
}

function validateFeed(row, index) {
  record(row, `feeds[${index}]`);
  exactKeys(row, ['id', 'type', 'url', 'trust', 'component', 'windowDays'], `feeds[${index}]`);
  const id = text(row.id, `feeds[${index}].id`, 100);
  if (!ID.test(id)) invalid(`feeds[${index}].id invalid`);
  if (!FEED_TYPES.has(row.type)) invalid(`feeds[${index}].type unsupported`);
  if (row.trust !== 'authoritative') invalid(`feeds[${index}] must be authoritative`);
  const out = {
    id,
    type: row.type,
    url: assertPublicHttpUrl(row.url, `feeds[${index}].url`),
    trust: 'authoritative',
  };
  if (row.component !== undefined) out.component = normalizeComponentName(text(row.component, `feeds[${index}].component`, 120));
  if (row.windowDays !== undefined) {
    if (!Number.isSafeInteger(row.windowDays) || row.windowDays < 1 || row.windowDays > 120) invalid(`feeds[${index}].windowDays invalid`);
    out.windowDays = row.windowDays;
  }
  return out;
}

function validateHintSource(row, index) {
  record(row, `hintSources[${index}]`);
  exactKeys(row, ['id', 'type', 'url', 'trust', 'dataOnly', 'executable'], `hintSources[${index}]`);
  const id = text(row.id, `hintSources[${index}].id`, 100);
  if (!ID.test(id)) invalid(`hintSources[${index}].id invalid`);
  if (row.type !== 'telegram_public_html') invalid(`hintSources[${index}].type unsupported`);
  if (row.trust !== 'untrusted') invalid(`hintSources[${index}] must remain untrusted`);
  if (row.dataOnly !== true || row.executable !== false) invalid(`hintSources[${index}] trust envelope invalid`);
  return {
    id,
    type: row.type,
    url: assertPublicHttpUrl(row.url, `hintSources[${index}].url`),
    trust: 'untrusted',
    dataOnly: true,
    executable: false,
  };
}

function validateHost(row, index) {
  record(row, `hosts[${index}]`);
  exactKeys(row, ['id', 'sshTarget'], `hosts[${index}]`);
  const id = text(row.id, `hosts[${index}].id`, 80);
  if (!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(id)) invalid(`hosts[${index}].id invalid`);
  const out = { id };
  if (row.sshTarget !== undefined) {
    const target = text(row.sshTarget, `hosts[${index}].sshTarget`, 180);
    if (/\s|^-/.test(target)) invalid(`hosts[${index}].sshTarget invalid`);
    out.sshTarget = target;
  }
  return out;
}

export function validateSecurityWatchlist(value) {
  record(value, 'watchlist');
  exactKeys(value, ['schema', 'components', 'feeds', 'hintSources', 'hosts'], 'watchlist');
  if (value.schema !== SECURITY_WATCHLIST_SCHEMA) invalid('schema mismatch');
  if (!Array.isArray(value.components) || value.components.length === 0) invalid('components must be a non-empty array');
  if (!Array.isArray(value.feeds) || value.feeds.length === 0) invalid('feeds must be a non-empty array');
  if (!Array.isArray(value.hintSources)) invalid('hintSources must be an array');
  if (!Array.isArray(value.hosts)) invalid('hosts must be an array');
  const components = value.components.map(validateComponent);
  const feeds = value.feeds.map(validateFeed);
  const hintSources = value.hintSources.map(validateHintSource);
  const hosts = value.hosts.map(validateHost);
  for (const [field, rows] of [['components', components], ['feeds', feeds], ['hintSources', hintSources], ['hosts', hosts]]) {
    const ids = rows.map(row => row.id);
    if (new Set(ids).size !== ids.length) invalid(`${field} contains duplicate id`);
  }
  return { schema: SECURITY_WATCHLIST_SCHEMA, components, feeds, hintSources, hosts };
}

export async function loadSecurityWatchlist(path = new URL('../../config/security-watchlist.yaml', import.meta.url)) {
  const body = await readFile(path, 'utf8');
  return validateSecurityWatchlist(parse(body));
}
