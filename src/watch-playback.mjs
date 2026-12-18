const origin = 'https://watch.koomean.com';
const internalUrl = 'https://watch-playback.internal/check';
const sessionKey = 'viewer-session';
const viewerLifetimeMs = 7 * 24 * 60 * 60_000;
const renewEarlyMs = 24 * 60 * 60_000;
const invitePattern = /^[A-Za-z0-9_-]{43}$/;
const clipPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const browserCookieName = '__Host-watch-browser';
const headers = { 'Cache-Control': 'no-store' };

function config(env) {
  const clip = env.STATUS_WATCH_PLAYBACK_CLIP;
  const invite = env.STATUS_WATCH_PLAYBACK_TOKEN;
  return clipPattern.test(clip ?? '') && invitePattern.test(invite ?? '') ? { clip, invite } : null;
}

export function watchPlaybackSource(env) {
  if (!env.WATCH_PLAYBACK || !config(env)) return null;
  return {
    url: internalUrl,
    omitHttpStatus: true,
    fetcher(url, options) {
      return env.WATCH_PLAYBACK.getByName('viewer').fetch(url, { signal: options.signal });
    },
    readChecks(payload, code) {
      if (code !== 200 || ![true, false, null].includes(payload?.playback)) return null;
      if (payload.transport !== undefined) {
        if (payload.playback !== null || !['timeout', 'network_error'].includes(payload.transport)) return null;
        return { transport: payload.transport };
      }
      return { playback: payload.playback };
    },
  };
}

async function boundedBody(response, maximum) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maximum);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, used);
      if (value.length > maximum - used) return null;
      bytes.set(value, used);
      used += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function readSetCookie(response, name) {
  const standard = response.headers.getSetCookie?.() ?? [];
  const values = standard.length ? standard : response.headers.getAll?.('Set-Cookie') ?? [];
  const prefix = `${name}=`;
  const value = values.find((item) => item.startsWith(prefix))?.slice(prefix.length).split(';', 1)[0];
  return invitePattern.test(value ?? '') ? value : null;
}

function cookieHeader(name, session) {
  if (!session) return {};
  return { Cookie: `${name}=${session.viewer}; ${browserCookieName}=${session.browser}` };
}

async function validMp4Range(response, mediaType, firstBox) {
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (response.status !== 206 || !/^bytes 0-31\/\d+$/i.test(response.headers.get('Content-Range') ?? '') ||
      contentType !== mediaType) {
    if (response.body) void response.body.cancel().catch(() => {});
    return false;
  }
  const bytes = await boundedBody(response, 32);
  return bytes?.length === 32 && firstBox.test(new TextDecoder().decode(bytes.subarray(4, 8)));
}

async function probePlayback({ clip, invite }, fetcher, storage, now, signal) {
  const viewerCookieName = `__Host-watch-${clip}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(invite));
  const identity = btoa(String.fromCharCode(...new Uint8Array(digest)));
  const saved = await storage.get(sessionKey);
  let session = saved?.clip === clip && saved.identity === identity ? saved : null;
  const request = (path, options) => fetcher(`${origin}${path}`, {
    cache: 'no-store', redirect: 'manual', credentials: 'omit', signal, ...options,
  });
  if (!session || session.expires <= now + renewEarlyMs) {
    const response = await request(`/api/watch/${clip}/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...cookieHeader(viewerCookieName, session) },
      body: JSON.stringify({ token: invite }),
    });
    const viewer = readSetCookie(response, viewerCookieName);
    const browser = readSetCookie(response, browserCookieName);
    if (response.body) void response.body.cancel().catch(() => {});
    if (response.status === 200 && viewer && browser) {
      session = { clip, identity, viewer, browser, expires: now + viewerLifetimeMs };
      await storage.put(sessionKey, session);
    } else if (!session || session.expires <= now) {
      return null;
    }
  }

  const mediaPath = `/media/${clip}/`;
  const cookies = cookieHeader(viewerCookieName, session);
  const playlist = await request(`${mediaPath}index.m3u8`, { headers: cookies });
  if (playlist.status !== 200 || !/^application\/vnd\.apple\.mpegurl\b/i.test(playlist.headers.get('Content-Type') ?? '')) {
    if (playlist.body) void playlist.body.cancel().catch(() => {});
    return false;
  }
  const bytes = await boundedBody(playlist, 4096);
  const manifest = bytes ? new TextDecoder().decode(bytes) : '';
  if (!manifest.startsWith('#EXTM3U') || !/^#EXT-X-MAP:URI="init\.mp4"\r?$/m.test(manifest) ||
      !/^part-000000\.m4s\r?$/m.test(manifest)) return false;

  const range = { headers: { ...cookies, Range: 'bytes=0-31' } };
  const media = await Promise.allSettled([
    request(`${mediaPath}init.mp4`, range).then((response) => validMp4Range(response, 'video/mp4', /^ftyp$/)),
    request(`${mediaPath}part-000000.m4s`, range).then((response) => validMp4Range(response, 'video/iso.segment', /^(styp|sidx|moof)$/)),
  ]);
  // A bad media response confirms failure even if the other request timed out.
  if (media.some((result) => result.status === 'fulfilled' && !result.value)) return false;
  const interrupted = media.find((result) => result.status === 'rejected');
  if (interrupted) throw interrupted.reason;
  return true;
}

export class WatchPlayback {
  constructor(context, env, { fetcher = fetch, clock = Date.now } = {}) {
    this.storage = context.storage;
    this.env = env;
    this.fetcher = fetcher;
    this.clock = clock;
  }

  async fetch(request) {
    if (request.url !== internalUrl || request.method !== 'GET') return new Response(null, { status: 404 });
    const options = config(this.env);
    if (!options) return Response.json({ playback: null }, { headers });
    if (!this.pending) {
      const signal = AbortSignal.timeout(6_000);
      this.pending = probePlayback(options, this.fetcher, this.storage, this.clock(), signal)
        .then((playback) => ({ playback }))
        .catch((error) => ({
          playback: null,
          transport: signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'network_error',
        }))
        .finally(() => { this.pending = undefined; });
    }
    return Response.json(await this.pending, { headers });
  }
}
