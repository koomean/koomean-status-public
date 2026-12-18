import { appendFile, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChecks } from '../src/monitor.mjs';
import { services } from '../src/services.mjs';
import { rowFromCounts, summarizeDay, uptimeFor } from '../src/history.mjs';
import { activeMaintenance, checkStates, expandDetails, filterDetails, hasConfirmedOutage, independentCheckMaxAgeMs, primaryOnlyChecksMissing, reopeningDeadline } from '../src/check-details.mjs';

const minute = 60_000;
const day = 1_440 * minute;
const historyDays = 30;
const staleAfterMinutes = 24;
const primaryMaxAge = 16 * minute;
const sampleSlot = 5 * minute;
const timestamp = (date) => Date.parse(date);
const iso = (time) => new Date(time).toISOString();
const thaiDate = (time) => iso(time + 7 * 60 * minute).slice(0, 10);
const dailyFields = ['operational', 'degraded', 'outage', 'maintenance', 'unconfirmed', 'slow', 'recovered', 'partial', 'slow_degraded'];
const knownServices = new Set(services.map(({ id }) => id));
const assets = ['index.html', 'styles.css', 'status.js', 'status-i18n.js', 'status-preferences.js', 'presence.js', 'status-icon.png', 'status-regular.woff2', 'status-semibold.woff2', 'font-license.txt'];
const primaryDefault = 'https://status.koomean.com/';
const workerDefault = 'https://koomean-status.meanchannel52.workers.dev/';
const mirrorDefault = 'https://koomean.github.io/koomean-status-public/';

function publicNotice(notice) {
  if (!notice || typeof notice.id !== 'string' || typeof notice.title !== 'string' || typeof notice.body !== 'string') return null;
  const { id, title, body, components } = notice;
  const affected = Array.isArray(components) ? components.filter((id) => knownServices.has(id)) : [];
  return affected.length ? { id, title, body, components: affected } : null;
}

function incidentsFrom(snapshot, now) {
  return (snapshot?.incidents ?? []).flatMap((incident) => {
    const notice = publicNotice(incident);
    if (!notice) return [];
    const { status, startedAt, updatedAt, resolvedAt, updates } = incident;
    if (!Number.isFinite(timestamp(startedAt)) || !Number.isFinite(timestamp(updatedAt))) return [];
    if (resolvedAt != null && !(timestamp(resolvedAt) >= now - 90 * day)) return [];
    const history = (Array.isArray(updates) ? updates : []).filter((item) =>
      typeof item?.body === 'string' && typeof item.status === 'string' && Number.isFinite(timestamp(item.createdAt))
    ).map(({ body, status, createdAt }) => ({ body, status, createdAt }));
    return [{ ...notice, status, startedAt, updatedAt, resolvedAt: resolvedAt ?? null, updates: history }];
  });
}

function maintenanceFrom(snapshot, now) {
  return (snapshot?.maintenance ?? []).flatMap((item) => {
    const notice = publicNotice(item);
    if (!notice) return [];
    const { startsAt, endsAt } = item;
    return timestamp(endsAt) > now && timestamp(startsAt) < timestamp(endsAt) ? [{ ...notice, startsAt, endsAt }] : [];
  });
}

const list = (items) => Array.isArray(items) ? items : [];
const daysByDate = (component) => new Map(list(component?.days).map((entry) => [entry?.date, entry]));
const samples = (row) => row.operational + row.degraded + row.outage + row.maintenance + row.unconfirmed;

function mirrorDay(date, prior, now) {
  const empty = { date, slot: -1, operational: 0, degraded: 0, outage: 0, maintenance: 0,
    unconfirmed: 0, slow: 0, recovered: 0, partial: 0, slow_degraded: 0 };
  const slot = prior?.slot;
  if (!Number.isSafeInteger(slot) || slot < 0 || slot * sampleSlot > now + minute || thaiDate(slot * sampleSlot) !== date) return empty;
  const row = { date, slot };
  for (const key of dailyFields) {
    // Migration from the former four-counter Pages artifact.
    const value = prior[key] ?? 0;
    if (!Number.isInteger(value) || value < 0 || value > 288) return empty;
    row[key] = value;
  }
  if (samples(row) > 288 || row.slow > row.operational || row.recovered > row.operational ||
      row.partial + row.slow_degraded > row.degraded) return empty;
  return row;
}

