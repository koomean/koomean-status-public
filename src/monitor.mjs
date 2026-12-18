import { checksFor, services } from './services.mjs';
import { validReopenAt } from './check-details.mjs';

const timeoutMs = 7_000;
const slowAfterMs = 2_500;
const maxRetriesPerRun = 3;
const redirectStatuses = [301, 302, 303, 307, 308];

async function readBody(response, { limit, stopWhen }) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = limit;
  let text = '';

  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      const chunk = value.subarray(0, remaining);
      text += decoder.decode(chunk, { stream: true });
      remaining -= chunk.length;
      if (stopWhen?.(text)) break;
    }
    return text + decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function matchesRedirect(response, check) {
  const location = response.headers.get('location');
  if (!location || !redirectStatuses.includes(response.status)) return false;
  try {
    return new URL(location, check.url).href === check.redirectTo;
  } catch {
    return false;
  }
}

async function isTunnelUnavailable(response, contentType) {
  if (response.headers.get('cf-error-type') === '1033') return true;
  if (!response.headers.has('cf-ray')) return false;
  if (/^text\/plain\b/i.test(contentType)) {
    return /^error code: 1033\r?\n?$/i.test(await readBody(response, { limit: 64 }));
  }
  if (!/^text\/html\b/i.test(contentType)) return false;
  const html = await readBody(response, { limit: 8_192, stopWhen: (body) => /<\/h1\s*>/i.test(body) });
  const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i)?.[1]?.replace(/<[^>]*>/g, ' ').trim();
  return /^Error\s+1033$/i.test(heading ?? '') && /<title>\s*Cloudflare Tunnel error\s*\|[^<]*\|\s*Cloudflare\s*<\/title>/i.test(html);
}

async function inspectResponse(response, check) {
  if (response.headers.get('cf-mitigated') === 'challenge' ||
      (check.bearerToken && [401, 403, 429].includes(response.status))) {
    return { status: 'unknown', detail: 'access_blocked' };
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (response.status === 530) {
    const tunnelUnavailable = await isTunnelUnavailable(response, contentType);
    return { status: 'outage', detail: tunnelUnavailable ? 'tunnel_unavailable' : 'http_error' };
  }
  if (check.readChecks && [200, 503].includes(response.status) && /^application\/json\b/i.test(contentType)) {
    const body = await readBody(response, { limit: 1_024 });
    try {
      const checkResults = check.readChecks(JSON.parse(body), response.status);
      if (checkResults?.transport === 'timeout' || checkResults?.transport === 'network_error') {
        return { status: 'unknown', detail: checkResults.transport };
      }
      if (checkResults) return { checkResults };
    } catch {
      // An invalid readiness response cannot confirm an individual dependency.
    }
    return { status: 'unknown', detail: 'unexpected_response' };
  }
  if (response.status === 503 && check.sharedMaintenance && /^application\/json\b/i.test(contentType)) {
    const body = await readBody(response, { limit: 16_384 });
    try {
      const message = JSON.parse(body);
      if (message?.error === 'maintenance' && message?.maintenance?.active === true) {
        return { status: 'maintenance', detail: 'upstream_maintenance', reopenAt: validReopenAt(message.maintenance.reopenAt) };
      }
    } catch {
      // Invalid error bodies still represent an unsuccessful HTTP response.
    }
  }
  if ((check.title || check.maintenanceTitle) && /^text\/html\b/i.test(contentType)) {
    const isMaintenanceResponse = response.status === 503 && Boolean(check.maintenanceTitle);
    const hasContent = (html) => !check.contentId || html.includes(`id="${check.contentId}"`);
    const body = await readBody(response, {
      limit: isMaintenanceResponse ? 16_384 : 131_072,
      stopWhen: isMaintenanceResponse ? undefined : (html) => /<\/title\s*>/i.test(html) && hasContent(html),
    });
    const title = body.match(/<title(?:\s[^>]*)?>([^<]*)<\/title\s*>/i)?.[1]?.trim();
    if (title && isMaintenanceResponse && check.maintenanceTitle.test(title)) {
      const until = body.match(/<body\b[^>]*\bdata-until=["'](\d{10,16})["']/i)?.[1];
      return { status: 'maintenance', detail: 'upstream_maintenance', reopenAt: validReopenAt(Number(until)) };
    }
    if (title && response.ok && check.title?.test(title) && hasContent(body)) return null;
  }
  if (check.redirectTo && matchesRedirect(response, check)) return null;
  const expected = check.expectedHttpStatus === undefined ? response.ok : response.status === check.expectedHttpStatus;
  if (!expected && !response.ok && !redirectStatuses.includes(response.status)) return { status: 'outage', detail: 'http_error' };
  if (expected && check.verifyResponse && await check.verifyResponse(response)) return null;
  if (expected && check.json && /^application\/json\b/i.test(contentType)) {
    if (check.corsOrigin && response.headers.get('access-control-allow-origin') !== check.corsOrigin) {
      return { status: 'outage', detail: 'cors_error' };
    }
    const body = await readBody(response, { limit: 524_288 });
    try {
      if (check.json(JSON.parse(body))) return null;
    } catch {
      // Treat malformed JSON like any other unexpected response.
    }
  }
  return { status: 'outage', detail: 'unexpected_response' };
}

function successfulObservation(observation) {
  const detail = observation.latencyMs >= slowAfterMs ? 'slow_response' : 'reachable';
  return { ...observation, status: 'operational', detail };
}

async function probe(check, fetcher, external) {
  if (!check.url) return { status: 'unknown', detail: 'not_configured', latencyMs: null };
  const started = Date.now();
  const controller = new AbortController();
  let timer;
  let httpStatus;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({ status: 'outage', detail: 'timeout' });
      controller.abort();
    }, timeoutMs);
  });

  const request = async () => {
    let response;
    try {
      const url = new URL(check.url);
      if (check.fresh) url.searchParams.set('status_probe', crypto.randomUUID());
      response = await (check.fetcher ?? fetcher)(url.href, {
        cache: 'no-store',
        method: check.method ?? 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: { 'User-Agent': `KooMean-Status/1.0 (${external ? 'external' : 'worker'})`,
          ...(check.corsOrigin && { Origin: check.corsOrigin }),
          ...(check.bearerToken && { Authorization: `Bearer ${check.bearerToken}` }) },
        signal: controller.signal,
      });
      httpStatus = response.status;
      return await inspectResponse(response, check);
    } catch {
      return { status: 'outage', detail: controller.signal.aborted ? 'timeout' : 'network_error' };
    } finally {
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
    }
  };

  const result = await Promise.race([deadline, request()]);
  clearTimeout(timer);
  const latencyMs = Math.max(0, Date.now() - started);
  const observation = { latencyMs, ...(httpStatus && { httpStatus }) };
  return result ? { ...result, ...observation } : successfulObservation(observation);
}

