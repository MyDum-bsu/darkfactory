import { lookup } from 'node:dns/promises';
import { ipScope, isIpAddress } from './net-utils.mjs';

export const ADVISORY_SCHEMA = 'df-security-advisory.v1';
export const HIT_SCHEMA = 'df-security-hit.v1';
export const CVE_HINT_SCHEMA = 'df-security-cve-hint.v1';

const CVE_PATTERN = /\bCVE-\d{4}-\d{4,7}\b/gi;
const CVE_EXACT = /^CVE-\d{4}-\d{4,7}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const NON_WHITESPACE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MAX_URL = 2048;
const MAX_FEED_BYTES = 16 * 1024 * 1024;

function invalid(message) {
  const error = new Error(`security_scout_invalid: ${message}`);
  error.code = 'security_scout_invalid';
  throw error;
}

function ssrf(message) {
  const error = new Error(`security_ssrf_blocked: ${message}`);
  error.code = 'security_ssrf_blocked';
  throw error;
}

function normalizedAdvisoryText(value, field, max) {
  if (typeof value !== 'string' || value.length > max || NON_WHITESPACE_CONTROL.test(value)) invalid(`${field} invalid`);
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function boundedAdvisorySummary(value, max = 4000) {
  if (typeof value !== 'string') return '';
  return value.replace(NON_WHITESPACE_CONTROL, ' ').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trimEnd();
}

function boundedText(value, field, max = 1000) {
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value)) invalid(`${field} invalid`);
  return value.trim();
}

export function normalizeComponentName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
}

function unsafeHostname(hostname) {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  if (!host || host.length > 253 || CONTROL.test(host)) return true;
  const unbracketed = host.replace(/^\[/, '').replace(/\]$/, '');
  if (isIpAddress(unbracketed)) return ipScope(unbracketed) !== 'public';
  if (['localhost', 'metadata', 'instance-data', 'metadata.google.internal'].includes(host)) return true;
  return ['.localhost', '.local', '.internal', '.lan', '.home.arpa'].some(suffix => host.endsWith(suffix));
}