function countObservation(row, check) {
  const time = timestamp(check.checkedAt);
  const slot = Math.floor(time / sampleSlot);
  if (slot <= row.slot || thaiDate(time) !== row.date) return;
  row.slot = slot;
  row[check.status === 'unknown' ? 'unconfirmed' : check.status]++;
  const details = list(check.checks);
  if (check.status === 'operational') {
    if (details.some(({ reason }) => reason === 'slow_response')) row.slow++;
    if (details.some(({ retryReason }) => retryReason)) row.recovered++;
  } else if (check.status === 'degraded') {
    if (details.some(({ status }) => status === 'outage')) row.partial++;
    else if (details.some(({ reason }) => reason === 'slow_response') &&
      details.every(({ status, reason }) => status === 'operational' || (status === 'degraded' && reason === 'slow_response'))) row.slow_degraded++;
  }
}

function withFailure(day, example, descriptors, now) {
  if (!example || !['worker', 'external'].includes(example.source)) return day;
  const time = timestamp(example.checkedAt);
  if (!Number.isFinite(time) || time > now + minute || thaiDate(time) !== day.date) return day;
  const checks = filterDetails(example.checks, descriptors).filter((item) => item.status === 'outage');
  if (checks.length && ['degraded', 'outage'].includes(day.status)) {
    day.failure = { source: example.source, checkedAt: iso(time), checks };
  }
  return day;
}

function historyFor({ prior, check, previous, primary, currentPrimary, now, descriptors }) {
  const independent = daysByDate(prior);
  const saved = daysByDate(previous);
  const published = daysByDate(primary);
  const today = thaiDate(now);
  const counts = [];
  const days = Array.from({ length: historyDays }, (_, index) => {
    const date = thaiDate(now - (historyDays - 1 - index) * day);
    const row = mirrorDay(date, independent.get(date), now);
    if (check) countObservation(row, check);
    if (samples(row)) counts.push(row);

    // The Worker already counts external reports. Keep our counters independent
    // so we can switch sources without adding those samples a second time.
    const main = rowFromCounts(published.get(date)?.counts);
    if (main && samples(main) && (currentPrimary || date < today || !samples(row))) return withFailure(summarizeDay(date, [main]), published.get(date).failure, descriptors, now);
    const last = rowFromCounts(saved.get(date)?.counts);
    if (last && samples(last) && (date < today || !samples(row))) return withFailure(summarizeDay(date, [last]), saved.get(date).failure, descriptors, now);
    if (samples(row)) {
      const failure = check?.checks.some((entry) => entry.status === 'outage') && thaiDate(timestamp(check.checkedAt)) === date
        ? { ...check, source: 'external' } : saved.get(date)?.failure;
      return withFailure(summarizeDay(date, [row]), failure, descriptors, now);
    }
    // Older snapshots contain a color only. They cannot supply counts or uptime.
    for (const old of [published.get(date), saved.get(date)]) {
      if (!old?.counts && checkStates.has(old?.status) && old.status !== 'unknown') return { date, status: old.status };
    }
    return summarizeDay(date, []);
  });
  return { days, counts, uptime: uptimeFor(days) };
}

function recentFor({ check, previous, primary, descriptors, now }) {
  const slots = new Map();
  function add(entry, source) {
    if (!entry || !['worker', 'external'].includes(source) || !checkStates.has(entry.status)) return;
    const time = timestamp(entry.checkedAt);
    if (!(time >= now - 2 * primaryMaxAge && time <= now + minute)) return;
    const key = source + Math.floor(time / sampleSlot);
    if (slots.has(key) && timestamp(slots.get(key).checkedAt) >= time) return;
    const latency = entry.latencyMs;
    slots.set(key, { source, checkedAt: iso(time), status: entry.status,
      latencyMs: Number.isInteger(latency) && latency >= 0 && latency <= 120_000 ? latency : null,
      checks: filterDetails(entry.checks, descriptors) });
  }
  for (const entry of list(primary?.recent)) add(entry, entry?.source);
  if (!slots.size) {
    for (const entry of list(previous?.recent)) if (entry?.source === 'external') add(entry, 'external');
  }
  add(check, 'external');
  return [...slots.values()].sort((a, b) => timestamp(b.checkedAt) - timestamp(a.checkedAt)).slice(0, 8);
}

