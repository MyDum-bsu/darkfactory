import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ipScope, isIpAddress, isPubliclyExposedListenerAddress } from './net-utils.mjs';

export const INVENTORY_SCHEMA = 'df-fleet-security-inventory.v1';

const execFileAsync = promisify(execFile);
const HOST_ID = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const INTERFACE_NAME = /^[A-Za-z0-9_.:-]{1,32}$/;
const KERNEL_MODULE = /^[A-Za-z0-9_-]{1,80}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const HOST_KEYS = new Set(['hostId', 'kernelVersion', 'osRelease', 'packages', 'interfaces', 'listeners', 'kernelModules']);

function invalid(message) {
  const error = new Error(`inventory_invalid: ${message}`);
  error.code = 'inventory_invalid';
  throw error;
}

function cleanText(value, field, max = 240) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || CONTROL.test(value)) invalid(`${field} must be bounded text`);
  return value.trim();
}

function isoTime(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) invalid('collectedAt must be an exact ISO timestamp');
  return value;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function exactKeys(record, allowed, field) {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) invalid(`${field} contains unknown key ${key}`);
  }
}

function normalizeOsRelease(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('osRelease must be an object');
  exactKeys(value, new Set(['id', 'versionId', 'prettyName', 'codename']), 'osRelease');
  const out = {
    id: cleanText(value.id, 'osRelease.id', 80).toLowerCase(),
    versionId: cleanText(value.versionId, 'osRelease.versionId', 80),
    prettyName: cleanText(value.prettyName, 'osRelease.prettyName', 160),
  };
  if (value.codename !== undefined) out.codename = cleanText(value.codename, 'osRelease.codename', 80).toLowerCase();
  return out;
}

function normalizePackages(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('packages must be an object');
  const out = {};
  for (const [name, version] of Object.entries(value)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9+._:-]{0,100}$/.test(name)) invalid('package name invalid');
    out[name] = cleanText(version, `packages.${name}`, 120);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function normalizeInterface(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(`interfaces[${index}] must be an object`);
  exactKeys(row, new Set(['name', 'ipv6Enabled', 'addresses']), `interfaces[${index}]`);
  if (!INTERFACE_NAME.test(row.name ?? '')) invalid(`interfaces[${index}].name invalid`);
  if (typeof row.ipv6Enabled !== 'boolean') invalid(`interfaces[${index}].ipv6Enabled must be boolean`);
  if (!Array.isArray(row.addresses)) invalid(`interfaces[${index}].addresses must be an array`);
  const addresses = row.addresses.map((address, addressIndex) => {
    if (!address || typeof address !== 'object' || Array.isArray(address)) invalid(`interfaces[${index}].addresses[${addressIndex}] must be an object`);
    exactKeys(address, new Set(['family', 'address', 'scope']), `interfaces[${index}].addresses[${addressIndex}]`);
    if (!['inet', 'inet6'].includes(address.family)) invalid(`interfaces[${index}].addresses[${addressIndex}].family invalid`);
    if (!isIpAddress(address.address)) invalid(`interfaces[${index}].addresses[${addressIndex}].address invalid`);
    const scope = address.scope ?? ipScope(address.address);
    if (!['public', 'private', 'loopback', 'tailscale', 'link-local', 'documentation', 'reserved', 'multicast'].includes(scope)) invalid('interface address scope invalid');
    return { family: address.family, address: address.address, scope };
  });
  return { name: row.name, ipv6Enabled: row.ipv6Enabled, addresses };
}

function normalizeListener(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(`listeners[${index}] must be an object`);
  exactKeys(row, new Set(['protocol', 'address', 'port', 'process', 'scope']), `listeners[${index}]`);
  if (!['tcp', 'udp'].includes(row.protocol)) invalid(`listeners[${index}].protocol invalid`);
  if (row.address !== '*' && !isIpAddress(row.address)) invalid(`listeners[${index}].address must be an IP address or wildcard`);
  if (!Number.isSafeInteger(row.port) || row.port < 1 || row.port > 65535) invalid(`listeners[${index}].port invalid`);
  const scope = row.scope ?? (row.address === '*' || isPubliclyExposedListenerAddress(row.address) ? 'public' : ipScope(row.address));
  if (!['public', 'private', 'loopback', 'tailscale', 'link-local', 'documentation', 'reserved', 'multicast'].includes(scope)) invalid('listener scope invalid');
  const out = { protocol: row.protocol, address: row.address, port: row.port, scope };
  if (row.process !== undefined) out.process = cleanText(row.process, `listeners[${index}].process`, 120);
  return out;
}

