import { driveCanaryUrl, verifyDriveCanary } from './drive-canary.mjs';
import { watchPlaybackSource } from './watch-playback.mjs';

const api = 'https://koomean-proxy.meanchannel52.workers.dev/';
const drive = 'https://drive.koomean.com';

const serviceUrls = {
  portal: 'https://koomean.com/',
  blog: 'https://blog.koomean.com/',
  link: 'https://link.koomean.com/',
  watch: 'https://watch.koomean.com/',
  lunav: 'https://lunavision.koomean.com/',
  terms: 'https://termsofservice.koomean.com/',
  privacy: 'https://privacypolicy.koomean.com/',
  shorturl: 'https://shorturl.koomean.com/',
  dashboard: 'https://dashboard.koomean.com/',
  api: `${api}?action=ping`,
  synology: `${drive}/`,
};

function website(url, title, contentId) {
  return { id: 'website', label: 'หน้าเว็บไซต์', labelEn: 'Website', url, title, contentId, fresh: true };
}

function sharedApi(id, label, labelEn, query, json, client) {
  return { id, label, labelEn, url: `${api}?${query}`, json, fresh: true, sharedMaintenance: true,
    corsOrigin: new URL(serviceUrls[client]).origin };
}

const applications = sharedApi('applications', 'ข้อมูลแอปในฐานข้อมูล', 'App catalogue database reads',
  'client=portal&action=bootstrap', (payload) => Array.isArray(payload?.applications), 'portal');
const posts = sharedApi('posts', 'ข้อมูลโพสต์ในฐานข้อมูล', 'Blog post database reads',
  'client=blog&action=postsOnly&limit=1', (payload) => payload?.success === true && Array.isArray(payload.posts), 'blog');
const articles = sharedApi('articles', 'ข้อมูลบทความในฐานข้อมูล', 'Blog article database reads',
  'client=blog&action=listArticles&limit=1', (payload) => payload?.success === true && Array.isArray(payload.articles), 'blog');
const links = sharedApi('links', 'ข้อมูลลิงก์ในฐานข้อมูล', 'Link directory database reads',
  'client=site&action=bootstrap', (payload) => Array.isArray(payload?.links), 'link');
const sharedDatabase = sharedApi('database', 'การเชื่อมต่อฐานข้อมูล D1', 'D1 database connectivity',
  'action=maintenanceStatus', (payload) => payload?.success === true && typeof payload.maintenance?.active === 'boolean', 'dashboard');
const dashboardAuth = {
  ...sharedApi('auth', 'การตอบกลับของ API เข้าสู่ระบบ', 'Dashboard authentication API response',
    'client=dashboard&action=adminDashboard', (payload) => payload?.success === false && payload.code === 401, 'dashboard'),
  expectedHttpStatus: 401,
};

function driveApiAvailable(payload) {
  return payload?.success === true && ['SYNO.API.Auth', 'SYNO.SynologyDrive.Index'].every((key) => {
    const apiInfo = payload.data?.[key];
    return typeof apiInfo?.path === 'string' && apiInfo.path.length > 0 && Number.isInteger(apiInfo.maxVersion);
  });
}

const watchHealth = {
  url: `${serviceUrls.watch}health`,
  fresh: true,
  readChecks(payload, httpStatus) {
    const { database, processor } = payload?.checks ?? {};
    if (typeof database !== 'boolean' || typeof processor !== 'boolean') return null;
    const ok = database && processor;
    return payload.ok === ok && httpStatus === (ok ? 200 : 503) ? { database, processor } : null;
  },
};