export function createSnapshot({ observations, primary, previous, now = Date.now() }) {
  const currentPrimary = timestamp(primary?.generatedAt) >= now - primaryMaxAge;
  const annunciations = primary && (!previous || timestamp(primary.generatedAt) >= timestamp(previous.generatedAt)) ? primary : previous;
  const incidents = incidentsFrom(annunciations, now);
  const maintenance = maintenanceFrom(annunciations, now);
  const checking = new Map(observations.filter(({ checkedAt, status }) =>
    timestamp(checkedAt) >= now - staleAfterMinutes * minute && timestamp(checkedAt) <= now + minute &&
    checkStates.has(status)
  ).map((check) => [check.id, check]));
  const history = {};
  const components = services.map(({ id, name, group, description, descriptionEn, url, checks: descriptors }) => {
    const reading = checking.get(id);
    const check = reading && { ...reading, checks: filterDetails(reading.checks, descriptors) };
    const prior = previous?.mirrorHistory?.[id];
    const primaryComponent = primary?.components.find((item) => item?.id === id);
    const previousComponent = previous?.components.find((item) => item?.id === id);
    const primaryAge = now - timestamp(primaryComponent?.checkedAt);
    const primaryFresh = primaryAge >= -minute && primaryAge <= independentCheckMaxAgeMs;
    const inheritCurrent = check?.status === 'unknown' &&
      (check.detail === 'access_blocked' || primaryOnlyChecksMissing(check.checks, descriptors)) && primaryFresh &&
      checkStates.has(primaryComponent.status) && primaryComponent.status !== 'unknown';
    const checkedAt = inheritCurrent ? primaryComponent.checkedAt : check?.checkedAt ?? null;
    const observationsForService = { check, previous: previousComponent, primary: primaryComponent, now };
    const { days, counts, uptime } = historyFor({ prior, currentPrimary, descriptors, ...observationsForService });
    const recent = recentFor({ ...observationsForService, primary: currentPrimary ? primaryComponent : null, descriptors });
    const last = prior?.latest;
    const checkTime = timestamp(checkedAt);
    let status = inheritCurrent ? primaryComponent.status : check?.status ?? 'unknown';
    if (status === 'outage' && !inheritCurrent && !hasConfirmedOutage(check.checks ?? [])) {
      const previousTime = timestamp(last?.checkedAt);
      const freshFailure = last?.status === 'outage' && checkTime - previousTime <= staleAfterMinutes * minute &&
        Math.floor(previousTime / sampleSlot) < Math.floor(checkTime / sampleSlot);
      if (!freshFailure) status = 'degraded';
    }
    history[id] = { days: counts, latest: check ? { status: check.status, checkedAt: check.checkedAt } : null };
    const windows = activeMaintenance(maintenance, id, now);
    if (windows.length) status = 'maintenance';
    else if (['operational', 'unknown'].includes(status) && incidents.some((incident) => !incident.resolvedAt && incident.components.includes(id))) status = 'degraded';
    const primaryChecks = Array.isArray(primaryComponent?.checks) ? primaryComponent.checks.flatMap((detail) => {
      const age = now - timestamp(detail?.checkedAt);
      return age >= -minute && age < primaryMaxAge ? [{ checks: [detail], checkedAt: iso(now - age) }] : [];
    }) : [];
    const externalChecks = check ? [{ checks: check.checks, checkedAt: check.checkedAt }] : [];
    const details = expandDetails(descriptors, [...externalChecks, ...primaryChecks], now);
    return { id, name, group, description, descriptionEn, ...(url && { url }), status, checkedAt, days,
      uptime: uptime ?? (inheritCurrent && Number.isFinite(primaryComponent.uptime) && primaryComponent.uptime >= 0 &&
        primaryComponent.uptime <= 100 ? primaryComponent.uptime : null), checks: details, recent,
      reopenAt: reopeningDeadline(status, details, windows) };
  });
  return { generatedAt: iso(now), staleAfterMinutes, components, incidents, maintenance, mirrorHistory: history };
}

