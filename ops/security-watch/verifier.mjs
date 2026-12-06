import { baseComponentName, defaultComponentAliases, isKernelComponent, normalizeComponentName } from './scout.mjs';
import { isPubliclyExposedListenerAddress } from './net-utils.mjs';

export const EXPOSURE_STATES = Object.freeze([
  'EXPLOITABLE_NOW',
  'MITIGATED_WAIT_PATCH',
  'PATCH_AVAILABLE_REBOOT_NEEDED',
  'NOT_APPLICABLE',
]);
export const EXPOSURE_FINDING_SCHEMA = 'df-security-exposure-finding.v1';

const CVE = /^CVE-\d{4}-\d{4,7}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const FLAVOR_TOKENS = new Set(['gcp', 'generic', 'aws', 'azure', 'lowlatency', 'cloud', 'amd64']);

function invalid(message) {
  const error = new Error(`verifier_invalid: ${message}`);
  error.code = 'verifier_invalid';
  throw error;
}

function versionTokens(value) {
  return String(value ?? '').toLowerCase().match(/\d+|[a-z]+/g) ?? [];
}

function significantTokens(value) {
  return versionTokens(value).filter(token => !FLAVOR_TOKENS.has(token));
}

export function compareVersions(left, right) {
  const a = significantTokens(left);
  const b = significantTokens(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index];
    const bv = b[index];
    if (av === undefined && bv === undefined) break;
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    const an = /^\d+$/.test(av);
    const bn = /^\d+$/.test(bv);
    if (an && bn) {
      const ai = BigInt(av);
      const bi = BigInt(bv);
      if (ai !== bi) return ai < bi ? -1 : 1;
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (av !== bv) {
      return av < bv ? -1 : 1;
    }
  }
  return 0;
}

function kernelAbiParts(value) {
  const match = String(value ?? '').match(/(\d+)\.(\d+)\.(\d+)-(\d+)/);
  return match ? match.slice(1, 5).map(Number) : null;
}

