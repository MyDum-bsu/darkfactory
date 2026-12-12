// Economic advice for OPTIONAL skills and eligible model switches only.
// All prices use the caller's unit. These are never acceptance decisions.
function price(n) {
  if (!Number.isFinite(n) || n < 0) throw Error('invalid_budget');
  return n;
}

export function prefixBudget({ tokens, turns, cachedFraction, lazyCost, useRate, required = false }) {
  if (![tokens, turns].every(n => Number.isSafeInteger(n) && n > 0) || price(cachedFraction) > 1 ||
      price(useRate) > 1 || price(lazyCost) === 0 || typeof required !== 'boolean') throw Error('invalid_budget');
  // Price the cold first inference and all subsequent cached replays.
  // lazyCost includes the tool trip, evidence and any paid history carry.
  const perTurn = tokens * (1 + (turns - 1) * cachedFraction) / turns;
  const threshold = perTurn / lazyCost;
  return { perTurn, threshold, placement: required || useRate > threshold ? 'prefix' : 'catalog' };
}

export function switchBudget({ rebuildCost, savingsPerTurn, remainingTurns, eligible, toolsDrained }) {
  price(rebuildCost);
  if (!Number.isFinite(savingsPerTurn) || !Number.isSafeInteger(remainingTurns) || remainingTurns < 0) {
    throw Error('invalid_budget');
  }
  const threshold = savingsPerTurn > 0 ? rebuildCost / savingsPerTurn : null;
  return { threshold, switch: eligible === true && toolsDrained === true &&
    threshold !== null && remainingTurns > threshold };
}

export function compareBudgets(report) {
  // Extra calls, output tokens and combined stresses are always reported.
  // The combined stress is not part of the 5x claim.
  const failures = [];
  for (const [label, group, mode, minimum] of [
    ['packet', report, 'after', 5], ['products', report.workProducts, 'after', 5],
    ['sameReads', report, 'sameReads', 1], ['batch', report, 'sameEvidenceBatch', 5],
    ['extra', report, 'twoExtraReads', 5],
  ]) {
    for (const key of ['withHistory', 'bytesWithHistory']) {
      const a = group?.before?.[key], b = group?.[mode]?.[key];
      if (![a, b].every(x => Number.isSafeInteger(x) && x > 0) || a < minimum * b) failures.push(label + '.' + key);
    }
  }
  return failures;
}
