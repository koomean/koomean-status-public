"use strict";

const overviewMarks = { operational: "operational", degraded: "alert", outage: "alert", maintenance: "maintenance", unknown: "alert" };
const knownGroups = new Set(["Websites", "Platform", "Infrastructure"]);
const incidentTones = { investigating: "degraded", identified: "degraded", monitoring: "maintenance", resolved: "operational" };
const defaultStaleMinutes = 15;
const timeZone = "Asia/Bangkok";
const workerStatusEndpoint = "https://koomean-status.meanchannel52.workers.dev/api/status";
const presenceEndpoint = "https://koomean-status.meanchannel52.workers.dev/api/presence";
const presencePollMs = 15_000;
const get = (id) => document.getElementById(id);
const i18n = globalThis.statusI18n;
const preferences = globalThis.statusPreferences;
const refresh = get("refresh");
const backupLink = get("backup-link");
const mirrorPage = backupLink.origin === window.location.origin;
const mirrorStatusEndpoint = new URL("status-data.json", backupLink.href).href;
const liveVisitors = get("live-visitors");
const liveSites = [...liveVisitors.querySelectorAll("[data-live-site]")];
if (mirrorPage) {
  backupLink.href = "https://status.koomean.com/";
  backupLink.dataset.i18n = "primaryPage";
}

let language;
let timeFormat;
let dayFormat;
let percentFormat;
let lastRender;
let lastSnapshot;
let nextStatusExpiry = Infinity;
let loading = false;
let lastAnnouncement = "";
let presence;
let presenceLoading = false;

const t = (key, vars) => i18n.text(language, key, vars);
const plural = (key, count, vars) => i18n.plural(language, key, count, vars);
const statusLabel = (state) => t(`status.${state}`);

function applyLanguage() {
  const choice = preferences.get("language");
  const next = choice === "system"
    ? i18n.systemLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]) : choice;
  if (language === next) return;
  language = next;
  const locale = i18n.locale(language);
  timeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone });
  dayFormat = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone });
  percentFormat = new Intl.NumberFormat(locale, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  document.documentElement.lang = language;
  document.title = t("title");
  document.querySelector('meta[name="description"]').content = t("description");
  for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll("[data-i18n-label]")) node.setAttribute("aria-label", t(node.dataset.i18nLabel));
  if (lastRender) render(...lastRender);
  renderPresence();
}

function renderPresence() {
  liveVisitors.dataset.live = String(Boolean(presence));
  get("live-visitors-sites").hidden = !presence;
  get("live-visitors-total").hidden = !presence;
  const message = presence
    ? t("liveVisitorsWindow", { seconds: presence.windowSeconds })
    : t(presence === null ? "liveVisitorsUnavailable" : "liveVisitorsLoading");
  get("live-visitors-message").textContent = message;
  if (!presence) return;

  const formatCount = new Intl.NumberFormat(i18n.locale(language));
  for (const node of liveSites) node.textContent = formatCount.format(presence.sites[node.dataset.liveSite]);
  get("live-visitors-number").textContent = formatCount.format(presence.total);
}