function httpsBase(configured, fallback) {
  try {
    const url = new URL(configured || fallback);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url;
  } catch {
    return null;
  }
}

async function loadSnapshot(fetcher, base, path, now) {
  const unavailable = { data: null, state: 'unavailable' };
  if (!base) return unavailable;
  const url = new URL(path, base);
  url.searchParams.set('refresh', String(now));
  try {
    const response = await fetcher(url, {
      redirect: 'error', signal: AbortSignal.timeout(4_000), headers: { Accept: 'application/json' },
    });
    if (response.headers.get('cf-mitigated') === 'challenge') return { data: null, state: 'challenged' };
    if (!response.ok) return unavailable;
    const body = await response.json();
    if (Number.isFinite(timestamp(body?.generatedAt)) && timestamp(body.generatedAt) <= now + minute &&
      Array.isArray(body.components) && Array.isArray(body.incidents) && Array.isArray(body.maintenance)) return { data: body, state: 'reachable' };
  } catch {
    return unavailable;
  }
  return unavailable;
}

async function sendReport(fetcher, base, token, checks) {
  if (!token) return 'disabled';
  if (!base) return 'failed';
  try {
    const response = await fetcher(new URL('api/report', base), {
      method: 'POST', signal: AbortSignal.timeout(4_000), redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ checks }),
    });
    return response.ok ? 'accepted' : 'failed';
  } catch {
    return 'failed';
  }
}

export async function buildMirror({
  fetcher = fetch, env = process.env, clock = Date.now, check = runChecks,
  publicDir = fileURLToPath(new URL('../public/', import.meta.url)),
  outDir = fileURLToPath(new URL('../dist/', import.meta.url)),
} = {}) {
  const started = clock();
  const primaryBase = httpsBase(env.STATUS_PRIMARY_URL, primaryDefault);
  const workerBase = httpsBase(env.STATUS_WORKER_URL, env.STATUS_PRIMARY_URL ? null : workerDefault);
  const mirrorBase = httpsBase(env.STATUS_MIRROR_URL, mirrorDefault);
  const [observations, direct, worker, previous] = await Promise.all([
    check({ fetcher, env, external: true }),
    loadSnapshot(fetcher, primaryBase, 'api/status', started),
    loadSnapshot(fetcher, workerBase, 'api/status', started),
    loadSnapshot(fetcher, mirrorBase, 'status-data.json', started),
  ]);
  const now = clock();
  const primary = [direct.data, worker.data].filter(Boolean).sort((a, b) => timestamp(b.generatedAt) - timestamp(a.generatedAt))[0];
  const hasFreshSnapshot = primary && timestamp(primary.generatedAt) >= now - staleAfterMinutes * minute;
  const primaryAvailable = Boolean(hasFreshSnapshot && direct.state !== 'unavailable');
  const snapshot = createSnapshot({ observations, primary, previous: previous.data, now });
  const report = sendReport(fetcher, workerBase || primaryBase, env.STATUS_REPORT_TOKEN, observations);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    ...assets.map((name) => copyFile(join(publicDir, name), join(outDir, name))),
    writeFile(join(outDir, '.nojekyll'), ''),
    writeFile(join(outDir, 'status-data.json'), `${JSON.stringify(snapshot)}\n`),
  ]);
  const critical = services.filter((service) => service.critical &&
    snapshot.components.some(({ id, status }) => service.id === id && status === 'outage')
  ).map(({ name }) => name);
  return { primaryAvailable, direct: direct.state, worker: worker.state, critical, report: await report,
    challenged: observations.filter(({ detail }) => detail === 'access_blocked').map(({ id }) => id) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { primaryAvailable, direct, worker, critical, report, challenged } = await buildMirror();
  const summary = [
    `Primary status API ${primaryAvailable ? 'available' : 'unavailable'} (custom domain ${direct}, Worker endpoint ${worker})`,
    `External checks challenged by the edge ${challenged.length ? challenged.join(', ') : 'none'}`,
    `Reporting ${report}`,
    `Confirmed critical outages ${critical.length ? critical.join(', ') : 'none'}`,
  ];
  console.log(summary.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Status mirror\n\n${summary.map((note) => `- ${note}`).join('\n')}\n`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `alert=${!primaryAvailable || critical.length > 0}\n`);
}