const checks = {
  portal: [website(serviceUrls.portal, /^Koo Mean Portal$/i, 'main-content'), applications],
  blog: [website(serviceUrls.blog, /^Koo Mean Blog$/i, 'feed-main'), posts, articles],
  link: [website(serviceUrls.link, /^Koo Mean SITE(?: V[.\s]*\d+(?:\.\d+)*)?$/i, 'links-container'), links],
  watch: [
    website(serviceUrls.watch, /^Koo Mean Watch\s*(?:\||$)/i, 'home-title'),
    { ...website(`${serviceUrls.watch}admin/login`, /· Koo Mean Watch$/i, 'login-heading'),
      id: 'login', label: 'หน้าเข้าสู่ระบบ Watch', labelEn: 'Watch owner sign-in page' },
    { id: 'database', label: 'ฐานข้อมูล Watch', labelEn: 'Watch database', url: null, required: true },
    { id: 'processor', label: 'ตัวประมวลผลวิดีโอ Watch', labelEn: 'Watch video processor', url: null, required: true },
    { id: 'playback', label: 'การเล่นคลิปส่วนตัว', labelEn: 'Private playback', url: null, required: true, primaryOnly: true },
  ],
  dashboard: [
    website(serviceUrls.dashboard, /Koo Mean.*Admin Dashboard/i, 'google-button'), sharedDatabase, dashboardAuth,
    { id: 'admin_data', label: 'ข้อมูลหลังเข้าสู่ระบบ', labelEn: 'Authenticated dashboard data', url: null, required: true },
  ],
  terms: [website(serviceUrls.terms, /ข้อกำหนดการใช้บริการ|terms of service/i, 'agreement')],
  privacy: [website(serviceUrls.privacy, /นโยบายความเป็นส่วนตัว|privacy policy/i, 'scope')],
  lunav: [
    website(serviceUrls.lunav, /^LunaV(?:\s|$)/i, 'hero-title'),
    { ...website(`${serviceUrls.lunav}demo.html`, /^(?:ทดลองแอป|Web Demo)\s*—\s*LunaV$/i, 'main'),
      id: 'demo', label: 'หน้าเดโม LunaV', labelEn: 'LunaV web demo' },
  ],
  shorturl: [
    { id: 'database', label: 'การเชื่อมต่อฐานข้อมูลลิงก์', labelEn: 'Short link database connectivity',
      url: `${serviceUrls.shorturl}health`, fresh: true, json: (payload) => payload?.ok === true && typeof payload.version === 'string' },
    { ...website(`${serviceUrls.shorturl}login`, /^เข้าสู่ระบบ · Koo Mean$/i, 'username'),
      id: 'login', label: 'หน้าเข้าสู่ระบบ Short URL', labelEn: 'Short URL sign-in page',
      maintenanceTitle: /^กำลังปรับปรุงระบบ · Koo Mean$/i },
    { id: 'redirect', label: 'การทำงานของลิงก์สั้น', labelEn: 'Short link redirect',
      url: `${serviceUrls.shorturl}statuscheck`, redirectTo: 'https://status.koomean.com/', method: 'HEAD' },
  ],
  api: [sharedDatabase, applications, posts, articles, links],
  synology: [
    website(`${serviceUrls.synology}?launchApp=SYNO.SDS.Drive.Application`, /^Koo(?:\s|&nbsp;)+Mean(?:\s|&nbsp;)+NAS$/i, 'sds-login-vue'),
    { id: 'drive_api', label: 'API สาธารณะของ Synology Drive', labelEn: 'Public Synology Drive API', fresh: true,
      url: `${drive}/webapi/entry.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.API.Auth,SYNO.SynologyDrive.Index`,
      json: driveApiAvailable },
    { id: 'database', label: 'การอ่านข้อมูล Synology Drive', labelEn: 'Synology Drive data reads', url: null, required: true },
  ],
};