async function refreshPresence() {
  if (document.hidden || presenceLoading) return;
  presenceLoading = true;
  try {
    const response = await fetch(presenceEndpoint, {
      cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error("Live visitor counts unavailable");
    const data = await response.json();
    const validCount = (value) => Number.isSafeInteger(value) && value >= 0;
    if (!validCount(data.total) || !Number.isSafeInteger(data.windowSeconds) || data.windowSeconds <= 0 ||
        !liveSites.every((node) => validCount(data.sites?.[node.dataset.liveSite]))) {
      throw new Error("Invalid visitor counts");
    }
    presence = data;
  } catch {
    presence = null;
  } finally {
    presenceLoading = false;
    renderPresence();
  }
}

function setupPreferences() {
  const menu = get("preferences");
  for (const key of ["theme", "language"]) {
    const select = get(`${key}-select`);
    select.value = preferences.get(key);
    select.addEventListener("change", () => {
      preferences.set(key, select.value);
      if (key === "language") applyLanguage();
    });
  }
  document.addEventListener("click", (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary").focus();
  });
  window.addEventListener("languagechange", applyLanguage);
  menu.hidden = false;
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content != null) node.textContent = content;
  return node;
}

function dateMs(value) {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function formatTime(value) {
  const parsed = dateMs(value);
  return Number.isFinite(parsed) ? timeFormat.format(parsed) : "";
}

function timeNode(value) {
  const node = element("time", "", formatTime(value));
  if (node.textContent) node.dateTime = value;
  return node;
}

function rowStatus(value) {
  return Object.hasOwn(overviewMarks, value) ? value : "unknown";
}

function pill(state, label = statusLabel(state)) {
  const badge = element("span", "pill", label);
  badge.dataset.state = state;
  return badge;
}

function empty(message) {
  return element("p", "empty-state", message);
}

function listed(value) {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];
}

function makeDetail(containerId, id, className, open = false) {
  const node = element("details", className);
  node.id = `${containerId}-${id}`;
  node.open = document.getElementById(node.id)?.open ?? open;
  return node;
}

function svg(tag, attributes = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

const iconPaths = {
  portal: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  blog: "M4 3h13v15a3 3 0 0 0 3 3H6a2 2 0 0 1-2-2zM17 8h4v11q0 2-2 2M8 8h5m-5 4h5m-5 4h3",
  link: "M9 15l6-6M6 12l-1.5 1.5a4.25 4.25 0 0 0 6 6L14 16M10 8l3.5-3.5a4.25 4.25 0 0 1 6 6L18 12",
  watch: "M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM10 8.5l6 3.5-6 3.5z",
  lunav: "M2 12Q12-3 22 12 12 27 2 12ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0",
  terms: "M5 2.5h9l5 5v14H5zM14 3v5h5M9 12h6m-6 4h4",
  privacy: "M12 2l8 3v6q0 6-8 11-8-5-8-11V5zM8.5 11.5l2.5 2.5 5-5",
  shorturl: "M13 3h8v8m0-8L10 14M9 5H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-4",
  dashboard: "M3 3h8v11H3zM15 3h6v6h-6zM3 18h8v3H3zM15 13h6v8h-6z",
  api: "M7 6l-6 6 6 6m10-12 6 6-6 6M14 4l-4 16",
  synology: "M3 13l3-9h12l3 9v6q0 1-1 1H4q-1 0-1-1zM3 13h18M7 16.5h.1m3.9 0h.1",
  external: "M7 17L17 7M7 7h10v10",
  operational: "M5 12l5 5 9-10",
  maintenance: "M12 5v7l4 3",
  alert: "M12 5v9m0 4v.2",
  left: "M15 6l-6 6 6 6",
  right: "M9 6l6 6-6 6",
};

function icon(name) {
  const node = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
  node.append(svg("path", { d: iconPaths[name] ?? iconPaths.portal }));
  return node;
}

const dayKeys = { operational: "status.operational", degraded: "mixedDay", outage: "fullDay",
  maintenance: "status.maintenance", unknown: "noData", notice: "notice" };
const dayState = (value) => Object.hasOwn(dayKeys, value) ? value : "unknown";
const selections = new Map();
let activeFilter = "all";
const ms = (duration) => Number.isInteger(duration) && duration >= 0
  ? t("shortMs", { duration: duration.toLocaleString(i18n.locale(language)) }) : "—";
const clockTime = (value) => new Intl.DateTimeFormat(i18n.locale(language),
  { hour: "2-digit", minute: "2-digit", timeZone, hourCycle: "h23" }).format(dateMs(value));

function dayReport(day, service) {
  const report = element("div", "day-report");
  report.setAttribute("aria-live", "polite");
  const state = dayState(day.status);
  const counts = day.counts;
  report.append(pill(state, t(dayKeys[state])));
  const dayStart = dateMs(day.date + "T00:00:00+07:00");
  for (const incident of service.incidents) {
    if (dateMs(incident.startedAt) >= dayStart + 86400000 || dateMs(incident.resolvedAt) <= dayStart) continue;
    const link = element("a", "day-incident", t("incidentsHeading") + " · " + incident.title);
    link.href = "#incident-" + encodeURIComponent(incident.id);
    link.addEventListener("click", () => {
      const target = get("incident-" + incident.id);
      if (target) target.open = true;
    });
    report.append(link);
  }
  if (!counts) {
    report.append(element("p", "", t("noCounts")));
    return report;
  }
  const { operational, degraded, outage, maintenance, unknown, legacy, slow, recovered } = counts;
  const total = operational + degraded + outage + maintenance + unknown;
  report.append(element("strong", "day-total", t("dayTotal", { count: total })));
  if (!total) return report;
  const grid = element("dl", "count-grid");
  const columns = [["countPassed", operational], ["countPartial", degraded - legacy], ["countDown", outage],
    ["status.maintenance", maintenance], ["status.unknown", unknown], ["notice", legacy]];
  for (const [key, value] of columns) {
    if (!value && ["status.maintenance", "status.unknown", "notice"].includes(key)) continue;
    const field = element("div");
    field.append(element("dt", "", t(key)), element("dd", "", value));
    grid.append(field);
  }
  report.append(grid);
  if (Number.isFinite(dateMs(day.failure?.checkedAt)) && listed(day.failure.checks).length) {
    const evidence = element("div", "failure");
    evidence.append(element("strong", "", t("lastFailure")),
      element("span", "", clockTime(day.failure.checkedAt) + " · " + t(day.failure.source)));
    for (const check of day.failure.checks) {
      const match = service.checks.find((item) => item.id === check.id);
      const label = language === "en" ? match?.labelEn : match?.label;
      const http = check.httpStatus ? t("statusHttpCode", { code: check.httpStatus }) : "";
      const duration = Number.isInteger(check.latencyMs) ? ms(check.latencyMs) : "";
      evidence.append(element("p", "", [label || check.id, t("reason." + check.reason), http, duration].filter(Boolean).join(" · ")));
    }
    report.append(evidence);
  }
  for (const [key, count] of [["slowCount", slow], ["recoveredCount", recovered], ["legacyNote", legacy]]) {
    if (count) report.append(element("p", "day-note", t(key, { count })));
  }
  return report;
}

function historyStrip(service, panel, selection, open) {
  const days = listed(service.days).filter(({ date }) =>
    /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(dateMs(date)))
    .sort((a, b) => a.date.localeCompare(b.date)).slice(-30);
  const bars = element("div", "history-bars");
  if (!days.length) {
    panel.append(element("p", "", t("noDailyHistory")));
    return bars;
  }
  bars.setAttribute("role", "group");
  bars.setAttribute("aria-label", t("selectDay"));
  const heading = element("div", "panel-heading");
  heading.append(element("h3", "", t("dailyResults")));
  const controls = element("div", "day-controls");
  const date = element("time");
  const [prev, next] = ["left", "right"].map((dir) => {
    const button = element("button", "go-day");
    button.type = "button";
    button.setAttribute("aria-label", t(dir === "left" ? "previousDay" : "nextDay"));
    button.append(icon(dir));
    return button;
  });
  controls.append(prev, date, next);
  heading.append(controls);
  panel.append(heading);
  let index = days.findIndex((day) => day.date === selection.date);
  const select = (i, reveal = true) => {
    if (!days[i]) return;
    index = i;
    const day = days[i];
    if (reveal) {
      selection.date = day.date;
      open(true);
    }
    date.textContent = dayFormat.format(dateMs(day.date));
    date.dateTime = day.date;
    prev.disabled = i === 0;
    next.disabled = i === days.length - 1;
    Array.from(bars.children).forEach((button, j) => {
      button.tabIndex = i === j ? 0 : -1;
      button.setAttribute("aria-pressed", String(i === j));
    });
    const report = dayReport(day, service);
    if (panel.lastElementChild === heading) panel.append(report);
    else panel.lastElementChild.replaceWith(report);
  };
  days.forEach((day, i) => {
    const state = dayState(day.status);
    const button = element("button", "day-button");
    button.type = "button";
    button.dataset.state = state;
    const caption = dayFormat.format(dateMs(day.date)) + " · " + t(dayKeys[state]);
    button.setAttribute("aria-label", caption);
    button.dataset.caption = caption;
    button.addEventListener("click", () => select(i));
    bars.append(button);
  });
  bars.addEventListener("keydown", (event) => {
    const keys = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: days.length - 1 };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    select(keys[event.key]);
    bars.children[index].focus({ preventScroll: true });
  });
  prev.addEventListener("click", () => select(index - 1));
  next.addEventListener("click", () => select(index + 1));
  select(index < 0 ? days.length - 1 : index, false);
  return bars;
}

function serviceAddress(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function diagnosticList(service, selection) {
  const panel = element("section", "diagnostics");
  const heading = element("div", "panel-heading");
  heading.append(element("h3", "", t("componentChecks")));
  const picker = element("select", "run-picker");
  picker.setAttribute("aria-label", t("run"));
  const runs = listed(service.recent).filter((run) => ["worker", "external"].includes(run.source) && Number.isFinite(dateMs(run.checkedAt)));
  picker.add(new Option(t("currentRun"), ""));
  for (const run of runs) {
    picker.add(new Option(clockTime(run.checkedAt) + " · " + t(run.source) + " · " + statusLabel(rowStatus(run.status)), run.source + run.checkedAt));
  }
  picker.value = selection.run || "";
  if (picker.selectedIndex < 0) picker.selectedIndex = 0;
  if (runs.length) heading.append(picker);
  const body = element("div");
  const draw = () => {
    selection.run = picker.value;
    const run = runs[picker.selectedIndex - 1];
    const current = service.checks;
    const items = run ? listed(run.checks).map((entry) => ({
      ...current.find((c) => c.id === entry.id), httpStatus: null, latencyMs: null, retryReason: null,
      ...entry, checkedAt: run.checkedAt,
    })) : current;
    const list = element("ul", "diagnostics-list");
    body.replaceChildren(list);
    if (!run && service.status === "degraded" && !items.some((c) => c.status === "outage")) {
      body.prepend(element("p", "explanation", t(service.affected ? "openNotice" : "partialSource")));
    }
    if (!items.length) list.append(element("li", "", t("noComponentChecks")));
    for (const check of items) {
      const row = element("li", "diagnostic");
      const label = language === "en" ? check.labelEn || check.label : check.label;
      const state = rowStatus(check.status);
      const slow = state === "operational" && check.reason === "slow_response";
      row.append(element("strong", "diagnostic-name", label || check.id), pill(state, slow ? t("slowPass") : statusLabel(state)));
      const key = "reason." + check.reason;
      let copy = t(key) === key ? t("reason.not_checked") : t(key);
      if (check.reason === "reachable" && check.id === "playback") copy = t("watchRead");
      if (check.reason === "reachable" && check.id === "database" && service.id === "synology") copy = t("driveRead");
      const code = Number.isInteger(check.httpStatus)
        ? t(state === "operational" && check.httpStatus === 401 ? "expectedHttp" : "statusHttpCode", { code: check.httpStatus }) : "";
      const duration = Number.isInteger(check.latencyMs) ? ms(check.latencyMs) : "";
      const time = Number.isFinite(dateMs(check.checkedAt)) && check.reason !== "not_checked" ? clockTime(check.checkedAt) : "";
      row.append(element("span", "diagnostic-reason", [copy, code, duration, time].filter(Boolean).join(" · ")));
      if (check.retryReason) row.append(element("span", "diagnostic-reason", t("firstTry", {
        reason: t("reason." + check.retryReason), duration: ms(check.firstLatencyMs),
      })));
      list.append(row);
    }
  };
  picker.addEventListener("change", draw);
  draw();
  panel.append(heading, body);
  return panel;
}

function updateCountdown(countdown, now) {
  const seconds = Math.max(0, Math.ceil((Number(countdown.dataset.reopenAt) - now) / 1000));
  const caption = countdown.querySelector(".reopening-caption");
  const value = countdown.querySelector(".reopening-value");
  caption.hidden = seconds === 0;
  if (!seconds) {
    value.textContent = t("reopenAwaitingConfirmation");
    return;
  }
  const days = Math.floor(seconds / 86400);
  const time = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
  value.textContent = days ? `${plural("dayCount", days)} ${time}` : time;
}

function reopeningCountdown(reopenAt, label = "reopenIn") {
  const countdown = element("span", "reopening-countdown");
  if (!Number.isSafeInteger(reopenAt) || reopenAt <= 0 || reopenAt > 8_640_000_000_000_000) {
    countdown.textContent = t("reopenNotAnnounced");
    return countdown;
  }
  countdown.dataset.reopenAt = String(reopenAt);
  countdown.title = formatTime(new Date(reopenAt).toISOString());
  countdown.append(element("span", "reopening-caption", t(label)), element("strong", "reopening-value"));
  updateCountdown(countdown, Date.now());
  return countdown;
}

function serviceRow(service) {
  const row = element("article", "service");
  row.id = "service-" + service.id;
  row.dataset.state = service.status;
  const selection = selections.get(service.id) || {};
  selections.set(service.id, selection);
  const headline = element("div", "service-row");
  const address = serviceAddress(service.url);
  const label = element(address ? "a" : "span", "service-label");
  if (address) {
    label.href = address.href;
    label.setAttribute("aria-label", t("openService", { name: service.name }));
  }
  const mark = element("span", "service-icon");
  mark.append(icon(service.id));
  const text = element("span", "service-copy");
  const name = element("strong", "service-name", service.name);
  if (address) name.append(icon("external"));
  text.append(name);
  if (address) text.append(element("span", "service-host", address.hostname));
  label.append(mark, text);

  const content = element("div", "service-detail");
  content.id = row.id + "-history";
  const toggle = element("button", "service-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-label", t("historyFor", { name: service.name }));
  toggle.setAttribute("aria-controls", content.id);
  toggle.title = t("viewHistory");
  toggle.append(icon("right"));
  const show = (open) => {
    selection.open = open;
    toggle.setAttribute("aria-expanded", String(open));
    content.hidden = !open;
    row.classList.toggle("history-open", open);
  };
  headline.addEventListener("click", (event) => {
    if (!event.target.closest("a, .day-button")) show(content.hidden);
  });
  show(Boolean(selection.open));
  const status = element("div", "service-status");
  status.append(pill(service.status));
  if (service.status === "maintenance") status.append(reopeningCountdown(service.reopenAt));
  const durations = service.checks.map((check) => check.latencyMs).filter(Number.isInteger);
  const latency = element("span", "response-ms", ms(Math.max(...durations)));
  if (service.checks.some((check) => check.reason === "slow_response")) {
    latency.append(element("small", "", t("slowPass")));
  }
  const percent = element("span", "uptime", Number.isFinite(service.uptime) ? percentFormat.format(service.uptime / 100) : "—");
  percent.title = t("uptime");
  const dayPanel = element("section", "daily");
  const bars = historyStrip(service, dayPanel, selection, show);
  headline.append(label, status, latency, bars, percent, toggle);
  const meta = element("div", "service-meta");
  meta.append(element("span", "", language === "en" ? service.descriptionEn : service.description));
  if (Number.isFinite(dateMs(service.checkedAt))) meta.append(element("span", "", t("lastRunTime", { time: formatTime(service.checkedAt) })));
  content.append(meta, diagnosticList(service, selection), dayPanel);
  row.append(headline, content);
  return row;
}

function renderServices(services) {
  const list = get("service-groups");
  const filters = get("service-filters");
  const focused = document.activeElement;
  const activeId = focused?.closest(".service")?.id;
  const focusClass = focused?.classList[0];
  const filterFocus = filters.contains(focused);
  const groups = ["all", ...new Set(services.map((item) => item.group))];
  if (!groups.includes(activeFilter)) activeFilter = "all";
  filters.replaceChildren(...groups.map((key) => {
    const label = key === "all" ? t("all") : knownGroups.has(key) ? t("group." + key) : t("otherServices");
    const button = element("button", "filter", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(key === activeFilter));
    button.addEventListener("click", () => {
      activeFilter = key;
      renderServices(services);
      filters.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
    });
    return button;
  }));
  const visible = services.filter((service) => activeFilter === "all" || service.group === activeFilter);
  list.replaceChildren(...(visible.length ? visible.map(serviceRow) : [empty(t("noServices"))]));
  get("history-key").replaceChildren(...Object.entries(dayKeys).map(([state, key]) => {
    const item = element("span", "", t(key));
    item.dataset.state = state;
    return item;
  }));
  if (filterFocus) filters.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  if (activeId && focusClass) {
    const selector = focusClass === "day-button" ? '.day-button[aria-pressed="true"]'
      : focusClass === "go-day" ? ".go-day:" + (focused.matches(":first-child") ? "first-child" : "last-child") : "." + CSS.escape(focusClass);
    get(activeId)?.querySelector(selector)?.focus({ preventScroll: true });
  }
}

function addAffected(body, ids, names) {
  const affected = Array.isArray(ids) ? ids.map((id) => names.get(id)).filter(Boolean) : [];
  if (affected.length) body.append(element("p", "event-services", affected.join(", ")));
}

function eventUpdates(items) {
  const updates = listed(items).sort((first, second) => dateMs(second.createdAt) - dateMs(first.createdAt));
  if (!updates.length) return;
  const list = element("ol", "event-updates");
  for (const update of updates) {
    const row = element("li");
    const state = Object.hasOwn(incidentTones, update.status) ? t(`incident.${update.status}`) : "";
    const heading = element("p", "update-heading", state ? `${state} ` : "");
    heading.append(timeNode(update.createdAt));
    row.append(heading, element("p", "detail-copy", update.body));
    list.append(row);
  }
  return list;
}

function incidentCard(incident, names) {
  const tone = Object.hasOwn(incidentTones, incident.status) ? incidentTones[incident.status] : "unknown";
  const label = tone === "unknown" ? statusLabel(tone) : t(`incident.${incident.status}`);
  const details = makeDetail("incident", incident.id, "event-card incident", incident.status !== "resolved");
  const summary = element("summary");
  const timing = element("span", "event-time", `${t(incident.status === "resolved" && incident.resolvedAt ? "resolvedAt" : "startedAt")} `);
  timing.append(timeNode(incident.resolvedAt || incident.startedAt));
  summary.append(element("span", "event-title", incident.title), pill(tone, label), timing);
  const body = element("div", "event-body");
  addAffected(body, incident.components, names);
  if (incident.body) body.append(element("p", "detail-copy", incident.body));
  const updates = eventUpdates(incident.updates);
  if (updates) body.append(updates);
  details.append(summary, body);
  return details;
}

function renderIncidents(incidents, names, current) {
  const container = get("incident-list");
  const activeId = document.activeElement?.closest("details[id]")?.id;
  if (!incidents.length) {
    container.replaceChildren(empty(t(current ? "noIncidents" : "incidentsUnavailable")));
    return;
  }

  const ordered = [...incidents].sort((first, second) =>
    Number(first.status === "resolved") - Number(second.status === "resolved") ||
    dateMs(second.updatedAt || second.startedAt) - dateMs(first.updatedAt || first.startedAt));
  const list = element("div", "incident-list");
  for (const item of ordered) {
    list.append(incidentCard(item, names));
  }
  const previous = current ? [] : [empty(t("savedIncidents"))];
  container.replaceChildren(...previous, list);
  if (activeId && container.contains(get(activeId))) get(activeId).querySelector("summary")?.focus({ preventScroll: true });
}

function plannedMaintenance(items, now) {
  return items
    .filter((item) => Number.isFinite(dateMs(item.startsAt)) && dateMs(item.endsAt) > now)
    .sort((first, second) => dateMs(first.startsAt) - dateMs(second.startsAt));
}

function renderMaintenance(windows, names, current, now) {
  const container = get("maintenance-list");
  if (!windows.length) {
    container.replaceChildren(empty(t(current ? "noMaintenance" : "maintenanceUnavailable")));
    return;
  }
  const list = element("div", "maintenance-list");
  for (const item of windows) {
    const card = element("article", "event-card");
    const heading = element("div", "maintenance-heading");
    const underway = current && dateMs(item.startsAt) <= now;
    heading.append(element("h3", "event-title", item.title), pill("maintenance", t(underway ? "maintenanceUnderway" : "scheduled")));
    const window = element("p", "event-time");
    window.append(timeNode(item.startsAt), document.createTextNode(` ${t("until")} `), timeNode(item.endsAt));
    const body = element("div", "event-body");
    addAffected(body, item.components, names);
    if (item.body) body.append(element("p", "detail-copy", item.body));
    card.append(heading, window);
    if (underway) card.append(reopeningCountdown(dateMs(item.endsAt)));
    card.append(body);
    list.append(card);
  }
  const previous = current ? [] : [empty(t("savedMaintenance"))];
  container.replaceChildren(...previous, list);
}

function fresh(value, maxAge, now) {
  const timestamp = dateMs(value);
  return timestamp <= now + 120000 && now - timestamp <= maxAge;
}

function maxAgeOf(data) {
  const minutes = Number(data?.staleAfterMinutes);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : defaultStaleMinutes) * 60000;
}

function renderGraph(services, now) {
  const runs = new Map();
  for (const service of services) {
    for (const run of listed(service.recent)) {
      if (run.source !== "worker" || !Number.isInteger(run.latencyMs) || !fresh(run.checkedAt, 32 * 60000, now)) continue;
      const slot = Math.floor(dateMs(run.checkedAt) / 300000);
      if (!runs.has(slot)) runs.set(slot, { time: run.checkedAt, samples: new Map() });
      const { samples } = runs.get(slot);
      if (!samples.has(service.id)) samples.set(service.id, run.latencyMs);
    }
  }
  const data = [...runs].sort(([a], [b]) => a - b).slice(-7).map(([slot, run]) => {
    const { time } = run;
    const samples = [...run.samples.values()];
    samples.sort((a, b) => a - b);
    const mid = samples.length / 2;
    const median = Math.round((samples[Math.floor(mid)] + samples[Math.ceil(mid) - 1]) / 2);
    return { slot, time, median, count: samples.length };
  });
  const chart = get("latency");
  chart.hidden = data.length < 2 || !fresh(data.at(-1).time, 16 * 60000, now);
  if (chart.hidden) return;
  const height = 90;
  const start = data[0].slot;
  const span = data.at(-1).slot - start;
  const max = Math.max(1, ...data.map(({ median }) => median));
  const points = data.map(({ slot, median }) => [4 + (slot - start) * 392 / span, height - median * 75 / max]);
  const plot = svg("svg", { viewBox: "0 0 400 94", preserveAspectRatio: "none", "aria-hidden": "true" });
  const gradient = svg("linearGradient", { id: "area", x2: "0", y2: "1" });
  gradient.append(svg("stop", { "stop-color": "currentColor", "stop-opacity": ".38" }),
    svg("stop", { offset: "1", "stop-color": "currentColor", "stop-opacity": ".02" }));
  plot.append(gradient);
  let curve = "M" + points[0].join(" ");
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i];
    const [lastX, lastY] = points[i - 1];
    const dx = (x - lastX) * .42;
    curve += " C" + [lastX + dx, lastY, x - dx, y, x, y].join(" ");
  }
  plot.append(svg("path", { d: curve + " L396 92H4Z", fill: "url(#area)" }),
    svg("path", { d: curve, fill: "none", stroke: "currentColor", "stroke-width": "2.5", "vector-effect": "non-scaling-stroke" }));
  const axis = get("latency-axis");
  axis.replaceChildren();
  const show = (i) => {
    get("latency-value").textContent = ms(data[i].median);
    axis.querySelectorAll("button").forEach((label, j) => label.classList.toggle("selected", i === j));
    plot.querySelectorAll("circle").forEach((dot, j) => dot.setAttribute("r", j === i ? 5 : 3));
  };
  points.forEach(([cx, cy], i) => {
    const sample = data[i];
    plot.append(svg("circle", { cx, cy, r: 3, fill: "currentColor", stroke: "#122963", "stroke-width": "1.5" }));
    const label = element("button", "", clockTime(sample.time));
    label.type = "button";
    label.setAttribute("aria-label", t("chartPoint", { time: label.textContent, count: sample.count }) + " · " + ms(sample.median));
    for (const event of ["pointerenter", "focus", "click"]) label.addEventListener(event, () => show(i));
    const previous = i > 0 ? data[i-1].slot : start - 1;
    for (let slot = previous + 1; slot < sample.slot; slot++) axis.append(element("span", "", "—"));
    axis.append(label);
  });
  get("latency-graph").replaceChildren(plot);
  chart.onpointerleave = () => show(points.length - 1);
  chart.onfocusout = () => show(points.length - 1);
  show(points.length - 1);
}