function readObservation(check, observations) {
  const result = observations.get(check.source ?? check);
  if (!check.source) return result;
  const { checkResults, ...observation } = result;
  if (!checkResults) return { ...observation, status: 'unknown' };
  if (checkResults[check.id] === null) return { ...observation, status: 'unknown', detail: 'access_blocked' };
  if (!checkResults[check.id]) return { ...observation, status: 'outage', detail: 'dependency_unavailable' };
  return successfulObservation(observation);
}

function summarize(results, checks) {
  const configured = results.filter((result) => result.detail !== 'not_configured');
  const maintenance = configured.find((result) => result.status === 'maintenance');
  if (maintenance && configured.some((result) => ['operational', 'degraded'].includes(result.status))) return maintenance;
  const outage = configured.find((result) => result.status === 'outage');
  if (outage) {
    if (configured.every(({ status, detail }) => status === 'outage' || (status === 'unknown' && detail === 'tunnel_unavailable'))) return outage;
    return { status: 'degraded', detail: 'partial_failure' };
  }
  return maintenance
    ?? configured.find((result) => result.status === 'unknown')
    ?? configured.find((result) => result.status === 'degraded')
    ?? results.find((result, index) => checks[index].required && result.detail === 'not_configured')
    ?? configured[0]
    ?? { status: 'unknown', detail: 'not_configured' };
}

export async function runChecks({ fetcher = fetch, env = {}, external = false } = {}) {
  const plans = services.map((service) => ({ id: service.id, checks: checksFor(service, env) }));
  const queue = [...new Set(plans.flatMap((plan) => plan.checks.map((check) => check.source ?? check)))];
  const observations = new Map();
  let next = 0;
  let retriesLeft = maxRetriesPerRun;
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, async () => {
    while (next < queue.length) {
      const check = queue[next++];
      const first = await probe(check, fetcher, external);
      // Retry the shared request once, before splitting it into service results.
      const transportFailure = first.detail === 'timeout' || first.detail === 'network_error';
      if (transportFailure && (first.httpStatus ?? 0) < 400 && retriesLeft > 0) {
        retriesLeft--;
        const retry = await probe(check, fetcher, external);
        observations.set(check, { ...retry, retryReason: first.detail, firstLatencyMs: first.latencyMs });
      } else {
        observations.set(check, first);
      }
    }
  }));
  const checkedAt = new Date().toISOString();
  return plans.map(({ id, checks }) => {
    const login = id === 'shorturl' ? observations.get(checks.find((check) => check.id === 'login')) : undefined;
    const results = checks.map((check) => {
      const result = readObservation(check, observations);
      if (check.id === 'redirect' && result.httpStatus === 503 && result.detail === 'http_error' &&
          login?.status === 'maintenance') {
        // The HEAD response has no body, so use the maintenance page from the same service.
        return { ...result, status: 'maintenance', detail: 'upstream_maintenance', reopenAt: login.reopenAt };
      }
      return result;
    });
    const { status, detail } = summarize(results, checks);
    const latencies = results.map((result) => result.latencyMs).filter(Number.isFinite);
    return {
      id,
      status,
      checkedAt,
      latencyMs: latencies.length ? Math.max(...latencies) : null,
      detail,
      checks: results.flatMap(({ status, detail, httpStatus, reopenAt, latencyMs, retryReason, firstLatencyMs }, index) => {
        const check = checks[index];
        if (external && check.primaryOnly && detail === 'not_configured') return [];
        return [{ id: check.id, status, reason: detail, ...(httpStatus && !(check.source ?? check).omitHttpStatus && { httpStatus }),
          ...(Number.isInteger(latencyMs) && { latencyMs }), ...(reopenAt && { reopenAt }),
          ...(retryReason && { retryReason, firstLatencyMs }) }];
      }),
    };
  });
}
