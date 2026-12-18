export const checkStates = new Set(['operational', 'degraded', 'outage', 'maintenance', 'unknown']);
export const independentCheckMaxAgeMs = 5 * 60_000;
const reasons = new Set([
  'reachable', 'slow_response', 'upstream_maintenance', 'access_blocked', 'network_error',
  'timeout', 'http_error', 'tunnel_unavailable', 'dependency_unavailable', 'unexpected_response', 'cors_error', 'not_configured', 'not_checked',
]);

export function validReopenAt(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : null;
}

export function activeMaintenance(windows, id, now) {
  return windows.filter((item) => item.components.includes(id) && Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt));
}

export function reopeningDeadline(status, checks, windows) {
  if (status !== 'maintenance') return null;
  const monitored = checks.filter((check) => check.status === 'maintenance');
  if (monitored.some(({ reopenAt }) => !validReopenAt(reopenAt))) return null;
  const deadlines = [...monitored.map(({ reopenAt }) => reopenAt), ...windows.map(({ endsAt }) => Date.parse(endsAt))];
  return deadlines.length ? Math.max(...deadlines) : null;
}

export function filterDetails(checks, descriptors = []) {
  if (!Array.isArray(checks)) return [];
  const known = new Set(descriptors.map(({ id }) => id));
  return checks.slice(0, descriptors.length).flatMap((check) => {
    const { id, status, reason, httpStatus, reopenAt, latencyMs, retryReason, firstLatencyMs } = check ?? {};
    if (!known.delete(id) || !checkStates.has(status) || !reasons.has(reason)) return [];
    const details = { id, status, reason };
    if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) details.httpStatus = httpStatus;
    if (Number.isInteger(latencyMs) && latencyMs >= 0 && latencyMs <= 120_000) details.latencyMs = latencyMs;
    if ((retryReason === 'timeout' || retryReason === 'network_error') &&
        Number.isInteger(firstLatencyMs) && firstLatencyMs >= 0 && firstLatencyMs <= 120_000) {
      details.retryReason = retryReason;
      details.firstLatencyMs = firstLatencyMs;
    }
    if (status === 'maintenance' && validReopenAt(reopenAt)) details.reopenAt = reopenAt;
    return [details];
  });
}

export function hasConfirmedOutage(checks) {
  const attempted = checks.filter((check) => check?.reason !== 'not_configured' &&
    !(check?.status === 'unknown' && check?.reason === 'tunnel_unavailable'));
  return attempted.every((check) => check?.status === 'outage') &&
    attempted.some(({ reason, httpStatus }) => reason === 'unexpected_response' || reason === 'cors_error' || reason === 'dependency_unavailable' ||
      (reason === 'tunnel_unavailable' && httpStatus === 530) ||
      (reason === 'http_error' && httpStatus >= 400 && httpStatus !== 408 && httpStatus !== 429));
}

export function primaryOnlyChecksMissing(details, descriptors = []) {
  if (!Array.isArray(details) || !descriptors.some(({ primaryOnly }) => primaryOnly)) return false;
  return descriptors.every(({ id, primaryOnly }) => {
    const detail = details.find((entry) => entry?.id === id);
    return primaryOnly ? !detail || detail.reason === 'not_configured' : detail?.status === 'operational';
  });
}

export function expandDetails(descriptors = [], samples = [], now = Date.now()) {
  const readings = samples.flatMap(({ checks, checkedAt }) =>
    filterDetails(checks, descriptors).map((check) => ({ ...check, checkedAt }))
  ).sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  return descriptors.map(({ id, label, labelEn }) => {
    const matches = readings.filter((entry) => entry.id === id);
    const latest = matches[0];
    const independent = latest?.status === 'unknown' && latest.reason === 'access_blocked' && matches.find(({ status, checkedAt }) =>
      status !== 'unknown' && now - Date.parse(checkedAt) <= independentCheckMaxAgeMs
    );
    const result = independent || latest;
    return { id, label, labelEn, ...(result ?? { status: 'unknown', reason: 'not_checked', checkedAt: null }) };
  });
}