function renderBoard(services, now) {
  const counts = new Map(Object.keys(overviewMarks).map((state) => [state, 0]));
  for (const service of services) counts.set(service.status, counts.get(service.status) + 1);
  get("board-count").textContent = services.length ? t("workingCount", { count: counts.get("operational"), total: services.length }) : "";
  const legend = get("board-legend");
  const others = [...counts].filter(([state, amount]) => state !== "operational" && amount > 0);
  legend.hidden = !others.length;
  legend.replaceChildren(...others.map(([state, count]) => {
    const item = element("li", "", t("legendCount", { count, status: statusLabel(state) }));
    item.dataset.state = state;
    return item;
  }));
  renderGraph(services, now);
}

function renderOverview(services, state, previous, fromMirror, now) {
  const title = t(`overview.${state}.title`);
  get("overview").dataset.state = state;
  get("overall-mark").replaceChildren(icon(overviewMarks[state]));
  get("overall-title").textContent = title;
  let detail = t(`overview.${state}.detail`);
  if (previous) detail = t(previous);
  else if (state === "unknown" && services.some((service) => service.status === "operational")) detail = t("partialUnknown");
  else if (state === "operational" && fromMirror) detail = t("overallOperationalMirror");
  get("overall-message").textContent = detail;
  const maintained = services.filter(({ status }) => status === "maintenance");
  const reopening = get("overview-reopening");
  reopening.hidden = !maintained.length;
  const deadlines = maintained.map(({ reopenAt }) => reopenAt).filter(Number.isSafeInteger);
  const upcoming = deadlines.filter((deadline) => deadline > now);
  const next = upcoming.length ? Math.min(...upcoming) : deadlines.length ? Math.max(...deadlines) : null;
  reopening.replaceChildren(...(maintained.length ? [reopeningCountdown(next, "nextReopenIn")] : []));

  const lastChecked = get("last-checked");
  const timestamps = services.map((service) => service.checkedAt).filter((value) => Number.isFinite(dateMs(value)));
  const latest = timestamps.sort((first, second) => dateMs(second) - dateMs(first))[0];
  lastChecked.replaceChildren(document.createTextNode(latest ? `${t("lastChecked")} ` : t("noCheckTime")));
  if (latest) lastChecked.append(timeNode(latest));
  const known = services.filter((service) => service.status !== "unknown").length;
  const count = known < services.length ? t("confirmedCount", { known, total: services.length }) : "";
  get("overview-count").textContent = [count, fromMirror ? t("mirrorData") : ""].filter(Boolean).join(" · ");
  renderBoard(services, now);

  const announcement = `${title} ${detail}`;
  if (announcement !== lastAnnouncement) get("announcement").textContent = announcement;
  lastAnnouncement = announcement;
}

