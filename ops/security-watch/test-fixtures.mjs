export function hostSnapshot(overrides = {}) {
  return {
    hostId: 'fleet-a',
    kernelVersion: '7.0.0-1018-gcp',
    osRelease: { id: 'ubuntu', versionId: '24.04', prettyName: 'Ubuntu 24.04 LTS', codename: 'noble' },
    packages: {
      'linux-image-gcp': '7.0.0-1018.20',
      'docker-ce': '28.1.1-1',
      nodejs: '24.4.1',
      tailscale: '1.82.0',
      'openssh-server': '1:9.8p1-4',
      sqlite3: '3.45.1-1',
    },
    interfaces: [
      { name: 'lo', ipv6Enabled: true, addresses: [{ family: 'inet6', address: '::1', scope: 'loopback' }] },
      { name: 'ens4', ipv6Enabled: true, addresses: [{ family: 'inet6', address: '2600:1900:4000:1::8', scope: 'public' }] },
      { name: 'tailscale0', ipv6Enabled: true, addresses: [{ family: 'inet6', address: 'fd7a:115c:a1e0::8', scope: 'tailscale' }] },
    ],
    listeners: [
      { protocol: 'tcp', address: '127.0.0.1', port: 8080, process: 'node', scope: 'loopback' },
      { protocol: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd', scope: 'public' },
    ],
    kernelModules: ['nf_conntrack'],
    ...overrides,
  };
}

export function inventorySnapshot(hosts = [hostSnapshot()]) {
  return {
    schema: 'df-fleet-security-inventory.v1',
    collectedAt: '2026-12-05T00:00:00.000Z',
    hosts,
  };
}

export function kernelAdvisory(overrides = {}) {
  return {
    schema: 'df-security-advisory.v1',
    trustBoundary: 'DATA_ONLY',
    executable: false,
    trust: 'authoritative',
    cveId: 'CVE-2026-139281',
    sourceId: 'ubuntu-usn',
    sourceType: 'ubuntu_usn_json',
    title: 'Linux kernel nf_conntrack IPv6 bypass',
    summary: 'nf_conntrack in the Linux kernel mishandles IPv6 packets on externally enabled interfaces.',
    cvss: 9.1,
    severity: 'critical',
    attackVector: 'NETWORK',
    kev: false,
    publishedAt: '2026-12-01T00:00:00.000Z',
    packages: ['linux-image-gcp'],
    affectedComponents: ['kernel', 'linux-image-gcp'],
    fixedVersions: {},
    references: ['https://ubuntu.com/security/CVE-2026-139281'],
    ...overrides,
  };
}

export function kernelHit(overrides = {}) {
  const advisory = kernelAdvisory(overrides.advisory ?? {});
  const host = hostSnapshot(overrides.host ?? {});
  const rest = { ...overrides };
  delete rest.advisory;
  delete rest.host;
  return {
    schema: 'df-security-hit.v1',
    trustBoundary: 'DATA_ONLY',
    executable: false,
    cveId: advisory.cveId,
    hostId: host.hostId,
    component: 'linux-image-gcp',
    installedVersion: host.kernelVersion,
    advisory,
    host,
    ...rest,
  };
}