export function assertPublicHttpUrl(value, field = 'url') {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_URL || CONTROL.test(value)) ssrf(`${field} must be a bounded URL`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    ssrf(`${field} must be a valid URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) ssrf(`${field} protocol is not http or https`);
  if (parsed.username || parsed.password) ssrf(`${field} must not contain credentials`);
  if (unsafeHostname(parsed.hostname)) ssrf(`${field} targets a local, private, link-local, or metadata address`);
  return parsed.href;
}

async function defaultResolveHost(hostname) {
  const rows = await lookup(hostname.replace(/^\[/, '').replace(/\]$/, ''), { all: true, verbatim: true });
  return rows.map(row => row.address);
}

function normalizedAddresses(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => typeof row === 'string' ? row : row?.address).filter(value => typeof value === 'string');
}

export async function assertResolvedPublicHttpUrl(value, resolveHost = defaultResolveHost) {
  const href = assertPublicHttpUrl(value);
  const parsed = new URL(href);
  const host = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '');
  if (isIpAddress(host)) return href;
  if (typeof resolveHost !== 'function') ssrf('DNS resolver dependency missing');
  let addresses;
  try {
    addresses = normalizedAddresses(await resolveHost(host));
  } catch {
    ssrf('DNS resolution failed closed');
  }
  if (addresses.length === 0 || addresses.some(address => !isIpAddress(address) || ipScope(address) !== 'public')) {
    ssrf('DNS resolution includes a non-public address');
  }
  return href;
}

async function defaultFetcher(url) {
  return fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15000) });
}

export function createGuardedFetcher(fetcher = defaultFetcher, { resolveHost = defaultResolveHost, maxRedirects = 3 } = {}) {
  if (typeof fetcher !== 'function') invalid('fetcher must be dependency-injected as a function');
  return async url => {
    let current = assertPublicHttpUrl(url);
    for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
      await assertResolvedPublicHttpUrl(current, resolveHost);
      const response = await fetcher(current, { redirect: 'manual' });
      const status = Number(response?.status);
      if (status >= 300 && status < 400 && typeof response?.headers?.get === 'function' && response.headers.get('location')) {
        if (redirects === maxRedirects) ssrf('too many redirects');
        current = assertPublicHttpUrl(new URL(response.headers.get('location'), current).href);
        continue;
      }
      if (!Number.isSafeInteger(status) || status < 200 || status >= 300) {
        const error = new Error(`security_feed_unavailable: HTTP ${Number.isSafeInteger(status) ? status : 'unknown'}`);
        error.code = 'security_feed_unavailable';
        throw error;
      }
      if (typeof response?.text !== 'function') invalid('fetcher response must expose text()');
      const text = await response.text();
      if (typeof text !== 'string' || text.length > MAX_FEED_BYTES) invalid('feed response missing or too large');
      return text;
    }
    ssrf('redirect resolution failed closed');
  };
}

export function extractCveIds(text) {
  return [...new Set(String(text ?? '').matchAll(CVE_PATTERN).map(match => match[0].toUpperCase()))];
}

function unique(values) {
  return [...new Set(values.map(normalizeComponentName).filter(Boolean))].sort();
}

function numberScore(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 10 ? number : null;
}

function scoreFromObject(row) {
  for (const key of ['cvss', 'cvssScore', 'cvss_score', 'baseScore', 'base_score', 'score']) {
    const score = numberScore(row?.[key]);
    if (score !== null) return score;
  }
  return null;
}

function attackVectorFromString(value) {
  const text = String(value ?? '');
  const match = text.match(/(?:^|\/)AV:([NALP])/i);
  if (!match) return null;
  return { N: 'NETWORK', A: 'ADJACENT_NETWORK', L: 'LOCAL', P: 'PHYSICAL' }[match[1].toUpperCase()] ?? null;
}

function packagesFrom(row) {
  const source = row?.packages ?? row?.affectedPackages ?? row?.affected_packages ?? [];
  const rows = Array.isArray(source)
    ? source
    : Object.entries(source).map(([name, value]) => ({ name, ...(value && typeof value === 'object' ? value : { fixed: value }) }));
  const packages = [];
  const fixedVersions = {};
  for (const item of rows) {
    const name = typeof item === 'string' ? item : item?.name ?? item?.package ?? item?.packageName;
    const normalized = normalizeComponentName(name);
    if (!normalized) continue;
    packages.push(normalized);
    const fixed = typeof item === 'object' && item !== null
      ? item.fixedVersion ?? item.fixed_version ?? item.fixed ?? item.version
      : null;
    if (typeof fixed === 'string' && fixed.trim()) fixedVersions[normalized] = fixed.trim();
  }
  return { packages: unique(packages), fixedVersions };
}

function normalizeAdvisory({
  cveId,
  source,
  title,
  summary,
  cvss,
  severity,
  attackVector,
  kev,
  publishedAt,
  packages,
  affectedComponents,
  fixedVersions,
  fixedVersionsByRelease,
  references,
}) {
  if (!/^CVE-\d{4}-\d{4,7}$/.test(cveId ?? '')) invalid('advisory CVE id invalid');
  const cleanTitle = normalizedAdvisoryText(String(title ?? cveId), 'advisory title', 400);
  const cleanSummary = boundedAdvisorySummary(summary);
  const fixed = {};
  for (const [name, version] of Object.entries(fixedVersions ?? {})) {
    const normalized = baseComponentName(name);
    if (normalized && typeof version === 'string' && version.trim() && version.length < 160 && !CONTROL.test(version)) fixed[normalized] = version.trim();
  }
  const fixedByRelease = {};
  if (fixedVersionsByRelease && typeof fixedVersionsByRelease === 'object' && !Array.isArray(fixedVersionsByRelease)) {
    for (const [release, versions] of Object.entries(fixedVersionsByRelease)) {
      const releaseName = normalizeComponentName(release);
      if (!releaseName || !versions || typeof versions !== 'object' || Array.isArray(versions)) continue;
      fixedByRelease[releaseName] = {};
      for (const [name, version] of Object.entries(versions)) {
        const normalized = baseComponentName(name);
        if (normalized && typeof version === 'string' && version.trim() && version.length < 160 && !CONTROL.test(version)) {
          fixedByRelease[releaseName][normalized] = version.trim();
        }
      }
    }
  }
  return {
    schema: ADVISORY_SCHEMA,
    trustBoundary: 'DATA_ONLY',
    executable: false,
    trust: 'authoritative',
    cveId,
    sourceId: boundedText(String(source?.id ?? 'unknown'), 'source id', 100),
    sourceType: boundedText(String(source?.type ?? 'unknown'), 'source type', 80),
    title: cleanTitle,
    summary: cleanSummary,
    cvss: numberScore(cvss),
    severity: typeof severity === 'string' ? severity.toLowerCase() : null,
    attackVector: attackVector ?? null,
    kev: kev === true,
    publishedAt: typeof publishedAt === 'string' ? publishedAt : null,
    packages: unique(packages ?? []),
    affectedComponents: unique(affectedComponents ?? []),
    fixedVersions: fixed,
    fixedVersionsByRelease: fixedByRelease,
    references: Array.isArray(references) ? references.filter(row => typeof row === 'string').slice(0, 8) : [],
  };
}

function rowsFromFeed(parsed) {
  if (Array.isArray(parsed)) return parsed;
  for (const key of ['notices', 'results', 'data', 'advisories', 'items']) {
    if (Array.isArray(parsed?.[key])) return parsed[key];
  }
  return parsed && typeof parsed === 'object' ? [parsed] : [];
}

function releasePackagesFrom(row) {
  const source = row?.release_packages;
  const packages = [];
  const fixedVersions = {};
  const fixedVersionsByRelease = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { packages, fixedVersions, fixedVersionsByRelease };
  const releasePriority = release => ({ noble: 0, jammy: 1, focal: 2, bionic: 3, xenial: 4 }[release] ?? 10);
  const releases = Object.keys(source).sort((a, b) => releasePriority(a) - releasePriority(b) || a.localeCompare(b));
  for (const release of releases) {
    const releaseName = normalizeComponentName(release);
    if (!releaseName) continue;
    fixedVersionsByRelease[releaseName] = {};
    for (const item of Array.isArray(source[release]) ? source[release] : []) {
      const normalized = normalizeComponentName(item?.name);
      const version = typeof item?.version === 'string' ? item.version.trim() : '';
      if (!normalized || !version) continue;
      packages.push(normalized);
      fixedVersionsByRelease[releaseName][normalized] ??= version;
      fixedVersions[normalized] ??= version;
    }
  }
  return { packages: unique(packages), fixedVersions, fixedVersionsByRelease };
}

function parseUbuntuUsn(text, source) {
  const parsed = JSON.parse(text);
  const advisories = [];
  for (const row of rowsFromFeed(parsed)) {
    const cveRows = [
      ...(Array.isArray(row?.cves) ? row.cves : []),
      ...(Array.isArray(row?.cve_ids) ? row.cve_ids : []),
      ...(Array.isArray(row?.cves_ids) ? row.cves_ids : []),
    ];
    const ids = [...new Set([
      ...cveRows.map(cve => typeof cve === 'string' ? cve : cve?.id ?? cve?.cve).filter(Boolean).map(value => String(value).toUpperCase()).filter(value => CVE_EXACT.test(value)),
      ...extractCveIds(`${row?.title ?? ''}\n${row?.summary ?? ''}\n${row?.description ?? ''}`),
    ])];
    const packageParts = packagesFrom(row);
    const releaseParts = releasePackagesFrom(row);
    const affectedPackages = unique([...packageParts.packages, ...releaseParts.packages]);
    for (const cveId of ids) {
      const cveRow = cveRows.find(cve => String(typeof cve === 'string' ? cve : cve?.id ?? cve?.cve ?? '').toUpperCase() === cveId);
      const cvss = typeof cveRow === 'object' && cveRow !== null ? scoreFromObject(cveRow) : null;
      advisories.push(normalizeAdvisory({
        cveId,
        source: { ...source, type: 'ubuntu_usn_json' },
        title: row?.title ?? row?.id ?? cveId,
        summary: row?.summary ?? row?.description ?? row?.overview ?? '',
        cvss: cvss ?? scoreFromObject(row),
        severity: row?.severity,
        attackVector: attackVectorFromString(row?.vector ?? row?.cvssVector),
        kev: false,
        publishedAt: row?.published ?? row?.publishedAt ?? row?.date,
        packages: affectedPackages.length ? affectedPackages : [source?.component],
        affectedComponents: affectedPackages.length ? affectedPackages : [source?.component],
        fixedVersions: { ...releaseParts.fixedVersions, ...packageParts.fixedVersions },
        fixedVersionsByRelease: releaseParts.fixedVersionsByRelease,
        references: row?.references ?? (row?.url ? [row.url] : []),
      }));
    }
  }
  return advisories;
}

function parseCisaKev(text, source) {
  const parsed = JSON.parse(text);
  const rows = Array.isArray(parsed?.vulnerabilities) ? parsed.vulnerabilities : [];
  return rows.map(row => {
    const product = normalizeComponentName(row?.product);
    return normalizeAdvisory({
      cveId: String(row?.cveID ?? '').toUpperCase(),
      source: { ...source, type: 'cisa_kev_json' },
      title: row?.vulnerabilityName ?? row?.cveID,
      summary: row?.shortDescription ?? '',
      cvss: null,
      severity: 'critical',
      attackVector: 'NETWORK',
      kev: true,
      publishedAt: row?.dateAdded,
      packages: [product],
      affectedComponents: [product, row?.vendorProject].filter(Boolean),
      fixedVersions: {},
      references: row?.notes ? [row.notes] : [],
    });
  });
}

function metricsFromNvd(cve) {
  const metrics = cve?.metrics ?? {};
  const rows = [];
  for (const key of ['cvssMetricV40', 'cvssMetricV31', 'cvssMetricV30', 'cvssMetricV2']) {
    for (const metric of Array.isArray(metrics[key]) ? metrics[key] : []) rows.push(metric);
  }
  return rows;
}

function collectCpeProducts(value, out = []) {
  if (Array.isArray(value)) {
    for (const row of value) collectCpeProducts(row, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if (typeof value.criteria === 'string' && value.criteria.startsWith('cpe:2.3:')) {
    const product = value.criteria.split(':')[4];
    if (product && product !== '*') out.push(product);
  }
  for (const row of Object.values(value)) {
    if (row && typeof row === 'object') collectCpeProducts(row, out);
  }
  return out;
}

function parseNvd(text, source) {
  const parsed = JSON.parse(text);
  const rows = Array.isArray(parsed?.vulnerabilities) ? parsed.vulnerabilities : [];
  return rows.map(row => {
    const cve = row?.cve ?? row;
    const metricRows = metricsFromNvd(cve);
    const scores = metricRows.map(metric => numberScore(metric?.cvssData?.baseScore ?? metric?.baseScore)).filter(score => score !== null);
    const vector = metricRows.map(metric => metric?.cvssData?.vectorString ?? metric?.vectorString).find(Boolean);
    const description = Array.isArray(cve?.descriptions)
      ? cve.descriptions.find(item => item?.lang === 'en')?.value ?? cve.descriptions[0]?.value
      : cve?.description;
    const products = collectCpeProducts(cve?.configurations);
    return normalizeAdvisory({
      cveId: String(cve?.id ?? '').toUpperCase(),
      source: { ...source, type: 'nvd_json' },
      title: cve?.id ?? 'NVD advisory',
      summary: description ?? '',
      cvss: scores.length ? Math.max(...scores) : null,
      severity: metricRows[0]?.cvssData?.baseSeverity ?? metricRows[0]?.baseSeverity,
      attackVector: attackVectorFromString(vector),
      kev: false,
      publishedAt: cve?.published,
      packages: products,
      affectedComponents: products,
      fixedVersions: {},
      references: Array.isArray(cve?.references) ? cve.references.map(item => item?.url).filter(Boolean) : [],
    });
  });
}

function parseNodeSecurity(text, source) {
  const parsed = JSON.parse(text);
  let rows = rowsFromFeed(parsed);
  if (rows.length === 1 && rows[0] === parsed && !Array.isArray(parsed?.cve)) {
    rows = Object.values(parsed).filter(row => row && typeof row === 'object' && !Array.isArray(row));
  }
  const advisories = [];
  for (const row of rows) {
    const ids = [...new Set([
      ...(Array.isArray(row?.cve) ? row.cve.map(value => String(value).toUpperCase()).filter(value => CVE_EXACT.test(value)) : []),
      ...extractCveIds(`${Array.isArray(row?.cve) ? row.cve.join(' ') : row?.cve ?? ''}\n${row?.title ?? ''}\n${row?.summary ?? ''}\n${row?.description ?? ''}\n${row?.overview ?? ''}`),
    ])];
    for (const cveId of ids) {
      const vector = row?.vector ?? row?.cvssVector ?? row?.cvss_vector;
      advisories.push(normalizeAdvisory({
        cveId,
        source: { ...source, type: 'node_security_json' },
        title: row?.title ?? cveId,
        summary: row?.summary ?? row?.description ?? row?.overview ?? '',
        cvss: scoreFromObject(row),
        severity: row?.severity,
        attackVector: attackVectorFromString(vector),
        kev: false,
        publishedAt: row?.publishedAt ?? row?.date,
        packages: [source?.component ?? 'node'],
        affectedComponents: [source?.component ?? 'node', 'nodejs'],
        fixedVersions: row?.fixedVersion ? { node: String(row.fixedVersion) } : {},
        references: row?.url ? [row.url] : [],
      }));
    }
  }
  return advisories;
}

export function parseSecurityFeed(type, text, source = {}) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_FEED_BYTES) invalid('feed body invalid');
  try {
    if (type === 'ubuntu_usn_json') return parseUbuntuUsn(text, source);
    if (type === 'cisa_kev_json') return parseCisaKev(text, source);
    if (type === 'nvd_json') return parseNvd(text, source);
    if (type === 'node_security_json') return parseNodeSecurity(text, source);
  } catch (error) {
    if (error?.code === 'security_scout_invalid') throw error;
    invalid(`unable to parse ${type}`);
  }
  invalid(`unsupported feed type ${type}`);
}

function decodeEntities(text) {
  return text.replace(/&(#x?[\da-f]+|amp|lt|gt|quot|apos);/gi, (entity, body) => {
    const lower = body.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const radix = lower.startsWith('#x') ? 16 : 10;
    const value = Number.parseInt(lower.replace(/^#x?/, ''), radix);
    return Number.isSafeInteger(value) && value >= 32 && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
  });
}

export function extractCveHintsFromHtml(html, source = {}) {
  if (typeof html !== 'string' || html.length > MAX_FEED_BYTES) invalid('hint HTML invalid');
  const withoutActiveContent = html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const plainText = decodeEntities(withoutActiveContent.replace(/<[^>]*>/g, ' '));
  const sourceId = boundedText(String(source?.id ?? 'unknown-hint-source'), 'hint source id', 100);
  return extractCveIds(plainText).map(cveId => ({
    schema: CVE_HINT_SCHEMA,
    trustBoundary: 'DATA_ONLY',
    executable: false,
    trust: 'untrusted',
    cveId,
    sourceId,
  }));
}

const DEFAULT_COMPONENT_ALIASES = Object.freeze({
  kernel: ['linux', 'linux-kernel', 'linux-image', 'linux-image-gcp'],
  'linux-image-gcp': ['kernel', 'linux', 'linux-kernel', 'linux-image', 'linux-gcp'],
  node: ['nodejs', 'node-js'],
  nodejs: ['node', 'node-js'],
  docker: ['docker-ce', 'docker-io', 'docker-engine', 'moby'],
  'docker-ce': ['docker', 'docker-engine'],
  'docker-engine': ['docker', 'docker-ce'],
  openssh: ['openssh-server', 'ssh'],
  'openssh-server': ['openssh', 'ssh'],
  sqlite: ['sqlite3'],
  sqlite3: ['sqlite'],
  tailscale: ['tailscaled'],
  tailscaled: ['tailscale'],
});

function watchlistAliases(watchlist) {
  const map = new Map();
  for (const row of Array.isArray(watchlist?.components) ? watchlist.components : []) {
    const names = [row?.id, row?.package, ...(Array.isArray(row?.aliases) ? row.aliases : [])].map(normalizeComponentName).filter(Boolean);
    for (const name of names) {
      if (!map.has(name)) map.set(name, new Set());
      for (const alias of names) map.get(name).add(alias);
    }
  }
  return map;
}

export function baseComponentName(value) {
  return normalizeComponentName(value).replace(/-\d+(?:-\d+)*(?=-|$)/g, '');
}

function aliasesFor(value, aliasMap) {
  const normalized = normalizeComponentName(value);
  const base = baseComponentName(value);
  const out = new Set([normalized, base, ...(DEFAULT_COMPONENT_ALIASES[normalized] ?? []).map(normalizeComponentName), ...(DEFAULT_COMPONENT_ALIASES[base] ?? []).map(normalizeComponentName)]);
  for (const alias of aliasMap.get(normalized) ?? []) out.add(alias);
  for (const alias of aliasMap.get(base) ?? []) out.add(alias);
  return [...out].filter(Boolean);
}

function componentsOverlap(left, right, aliasMap) {
  const leftAliases = new Set(aliasesFor(left, aliasMap));
  return aliasesFor(right, aliasMap).some(alias => leftAliases.has(alias));
}

const KERNEL_COMPONENT_NAMES = new Set(['kernel', 'linux', 'linux-kernel', 'linux-image', 'linux-image-gcp', 'linux-gcp']);

export function isKernelComponent(value) {
  const normalized = normalizeComponentName(value);
  return KERNEL_COMPONENT_NAMES.has(normalized) || KERNEL_COMPONENT_NAMES.has(baseComponentName(normalized));
}

export function defaultComponentAliases(value) {
  return aliasesFor(value, new Map());
}

function advisoryComponents(advisory) {
  return unique([
    ...(advisory?.packages ?? []),
    ...(advisory?.affectedComponents ?? []),
  ]);
}

function severeEnough(advisory, priorCveIds = new Set()) {
  return advisory?.kev === true || numberScore(advisory?.cvss) >= 8.5 || priorCveIds.has(advisory?.cveId);
}

function cveIdSet(values) {
  return new Set((Array.isArray(values) ? values : []).filter(value => /^CVE-\d{4}-\d{4,7}$/.test(value ?? '')));
}

function canonicalInventoryComponent(packageName, watchlist, aliasMap) {
  for (const row of Array.isArray(watchlist?.components) ? watchlist.components : []) {
    const names = [row?.id, row?.package, ...(Array.isArray(row?.aliases) ? row.aliases : [])];
    if (names.some(name => componentsOverlap(name, packageName, aliasMap))) return normalizeComponentName(row?.id ?? packageName);
  }
  return baseComponentName(packageName);
}

export function filterActionableAdvisories(advisories, inventory, watchlist = {}, { priorCveIds = [] } = {}) {
  if (!Array.isArray(advisories) || !inventory || typeof inventory !== 'object' || !Array.isArray(inventory.hosts)) invalid('advisories and inventory hosts are required');
  const aliasMap = watchlistAliases(watchlist);
  const prior = cveIdSet(priorCveIds);
  const hits = [];
  const seen = new Set();
  for (const advisory of advisories) {
    if (!advisory || advisory.trust !== 'authoritative' || !severeEnough(advisory, prior)) continue;
    const components = advisoryComponents(advisory);
    for (const host of inventory.hosts) {
      if (!host || typeof host !== 'object') continue;
      for (const [packageName, packageVersion] of Object.entries(host.packages ?? {})) {
        const matched = components.some(component => componentsOverlap(component, packageName, aliasMap));
        if (!matched) continue;
        const kernelMatch = isKernelComponent(packageName) || components.some(component => isKernelComponent(component));
        const component = canonicalInventoryComponent(packageName, watchlist, aliasMap);
        const key = `${advisory.cveId}\u0000${host.hostId}\u0000${component}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          schema: HIT_SCHEMA,
          trustBoundary: 'DATA_ONLY',
          executable: false,
          cveId: advisory.cveId,
          hostId: host.hostId,
          component,
          packageName: normalizeComponentName(packageName),
          componentAliases: aliasesFor(component, aliasMap).sort(),
          installedVersion: kernelMatch ? host.kernelVersion : packageVersion,
          advisory,
          host,
        });
      }
    }
  }
  return hits;
}