function normalizeHost(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(`hosts[${index}] must be an object`);
  exactKeys(row, HOST_KEYS, `hosts[${index}]`);
  if (!HOST_ID.test(row.hostId ?? '')) invalid(`hosts[${index}].hostId invalid`);
  if (!Array.isArray(row.kernelModules) || row.kernelModules.some(module => !KERNEL_MODULE.test(module ?? ''))) invalid('kernelModules invalid');
  return {
    hostId: row.hostId,
    kernelVersion: cleanText(row.kernelVersion, `hosts[${index}].kernelVersion`, 120),
    osRelease: normalizeOsRelease(row.osRelease),
    packages: normalizePackages(row.packages ?? {}),
    interfaces: (row.interfaces ?? []).map(normalizeInterface),
    listeners: (row.listeners ?? []).map(normalizeListener),
    kernelModules: [...new Set(row.kernelModules)].sort(),
  };
}

export function normalizeInventory(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('inventory must be an object');
  exactKeys(value, new Set(['schema', 'collectedAt', 'hosts']), 'inventory');
  if (value.schema !== INVENTORY_SCHEMA) invalid('schema mismatch');
  isoTime(value.collectedAt);
  if (!Array.isArray(value.hosts)) invalid('hosts must be an array');
  const hosts = value.hosts.map(normalizeHost);
  const ids = new Set();
  for (const host of hosts) {
    if (ids.has(host.hostId)) invalid(`duplicate hostId ${host.hostId}`);
    ids.add(host.hostId);
  }
  return clone({ schema: INVENTORY_SCHEMA, collectedAt: value.collectedAt, hosts });
}

function unquoteOsValue(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replaceAll('\\"', '"');
  return trimmed;
}

export function parseOsRelease(text) {
  const rows = {};
  for (const line of String(text).split('\n')) {
    if (!line || line.trim().startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    rows[line.slice(0, equals)] = unquoteOsValue(line.slice(equals + 1));
  }
  const out = {
    id: rows.ID || 'unknown',
    versionId: rows.VERSION_ID || 'unknown',
    prettyName: rows.PRETTY_NAME || rows.NAME || 'unknown',
  };
  const codename = rows.VERSION_CODENAME ?? rows.UBUNTU_CODENAME;
  if (codename) out.codename = codename.toLowerCase();
  return out;
}

export function parseDpkgPackages(text) {
  const packages = {};
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const [name, version] = line.split('\t');
    if (name && version) packages[name] = version;
  }
  return packages;
}

export function parseIpAddressJson(text) {
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    invalid('ip address output is not JSON');
  }
  if (!Array.isArray(rows)) invalid('ip address output must be an array');
  return rows.map(row => {
    const addresses = (Array.isArray(row.addr_info) ? row.addr_info : [])
      .filter(address => ['inet', 'inet6'].includes(address?.family) && typeof address.local === 'string')
      .map(address => ({ family: address.family, address: address.local, scope: ipScope(address.local) }));
    return {
      name: String(row.ifname ?? ''),
      ipv6Enabled: addresses.some(address => address.family === 'inet6'),
      addresses,
    };
  }).filter(row => row.name);
}

function splitListenAddress(value) {
  const bracket = value.match(/^\[([^\]]+)\]:(\d+|\*)$/);
  if (bracket) return { address: bracket[1], portText: bracket[2] };
  const index = value.lastIndexOf(':');
  if (index <= 0) return null;
  return { address: value.slice(0, index), portText: value.slice(index + 1) };
}

export function parseListeners(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || !['tcp', 'udp'].includes(parts[0]) || !['LISTEN', 'UNCONN'].some(state => parts[1].startsWith(state))) continue;
    const local = splitListenAddress(parts[4]);
    if (!local || !/^\d+$/.test(local.portText)) continue;
    const port = Number(local.portText);
    if ((local.address !== '*' && !isIpAddress(local.address)) || port < 1 || port > 65535) continue;
    const processMatch = line.match(/users:\(\("([^"]+)"/);
    rows.push({
      protocol: parts[0],
      address: local.address,
      port,
      process: processMatch?.[1],
      scope: local.address === '*' || isPubliclyExposedListenerAddress(local.address) ? 'public' : ipScope(local.address),
    });
  }
  return rows;
}

export function parseLsmod(text) {
  return String(text).split('\n')
    .slice(1)
    .map(line => line.trim().split(/\s+/)[0])
    .filter(name => KERNEL_MODULE.test(name ?? ''));
}

