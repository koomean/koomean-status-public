const driveOrigin = 'https://drive.koomean.com';
const expectedBytes = new TextEncoder().encode('Koo Mean Drive status check v1\n');
const sharePath = /^(?:\/drive)?\/d\/[sf]\/[A-Za-z0-9_-]{1,200}(?=\/|$)/;
const apiPath = /^\/webapi\/entry\.cgi(?:\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\/)?koomean-drive-status-canary\.txt)?$/;
const accountParameters = /^(?:_?sid|synotoken|account|passwd|password)$/i;

export function driveCanaryUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.origin !== driveOrigin || url.username || url.password || url.hash ||
        [...url.searchParams.keys()].some((name) => accountParameters.test(name))) return null;

    const share = url.pathname.match(sharePath);
    const path = share ? url.pathname.slice(share[0].length) : url.pathname;
    if (share && (path === '' || path === '/')) return url.href;

    const api = url.searchParams.getAll('api');
    const methods = url.searchParams.getAll('method');
    const tokens = url.searchParams.getAll('sharing_token');
    if (apiPath.test(path) && api.length === 1 && api[0] === 'SYNO.SynologyDrive.Files' &&
        methods.length === 1 && methods[0] === 'download' && tokens.length === 1 && tokens[0].trim()) return url.href;
  } catch {
    // The secret must be a valid absolute URL on Drive.
  }
  return null;
}

export async function verifyDriveCanary(response) {
  if (response.status !== 200 || response.redirected || !response.body) return false;
  const reader = response.body.getReader();
  let offset = 0;
  let done = false;
  try {
    while (!done) {
      const result = await reader.read();
      done = result.done;
      if (done) return offset === expectedBytes.length;
      const chunk = result.value;
      if (chunk.length > expectedBytes.length - offset) return false;
      if (chunk.some((byte, index) => byte !== expectedBytes[offset + index])) return false;
      offset += chunk.length;
    }
    return false;
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