function mergeVersionMap(left, right) {
  const out = { ...left };
  for (const [key, value] of Object.entries(right ?? {})) out[key] ??= value;
  return out;
}

function mergeReleaseVersionMap(left, right) {
  const out = { ...left };
  for (const [release, versions] of Object.entries(right ?? {})) {
    out[release] = mergeVersionMap(out[release] ?? {}, versions);
  }
  return out;
}

function severityRank(value) {
  return { critical: 4, high: 3, medium: 2, low: 1 }[String(value ?? '').toLowerCase()] ?? 0;
}

function mergeTwoAdvisories(left, right) {
  const scores = [left.cvss, right.cvss].filter(score => typeof score === 'number');
  const sourceIds = [...new Set([...(left.sourceIds ?? [left.sourceId]), ...(right.sourceIds ?? [right.sourceId])])].sort();
  return {
    ...left,
    sourceIds,
    title: String(right.title ?? '').length > String(left.title ?? '').length ? right.title : left.title,
    summary: String(right.summary ?? '').length > String(left.summary ?? '').length ? right.summary : left.summary,
    cvss: scores.length ? Math.max(...scores) : null,
    severity: severityRank(right.severity) > severityRank(left.severity) ? right.severity : left.severity,
    attackVector: left.attackVector === 'NETWORK' || right.attackVector === 'NETWORK'
      ? 'NETWORK'
      : left.attackVector ?? right.attackVector ?? null,
    kev: left.kev === true || right.kev === true,
    publishedAt: [left.publishedAt, right.publishedAt].filter(Boolean).sort()[0] ?? null,
    packages: unique([...(left.packages ?? []), ...(right.packages ?? [])]),
    affectedComponents: unique([...(left.affectedComponents ?? []), ...(right.affectedComponents ?? [])]),
    fixedVersions: mergeVersionMap(left.fixedVersions, right.fixedVersions),
    fixedVersionsByRelease: mergeReleaseVersionMap(left.fixedVersionsByRelease, right.fixedVersionsByRelease),
    references: [...new Set([...(left.references ?? []), ...(right.references ?? [])])].slice(0, 8),
  };
}

