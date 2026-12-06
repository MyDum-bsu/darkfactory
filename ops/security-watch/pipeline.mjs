import { collectFleetInventory, normalizeInventory } from './inventory.mjs';
import { scanSecurityFeeds } from './scout.mjs';
import { openSecurityAlertStore } from './store.mjs';
import { verifySecurityHits } from './verifier.mjs';
import { formatSecurityAlertMessages } from './alert-formatter.mjs';
import { loadSecurityWatchlist, validateSecurityWatchlist } from './watchlist.mjs';

const ACTIONABLE = new Set(['EXPLOITABLE_NOW', 'MITIGATED_WAIT_PATCH', 'PATCH_AVAILABLE_REBOOT_NEEDED']);

function invalid(message) {
  const error = new Error(`security_radar_invalid: ${message}`);
  error.code = 'security_radar_invalid';
  throw error;
}

function clockValue(now) {
  return typeof now === 'function' ? now() : now ?? new Date().toISOString();
}

export async function runSecurityWatchRadar({
  watchlist,
  watchlistPath,
  inventory,
  collectOptions = {},
  fetcher,
  resolveHost,
  alertStore,
  alertSink,
  now,
} = {}) {
  const closedWatchlist = watchlist
    ? validateSecurityWatchlist(watchlist)
    : await loadSecurityWatchlist(watchlistPath);
  let fleetInventory = inventory ? normalizeInventory(inventory) : null;
  if (!fleetInventory) {
    const hosts = closedWatchlist.hosts.length > 0 ? closedWatchlist.hosts : [{ id: 'local' }];
    fleetInventory = await collectFleetInventory({ hosts, ...collectOptions });
  }
  const priorCveIds = alertStore && typeof alertStore.listSeen === 'function'
    ? alertStore.listSeen().map(row => row.cve_id ?? row.cveId).filter(Boolean)
    : [];
  const scout = await scanSecurityFeeds({ watchlist: closedWatchlist, inventory: fleetInventory, fetcher, resolveHost, now, priorCveIds });
  const findings = verifySecurityHits(scout.hits);
  const at = clockValue(now);
  let alerts;
  let duplicateCount = 0;
  let suppressedCount = 0;
  if (alertStore) {
    if (typeof alertStore.recordFindings !== 'function') invalid('alertStore must expose recordFindings');
    const recorded = alertStore.recordFindings({ findings, now: at });
    alerts = recorded.alerts;
    duplicateCount = recorded.duplicateCount;
    suppressedCount = recorded.suppressedCount;
  } else {
    alerts = findings
      .filter(row => ACTIONABLE.has(row.exposureState))
      .map(row => ({ ...row, transition: { from: null, to: row.exposureState } }));
    suppressedCount = findings.length - alerts.length;
  }
  const messages = formatSecurityAlertMessages(alerts);
  const card = messages[0] ?? null;
  let sinkDeliveries = 0;
  if (card && alertSink) {
    if (typeof alertSink !== 'function') invalid('alertSink must be a function');
    const delivered = await alertSink(card, alerts);
    sinkDeliveries = Number.isSafeInteger(delivered) ? delivered : 1;
  }
  return {
    schema: 'df-security-radar-result.v1',
    trustBoundary: 'DATA_ONLY',
    executable: false,
    generatedAt: at,
    inventory: fleetInventory,
    advisories: scout.advisories,
    hints: scout.hints,
    hintErrors: scout.hintErrors,
    hits: scout.hits,
    findings,
    alerts,
    duplicateCount,
    suppressedCount,
    card,
    messages,
    sinkDeliveries,
  };
}

export { openSecurityAlertStore };