const components = [
  { id: 'portal', name: 'Koo Mean Portal', group: 'Websites', description: 'หน้าเว็บรวมแอปและบริการ', descriptionEn: 'Directory of apps and services', critical: true },
  { id: 'blog', name: 'Koo Mean Blog', group: 'Websites', description: 'หน้าโพสต์และบทความ', descriptionEn: 'Blog posts and articles' },
  { id: 'link', name: 'Koo Mean Site', group: 'Websites', description: 'หน้าโปรไฟล์และลิงก์', descriptionEn: 'Profile and links' },
  { id: 'watch', name: 'Koo Mean Watch', group: 'Websites', description: 'รับชมวิดีโอผ่านลิงก์เชิญ', descriptionEn: 'Private video screenings by invitation', critical: true },
  { id: 'lunav', name: 'LunaV', group: 'Websites', description: 'เว็บไซต์โครงการ LunaV', descriptionEn: 'LunaV project website' },
  { id: 'terms', name: 'Terms of Service', group: 'Websites', description: 'หน้าข้อกำหนดการใช้บริการ', descriptionEn: 'Terms of service' },
  { id: 'privacy', name: 'Privacy Policy', group: 'Websites', description: 'หน้านโยบายความเป็นส่วนตัว', descriptionEn: 'Privacy policy' },
  { id: 'shorturl', name: 'Short URL', group: 'Platform', description: 'ระบบบริการลิงก์สั้น', descriptionEn: 'Link shortening service', critical: true },
  { id: 'dashboard', name: 'Admin Dashboard', group: 'Platform', description: 'หน้าเข้าสู่ระบบของผู้ดูแล', descriptionEn: 'Administrator sign-in page' },
  { id: 'api', name: 'Shared API', group: 'Platform', description: 'ข้อมูลแอปใน Portal โพสต์และบทความใน Blog และรายการลิงก์', descriptionEn: 'Public app catalogue, blog content, and link directory data', critical: true },
  { id: 'synology', name: 'Koo Mean Drive', group: 'Infrastructure', description: 'หน้าเข้าสู่ระบบ Koo Mean Drive', descriptionEn: 'Koo Mean Drive sign-in page' },
];

export const services = components.map((component) => ({
  ...component,
  url: serviceUrls[component.id],
  checks: checks[component.id],
}));

function httpsTarget(value) {
  try {
    const target = new URL(value);
    if (target.protocol === 'https:' && !target.username && !target.password) return target;
  } catch {
    // An optional check requires a valid HTTPS destination.
  }
  return null;
}

export function checksFor(service, env) {
  if (service.id === 'shorturl') {
    const slug = env.STATUS_SHORTURL_CANARY_SLUG;
    const target = httpsTarget(env.STATUS_SHORTURL_CANARY_TARGET);
    if (typeof slug === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(slug) && target) {
      return service.checks.map((check) => check.id === 'redirect' ? {
        ...check,
        url: `${serviceUrls.shorturl}${slug}`,
        redirectTo: target.href,
      } : check);
    }
  }
  if (service.id === 'synology') {
    const canary = driveCanaryUrl(env.STATUS_SYNOLOGY_CANARY_URL);
    if (canary) {
      return service.checks.map((check) => check.id === 'database' ? {
        ...check, url: canary, verifyResponse: verifyDriveCanary,
      } : check);
    }
    const path = env.STATUS_SYNOLOGY_HEALTH_PATH;
    if (typeof path === 'string' && /^(?:\/[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)+\/?$/i.test(path)) {
      return service.checks.map((check) => check.id === 'database' ? {
        ...check, url: `${drive}${path}`, fresh: true, json: (payload) => payload?.ok === true,
      } : check);
    }
  }
  if (service.id === 'dashboard' && /^[a-f0-9]{64}$/.test(env.DASHBOARD_STATUS_TOKEN ?? '')) {
    return service.checks.map((check) => check.id === 'admin_data' ? {
      ...check,
      url: `${api}internal/status/dashboard`,
      bearerToken: env.DASHBOARD_STATUS_TOKEN,
      json: (payload) => payload?.ok === true,
    } : check);
  }
  if (service.id === 'watch') {
    const playback = watchPlaybackSource(env);
    return service.checks.map((check) => {
      if (check.id === 'playback' && playback) return { ...check, source: playback };
      if (env.STATUS_WATCH_HEALTH_ENABLED === 'true' && ['database', 'processor'].includes(check.id)) return { ...check, source: watchHealth };
      return check;
    });
  }
  return service.checks;
}