function kernelVersionAtLeast(installed, fixed) {
  const left = kernelAbiParts(installed);
  const right = kernelAbiParts(fixed);
  if (!left || !right) return compareVersions(installed, fixed) >= 0;
  for (let index = 0; index < 4; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

function clean(value, fallback = '', max = 500) {
  if (typeof value !== 'string') return fallback;
  return value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function validateHit(hit) {
  if (!hit || typeof hit !== 'object' || Array.isArray(hit)) invalid('hit must be an object');
  if (!CVE.test(hit.cveId ?? '') || hit.cveId !== hit.advisory?.cveId) invalid('hit cve id invalid or inconsistent');
  if (!hit.host || typeof hit !== 'object' || Array.isArray(hit.host)) invalid('hit host invalid');
  if (!hit.advisory || typeof hit.advisory !== 'object' || Array.isArray(hit.advisory)) invalid('hit advisory invalid');
  if (!hit.hostId || hit.hostId !== hit.host.hostId) invalid('hit host identity invalid');
  return hit;
}

function fixedVersionFor(advisory, component, host = {}, hit = {}) {
  const candidates = [];
  const addCandidate = value => {
    const normalized = normalizeComponentName(value);
    for (const candidate of [normalized, baseComponentName(normalized)]) {
      if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
    }
  };
  addCandidate(component);
  if (hit?.packageName) addCandidate(hit.packageName);
  for (const alias of Array.isArray(hit?.componentAliases) ? hit.componentAliases : []) addCandidate(alias);
  for (const alias of defaultComponentAliases(component)) addCandidate(alias);
  if (hit?.packageName) for (const alias of defaultComponentAliases(hit.packageName)) addCandidate(alias);
  if (isKernelComponent(component)) {
    for (const candidate of ['linux-image-gcp', 'linux-gcp', 'kernel', 'linux-kernel', 'linux-image']) addCandidate(candidate);
  }
  const codename = normalizeComponentName(host?.osRelease?.codename ?? '');
  const byRelease = advisory?.fixedVersionsByRelease && typeof advisory.fixedVersionsByRelease === 'object'
    ? advisory.fixedVersionsByRelease[codename]
    : null;
  for (const fixed of [byRelease, advisory?.fixedVersions]) {
    if (!fixed || typeof fixed !== 'object') continue;
    for (const candidate of candidates) {
      if (typeof fixed[candidate] === 'string' && fixed[candidate].trim()) return fixed[candidate];
    }
  }
  return null;
}

function interfaces(host) {
  return Array.isArray(host.interfaces) ? host.interfaces : [];
}

function externalIpv6Interfaces(host) {
  return interfaces(host).filter(row => row?.ipv6Enabled === true && !/^lo$|^tailscale/.test(String(row?.name ?? '')));
}

function tailscaleIpv6Interfaces(host) {
  return interfaces(host).filter(row => row?.ipv6Enabled === true && /^tailscale/.test(String(row?.name ?? '')));
}

function kernelModuleLoaded(host, module) {
  const normalized = module.replaceAll('-', '_');
  return (Array.isArray(host.kernelModules) ? host.kernelModules : []).some(row => String(row).replaceAll('-', '_') === normalized);
}

function primaryExternalInterface(host) {
  return interfaces(host).find(row => row?.name === 'ens4')
    ?? interfaces(host).find(row => !/^lo$|^tailscale/.test(String(row?.name ?? '')))
    ?? null;
}

function kernelNfConntrackRule(hit) {
  const text = `${hit.advisory.title ?? ''}\n${hit.advisory.summary ?? ''}`.toLowerCase();
  return hit.cveId === 'CVE-2026-139281' || (text.includes('nf_conntrack') && text.includes('ipv6'));
}

function assessKernelExposure(hit) {
  const host = hit.host;
  const evidence = [];
  const mitigations = [];
  const external = externalIpv6Interfaces(host);
  const tailscale = tailscaleIpv6Interfaces(host);
  const moduleLoaded = kernelModuleLoaded(host, 'nf_conntrack');
  const iface = primaryExternalInterface(host);
  const interfaceName = iface?.name ?? 'ens4';
  const checkCommands = [
    'uname -r',
    `ip -6 addr show dev ${interfaceName}`,
    'lsmod',
  ];
  let exploitable = false;
  if (kernelNfConntrackRule(hit)) {
    if (external.length > 0) evidence.push(`${external.map(row => row.name).join(', ')} IPv6 enabled on an external interface`);
    if (moduleLoaded) evidence.push('nf_conntrack kernel module loaded');
    if (tailscale.length > 0 && external.length === 0) evidence.push('Tailscale-only IPv6 is confined to tailscale interfaces');
    exploitable = external.length > 0 && moduleLoaded;
    if (external.length === 0) {
      mitigations.push(tailscale.length > 0
        ? 'IPv6 disabled on external NICs; Tailscale-only IPv6 remains inside the overlay'
        : 'IPv6 disabled on external NICs');
    }
    if (!moduleLoaded) mitigations.push('nf_conntrack kernel module is not loaded');
    return { exploitable, evidence, mitigations, checkCommands, externalInterface: interfaceName, kernelNfConntrack: true };
  }

  const publicListeners = (Array.isArray(host.listeners) ? host.listeners : [])
    .filter(row => row?.scope === 'public' || isPubliclyExposedListenerAddress(row?.address));
  if (hit.advisory.attackVector === 'NETWORK' && publicListeners.length > 0) {
    exploitable = true;
    evidence.push(`public listeners present: ${publicListeners.map(row => `${row.address}:${row.port}`).slice(0, 4).join(', ')}`);
  } else if ((Array.isArray(host.listeners) ? host.listeners : []).length > 0) {
    mitigations.push('listeners are loopback, private, or Tailscale scoped rather than public');
    evidence.push('no public listener matching the network attack vector');
  } else {
    mitigations.push('no network listener exposure observed in the topology snapshot');
  }
  return { exploitable, evidence, mitigations, checkCommands, externalInterface: interfaceName, kernelNfConntrack: false };
}

function assessExposure(hit) {
  if (isKernelComponent(hit.component)) return assessKernelExposure(hit);
  const listeners = Array.isArray(hit.host.listeners) ? hit.host.listeners : [];
  const publicListeners = listeners.filter(row => row?.scope === 'public' || isPubliclyExposedListenerAddress(row?.address));
  const evidence = [];
  const mitigations = [];
  let exploitable = false;
  if (hit.advisory.attackVector === 'NETWORK' && publicListeners.length > 0) {
    exploitable = true;
    evidence.push(`public listeners present: ${publicListeners.map(row => `${row.address}:${row.port}`).slice(0, 4).join(', ')}`);
  } else if (hit.advisory.attackVector === 'NETWORK') {
    mitigations.push('no public listener exposes the affected component');
  } else {
    mitigations.push('advisory does not advertise a network attack vector');
  }
  return {
    exploitable,
    evidence,
    mitigations,
    checkCommands: ['ss -H -lntup', 'dpkg-query -W'],
    externalInterface: primaryExternalInterface(hit.host)?.name ?? 'ens4',
    kernelNfConntrack: false,
  };
}

function mitigationPlan(hit, fixedVersion, exposure) {
  const iface = exposure.externalInterface || 'ens4';
  const steps = [];
  if (exposure.kernelNfConntrack) {
    steps.push({
      description: `Temporarily disable IPv6 on external interface ${iface} until the fixed kernel is installed`,
      command: `sudo sysctl -w net.ipv6.conf.${iface}.disable_ipv6=1`,
      rollback: `sudo sysctl -w net.ipv6.conf.${iface}.disable_ipv6=0`,
    });
    steps.push({
      description: `Verify the ${iface} IPv6 disablement before any owner-approved maintenance window`,
      command: `sysctl net.ipv6.conf.${iface}.disable_ipv6`,
      rollback: `sudo sysctl -w net.ipv6.conf.${iface}.disable_ipv6=1`,
    });
  }
  if (fixedVersion) {
    steps.push({
      description: `After owner approval install fixed version ${fixedVersion} and schedule the required reboot or service restart`,
      command: `sudo apt update && sudo apt install --only-upgrade ${hit.component}`,
      rollback: `Boot the previous known-good kernel or restore package version ${hit.installedVersion} after owner approval`,
    });
  }
  return {
    draftOnly: true,
    executable: false,
    trustBoundary: 'DATA_ONLY',
    notice: 'Draft text only. This radar never mutates hosts and never runs root commands.',
    steps,
  };
}

export function verifySecurityHits(hits) {
  if (!Array.isArray(hits)) invalid('hits must be an array');
  return hits.map(input => {
    const hit = validateHit(input);
    const installedVersion = clean(hit.installedVersion ?? hit.host.kernelVersion, '', 160);
    if (!installedVersion) invalid('installed version missing');
    const fixedVersion = fixedVersionFor(hit.advisory, hit.component, hit.host, hit);
    const patched = fixedVersion !== null && (isKernelComponent(hit.component)
    ? kernelVersionAtLeast(installedVersion, fixedVersion)
    : compareVersions(installedVersion, fixedVersion) >= 0);
    const exposure = assessExposure(hit);
    const reasons = [];
    let exposureState;
    if (patched) {
      exposureState = 'NOT_APPLICABLE';
      reasons.push(`installed version ${installedVersion} is at least fixed version ${fixedVersion}`);
    } else if (fixedVersion !== null) {
      exposureState = 'PATCH_AVAILABLE_REBOOT_NEEDED';
      reasons.push(`vendor published fixed kernel or package version ${fixedVersion}; running version remains ${installedVersion}`);
    } else if (exposure.exploitable) {
      exposureState = 'EXPLOITABLE_NOW';
      reasons.push('vulnerable component is present and the live topology exposes the documented attack path');
    } else if (exposure.mitigations.length > 0) {
      exposureState = 'MITIGATED_WAIT_PATCH';
      reasons.push('vulnerable component is present but the live topology currently blocks the documented external attack path');
    } else {
      exposureState = 'NOT_APPLICABLE';
      reasons.push('no documented exposure pathway applies to this host topology');
    }
    return {
      schema: EXPOSURE_FINDING_SCHEMA,
      trustBoundary: 'DATA_ONLY',
      executable: false,
      cveId: hit.cveId,
      hostId: hit.hostId,
      component: hit.component,
      installedVersion,
      fixedVersion,
      cvss: typeof hit.advisory.cvss === 'number' ? hit.advisory.cvss : null,
      kev: hit.advisory.kev === true,
      exposureState,
      reasons,
      evidence: exposure.evidence.map(row => clean(row, '', 500)).filter(Boolean),
      mitigations: exposure.mitigations.map(row => clean(row, '', 500)).filter(Boolean),
      checkCommands: exposure.checkCommands.map(row => clean(row, '', 240)).filter(Boolean),
      mitigationPlan: mitigationPlan(hit, fixedVersion, exposure),
      advisory: hit.advisory,
    };
  });
}