export function mergeAdvisoriesByCve(advisories) {
  const groups = new Map();
  for (const advisory of advisories) {
    if (!advisory?.cveId) continue;
    groups.set(advisory.cveId, groups.has(advisory.cveId) ? mergeTwoAdvisories(groups.get(advisory.cveId), advisory) : { ...advisory, sourceIds: [advisory.sourceId] });
  }
  return [...groups.values()].sort((a, b) => a.cveId.localeCompare(b.cveId));
}

function scanFeedUrl(feed, now) {
  const href = assertPublicHttpUrl(feed.url);
  if (feed.type !== 'nvd_json' || feed.windowDays === undefined) return href;
  const endTime = Date.parse(typeof now === 'function' ? now() : now ?? new Date().toISOString());
  if (!Number.isFinite(endTime) || !Number.isSafeInteger(feed.windowDays) || feed.windowDays < 1 || feed.windowDays > 120) invalid('NVD scan window invalid');
  const end = new Date(endTime);
  const start = new Date(endTime - feed.windowDays * 24 * 60 * 60 * 1000);
  const url = new URL(href);
  const stamp = date => date.toISOString().replace(/\.\d{3}Z$/, '.000Z');
  url.searchParams.set('pubStartDate', stamp(start));
  url.searchParams.set('pubEndDate', stamp(end));
  return url.href;
}