function commandOutput(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && typeof result.stdout === 'string') return result.stdout;
  if (result && typeof result === 'object' && typeof result.stderr === 'string' && result.stderr.trim()) return result.stderr;
  return '';
}

async function runReadOnly(runner, host, command, args, { optional = false } = {}) {
  try {
    return commandOutput(await runner(command, args, { host }));
  } catch (error) {
    if (optional) return '';
    const wrapped = new Error(`inventory_collect_failed: ${command} failed for ${host.id ?? host.hostId ?? 'local'}`);
    wrapped.code = 'inventory_collect_failed';
    wrapped.cause = error;
    throw wrapped;
  }
}

function versionFromCommand(text, pattern) {
  const match = String(text).match(pattern);
  return match?.[1] ?? null;
}

function validateSshTarget(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 253 || CONTROL.test(value) || /\s/.test(value) || value.startsWith('-')) {
    invalid('sshTarget invalid');
  }
  return value;
}

function posixSingleQuote(value) {
  const quote = String.fromCharCode(39);
  const text = String(value);
  return quote + text.replaceAll(quote, quote + '\\' + quote + quote) + quote;
}

export function createLocalCommandRunner({ execFileImpl = execFileAsync } = {}) {
  return async (command, args = [], { host } = {}) => {
    if (!/^[a-z][a-z0-9+.-]{0,80}$/.test(command ?? '')) invalid('inventory command invalid');
    const hasTarget = host?.sshTarget !== undefined && host?.sshTarget !== null;
    const target = hasTarget ? validateSshTarget(host.sshTarget) : null;
    const actualCommand = target ? 'ssh' : command;
    const actualArgs = target
      ? [
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=yes',
        '--', target, [command, ...args.map(posixSingleQuote)].join(' '),
      ]
      : args;
    const result = await execFileImpl(actualCommand, actualArgs, { encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

export async function collectHostInventory({ host = { id: 'local' }, runner = createLocalCommandRunner(), now = () => new Date().toISOString() } = {}) {
  if (typeof runner !== 'function') invalid('runner must be dependency-injected as a function');
  const hostId = host.id ?? host.hostId ?? 'local';
  if (!HOST_ID.test(hostId)) invalid('host id invalid');
  const kernelVersion = (await runReadOnly(runner, host, 'uname', ['-r'])).trim();
  const osRelease = parseOsRelease(await runReadOnly(runner, host, 'cat', ['/etc/os-release']));
  const packages = parseDpkgPackages(await runReadOnly(runner, host, 'dpkg-query', ['-W', '-f=${Package}\\t${Version}\\n']));
  const nodeVersion = versionFromCommand(await runReadOnly(runner, host, 'node', ['--version'], { optional: true }), /^v(\d+\.\d+\.\d+)/);
  if (nodeVersion) packages.nodejs = nodeVersion;
  const dockerVersion = versionFromCommand(await runReadOnly(runner, host, 'docker', ['--version'], { optional: true }), /version (\d+\.\d+\.\d+)/);
  if (dockerVersion && !packages['docker-ce'] && !packages['docker.io']) packages.docker = dockerVersion;
  const tailscaleVersion = versionFromCommand(await runReadOnly(runner, host, 'tailscale', ['version'], { optional: true }), /^(\d+\.\d+\.\d+)/m);
  if (tailscaleVersion && !packages.tailscale) packages.tailscale = tailscaleVersion;
  const sqliteVersion = versionFromCommand(await runReadOnly(runner, host, 'sqlite3', ['--version'], { optional: true }), /^(\d+\.\d+\.\d+)/);
  if (sqliteVersion && !packages.sqlite3) packages.sqlite3 = sqliteVersion;
  const interfaces = parseIpAddressJson(await runReadOnly(runner, host, 'ip', ['-json', 'address', 'show']));
  const listeners = parseListeners(await runReadOnly(runner, host, 'ss', ['-H', '-lntup']));
  const kernelModules = parseLsmod(await runReadOnly(runner, host, 'lsmod', []));
  return {
    hostId,
    kernelVersion,
    osRelease,
    packages,
    interfaces,
    listeners,
    kernelModules,
  };
}

export async function collectFleetInventory({ hosts = [{ id: 'local' }], runner, now = () => new Date().toISOString() } = {}) {
  if (!Array.isArray(hosts)) invalid('hosts must be an array');
  const rows = [];
  for (const host of hosts) rows.push(await collectHostInventory({ host, runner, now }));
  return normalizeInventory({ schema: INVENTORY_SCHEMA, collectedAt: now(), hosts: rows });
}