function render(snapshot, previous = "") {
  const data = snapshot?.data;
  const now = Date.now();
  if (data && !previous && !currentSnapshot(snapshot, now)) previous = "stale";
  lastRender = [snapshot, previous];
  const current = Boolean(data && !previous);
  const maxAge = maxAgeOf(data);
  const incidents = listed(data?.incidents);
  const maintenance = plannedMaintenance(listed(data?.maintenance), now);
  const activeWindows = maintenance.filter((item) => dateMs(item.startsAt) <= now);
  const currentlyAffected = new Set(incidents
    .filter((item) => ["investigating", "identified", "monitoring"].includes(item.status))
    .flatMap((item) => Array.isArray(item.components) ? item.components : []));
  const services = listed(data?.components)
    .filter(({ id, name }) => typeof id === "string" && typeof name === "string")
    .map((item) => {
      let status = "unknown";
      const active = activeWindows.filter((window) => Array.isArray(window.components) && window.components.includes(item.id));
      if (current && active.length) status = "maintenance";
      else if (current && fresh(item.checkedAt, maxAge, now)) status = rowStatus(item.status);
      if (current && currentlyAffected.has(item.id) && (status === "operational" || status === "unknown")) status = "degraded";
      const checks = listed(item.checks).map((check) => {
        if (current && fresh(check.checkedAt, maxAge, now)) return check;
        return { ...check, status: "unknown", reason: check.reason === "not_configured" ? check.reason : "not_checked", httpStatus: undefined, latencyMs: undefined, retryReason: undefined };
      });
      const reopenAt = item.status === "maintenance" ? item.reopenAt
        : active.length ? Math.max(...active.map((window) => dateMs(window.endsAt))) : null;
      return { ...item, status, checks, reopenAt, affected: currentlyAffected.has(item.id),
        incidents: incidents.filter((incident) => Array.isArray(incident.components) && incident.components.includes(item.id)) };
    });
  const timestamps = current
    ? [data.generatedAt, ...services.flatMap((service) => [service.checkedAt, ...service.checks.map((check) => check.checkedAt)])]
    : [];
  nextStatusExpiry = timestamps.reduce((earliest, value) => fresh(value, maxAge, now)
    ? Math.min(earliest, dateMs(value) + maxAge + 1) : earliest, Infinity);
  const states = new Set(services.map(({ status }) => status));
  const overall = ["outage", "degraded", "maintenance", "unknown", "operational"]
    .find((state) => states.has(state)) || "unknown";
  const names = new Map(services.map((service) => [service.id, service.name]));
  renderOverview(services, overall, previous, snapshot?.source === "mirror", now);
  renderServices(services);
  renderIncidents(incidents, names, current);
  renderMaintenance(maintenance, names, current, now);
}