export async function scanSecurityFeeds({ watchlist, inventory, fetcher, resolveHost, now = () => new Date().toISOString(), priorCveIds = [] } = {}) {
  if (!watchlist || typeof watchlist !== 'object') invalid('watchlist is required');
  if (!inventory || typeof inventory !== 'object') invalid('inventory is required');
  const guarded = createGuardedFetcher(fetcher ?? defaultFetcher, { resolveHost });
  const advisories = [];
  for (const feed of Array.isArray(watchlist.feeds) ? watchlist.feeds : []) {
    const body = await guarded(scanFeedUrl(feed, now));
    if (feed.type === 'nvd_json') {
      let page = null;
      try { page = JSON.parse(body); } catch {}
      const rowCount = Array.isArray(page?.vulnerabilities) ? page.vulnerabilities.length : 0;
      const startIndex = Number.isSafeInteger(page?.startIndex) ? page.startIndex : 0;
      const totalResults = Number.isSafeInteger(page?.totalResults) ? page.totalResults : rowCount;
      if (startIndex + rowCount < totalResults) {
        const error = new Error('security_feed_truncated: NVD window exceeds one closed page');
        error.code = 'security_feed_truncated';
        throw error;
      }
    }
    advisories.push(...parseSecurityFeed(feed.type, body, feed));
  }
  const hints = [];
  const hintErrors = [];
  for (const source of Array.isArray(watchlist.hintSources) ? watchlist.hintSources : []) {
    try {
      const body = await guarded(source.url);
      hints.push(...extractCveHintsFromHtml(body, source));
    } catch (error) {
      hintErrors.push({ sourceId: source.id ?? 'unknown', code: error?.code ?? 'security_hint_fetch_failed' });
    }
  }
  const hintSourceIds = new Map();
  for (const hint of hints) {
    if (!hintSourceIds.has(hint.cveId)) hintSourceIds.set(hint.cveId, new Set());
    hintSourceIds.get(hint.cveId).add(hint.sourceId);
  }
  const mergedAdvisories = mergeAdvisoriesByCve(advisories);
  const correlated = mergedAdvisories.map(advisory => ({
    ...advisory,
    hintSourceIds: [...(hintSourceIds.get(advisory.cveId) ?? [])].sort(),
  }));
  const hits = filterActionableAdvisories(correlated, inventory, watchlist, { priorCveIds });
  const generatedAt = typeof now === 'function' ? now() : now;
  return {
    schema: 'df-security-scout-result.v1',
    trustBoundary: 'DATA_ONLY',
    executable: false,
    generatedAt,
    advisories: correlated,
    hints,
    hintErrors,
    hits,
  };
}
