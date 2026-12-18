// Slow and retried successes are subsets of operational. Older daily totals
// combined slowness and partial failures, so never infer a cause from a total.
export function summarizeDay(date, rows) {
  const sum = (key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  const slowOnly = Math.min(sum('degraded'), sum('slow_degraded'));
  const operational = sum('operational') + slowOnly;
  const degraded = sum('degraded') - slowOnly;
  const outage = sum('outage');
  const maintenance = sum('maintenance');
  const legacy = Math.max(0, degraded - sum('partial'));
  const counts = {
    operational, degraded, outage, maintenance, unknown: sum('unconfirmed'),
    slow: sum('slow') + slowOnly, recovered: sum('recovered'), legacy,
  };
  let status = 'unknown';
  if (outage && !operational && !degraded && !maintenance) status = 'outage';
  else if (outage || degraded > legacy) status = 'degraded';
  else if (maintenance) status = 'maintenance';
  else if (legacy) status = 'notice';
  else if (operational) status = 'operational';
  return { date, status, counts };
}

export function uptimeFor(days) {
  let available = 0;
  let failed = 0;
  for (const { counts } of days) {
    if (!counts) continue;
    available += counts.operational + counts.degraded;
    failed += counts.outage;
  }
  const total = available + failed;
  return total ? Math.round(available * 10_000 / total) / 100 : null;
}

// Rehydrate a published summary for the mirror, ignoring arbitrary fields.
export function rowFromCounts(counts) {
  if (!counts) return null;
  const { operational, degraded, outage, maintenance, unknown, slow, recovered, legacy } = counts;
  if (![operational, degraded, outage, maintenance, unknown, slow, recovered, legacy]
    .every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 100_000)) return null;
  if (slow > operational || recovered > operational || legacy > degraded) return null;
  return { operational, degraded, outage, maintenance, unconfirmed: unknown, slow, recovered, partial: degraded - legacy, slow_degraded: 0 };
}