async function fetchSnapshot(path, source) {
  try {
    const response = await fetch(path, {
      cache: "no-store", credentials: "omit", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(7000),
    });
    if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) return;
    const data = await response.json();
    if (!Array.isArray(data.components)) return;
    if (source === "mirror" && data.source === "catalog") return { data, source: "catalog" };
    if (typeof data.generatedAt !== "string") return;
    return { data, source };
  } catch {
    return undefined;
  }
}

function currentSnapshot(snapshot, now = Date.now()) {
  return Boolean(snapshot && fresh(snapshot.data.generatedAt, maxAgeOf(snapshot.data), now));
}

function recentObservations(snapshot) {
  const now = Date.now();
  if (!currentSnapshot(snapshot, now)) return false;
  const maxAge = maxAgeOf(snapshot.data);
  return listed(snapshot.data.components).some(({ checkedAt }) => fresh(checkedAt, maxAge, now));
}

function updateExpiredStatus(now = Date.now()) {
  if (now >= nextStatusExpiry) render(...lastRender);
}

async function refreshStatus() {
  if (loading) return;
  loading = true;
  refresh.setAttribute("aria-busy", "true");
  refresh.setAttribute("aria-disabled", "true");
  try {
    const primary = await fetchSnapshot(mirrorPage ? workerStatusEndpoint : "./api/status", "live");
    if (recentObservations(primary)) {
      lastSnapshot = primary;
      render(primary);
      return;
    }

    const fallback = await fetchSnapshot(mirrorPage ? "./status-data.json" : mirrorStatusEndpoint, "mirror");
    const current = recentObservations(fallback) ? fallback : [primary, fallback].find((snapshot) => currentSnapshot(snapshot));
    if (current) {
      lastSnapshot = current;
      render(current);
      return;
    }

    const previous = [primary, fallback, lastSnapshot].filter(Boolean)
      .sort((first, second) => (dateMs(second.data.generatedAt) || 0) - (dateMs(first.data.generatedAt) || 0))[0];
    const snapshot = previous ?? (mirrorPage ? undefined : await fetchSnapshot("./status-data.json", "mirror"));
    lastSnapshot = snapshot;
    const stale = snapshot && snapshot.source !== "catalog" && !currentSnapshot(snapshot);
    render(snapshot, stale ? "stale" : "offline");
  } finally {
    loading = false;
    refresh.removeAttribute("aria-busy");
    refresh.removeAttribute("aria-disabled");
  }
}

applyLanguage();
setupPreferences();
liveVisitors.hidden = false;
refresh.addEventListener("click", refreshStatus);
refresh.addEventListener("click", refreshPresence);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    updateExpiredStatus();
    refreshStatus();
    refreshPresence();
  }
});
window.setInterval(refreshPresence, presencePollMs);
window.setInterval(() => {
  if (!document.hidden) refreshStatus();
}, 60000);
window.setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  updateExpiredStatus(now);
  for (const countdown of document.querySelectorAll("[data-reopen-at]")) updateCountdown(countdown, now);
}, 1000);
refreshStatus();
refreshPresence();
