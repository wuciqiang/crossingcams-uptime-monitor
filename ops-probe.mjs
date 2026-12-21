#!/usr/bin/env node
/**
 * Independent external L1 probe for CrossingCams (zero dependencies, ESM).
 *
 * Replaces manual daily green-check busywork:
 * - Probes `/healthz` plus critical HTML entry routes with an explicit bot UA
 *   (`CrossingCams-OpsProbe/1.0`) so analytics can exclude monitoring noise.
 * - Persists cross-run state in `--state-file` to enforce consecutive-failure
 *   thresholds (default 2), alert deduplication, 6h reminders, and recovery notices.
 * - Wraps full response body reads and webhook POSTs inside AbortController timeouts.
 *
 * Usage:
 *   node scripts/ops-probe.mjs
 *   node scripts/ops-probe.mjs --origin https://crossingcams.com --state-file .tmp/ops-probe-state.json
 *   node scripts/ops-probe.mjs --fail-threshold 2 --reminder-hours 6
 *   node scripts/ops-probe.mjs --simulate-failure [--webhook https://...]
 *   node scripts/ops-probe.mjs --simulate-recovery [--webhook https://...]
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const origin = getArg('--origin', process.env.SITE_ORIGIN || 'https://crossingcams.com').replace(/\/+$/, '');
const webhookUrl = getArg('--webhook', process.env.ALERT_WEBHOOK_URL || '').trim();
const stateFile = getArg('--state-file', process.env.OPS_PROBE_STATE_FILE || '.tmp/ops-probe-state.json');
const failThreshold = Math.max(1, Number(getArg('--fail-threshold', process.env.OPS_PROBE_FAIL_THRESHOLD || '2')) || 2);
const recoverThreshold = Math.max(1, Number(getArg('--recover-threshold', process.env.OPS_PROBE_RECOVER_THRESHOLD || '2')) || 2);
const reminderHours = Math.max(1, Number(getArg('--reminder-hours', process.env.OPS_PROBE_REMINDER_HOURS || '6')) || 6);
const reminderMs = reminderHours * 3_600_000;
const healthzToken = process.env.HEALTHZ_TOKEN?.trim() || '';
const simulateFailure = args.includes('--simulate-failure');
const simulateRecovery = args.includes('--simulate-recovery');
const jsonOut = args.includes('--json');
const fullRoutes = args.includes('--full');
const routesArg = getArg('--routes', '');

const PROBE_UA = 'CrossingCams-OpsProbe/1.0 (+https://crossingcams.com/methodology/)';
const DEFAULT_ROUTES = ['/'];
const FULL_KEY_ROUTES = [
  '/',
  '/passes/donner-pass/',
  '/border-crossings/peace-arch/',
  '/border-crossings/blue-water-bridge/',
  '/border-crossings/san-ysidro/',
];
const KEY_ROUTES = routesArg
  ? routesArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : fullRoutes
    ? FULL_KEY_ROUTES
    : DEFAULT_ROUTES;

async function fetchTextWithTimeout(url, headers = {}, timeoutMs = 12_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': PROBE_UA, 'Cache-Control': 'no-cache', ...headers },
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } finally {
    clearTimeout(timer);
  }
}

function formatWebhookForProvider(rawUrl, payload) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const baseText =
    typeof payload.text === 'string' && payload.text.trim()
      ? payload.text.trim()
      : typeof payload.content === 'string' && payload.content.trim()
        ? payload.content.trim()
        : JSON.stringify(payload);

  if (host === 'open.feishu.cn' || host === 'open.larksuite.com') {
    const esc = (v) => String(v).replace(/[\\*_~`<>[\]]/g, (ch) => `\\${ch}`);
    const isRecovered = payload.event === 'alert_recovered';
    const isReminder = payload.event === 'alert_reminder';
    const isDrill = payload.scope === 'ops-probe-drill';
    const severity = typeof payload.severity === 'string' ? payload.severity.toLowerCase() : isRecovered ? 'info' : 'critical';
    const template = isRecovered ? 'green' : severity === 'warning' ? 'orange' : 'red';
    const scope = typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim() : 'ops-probe';
    const ts = typeof payload.timestamp === 'string' ? payload.timestamp.replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : new Date().toISOString();
    const failures = Array.isArray(payload.failures) ? payload.failures : [];
    const consecutive = typeof payload.consecutiveFailures === 'number' ? `${payload.consecutiveFailures} 次` : '-';
    const title = isRecovered
      ? `[CrossingCams] 告警恢复 · ${isDrill ? '演练' : scope}`
      : isReminder
        ? `[CrossingCams] 告警提醒 · ${scope}`
        : `[CrossingCams] 告警 · ${isDrill ? '演练' : scope}`;
    const fields = [
      { label: '探测范围', value: esc(scope) },
      { label: '状态 / 级别', value: esc(isRecovered ? '已恢复' : severity.toUpperCase()) },
      { label: isRecovered ? '演练/恢复' : '连续失败', value: esc(isRecovered ? '全部通过' : consecutive) },
      { label: '探测时间', value: esc(ts) },
    ];
    const detail = failures.length > 0
      ? failures.map((f) => `• ${esc(f)}`).join('\n')
      : esc(baseText);
    const elements = [
      {
        tag: 'div',
        fields: fields.map((f) => ({
          is_short: true,
          text: { tag: 'lark_md', content: `**${esc(f.label)}**\n${f.value}` },
        })),
      },
      { tag: 'hr' },
      { tag: 'div', text: { tag: 'lark_md', content: detail } },
    ];
    let healthUrl = null;
    try {
      if (typeof payload.healthzUrl === 'string') {
        const u = new URL(payload.healthzUrl);
        if (u.protocol === 'https:') healthUrl = u.toString();
      }
    } catch { /* ignore invalid url */ }
    if (healthUrl) {
      elements.push({
        tag: 'action',
        actions: [{ tag: 'button', text: { tag: 'plain_text', content: '查看 /healthz' }, url: healthUrl, type: isRecovered ? 'default' : 'danger' }],
      });
    }
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: 'CrossingCams 外部 L1 探针' }] });
    return {
      kind: 'feishu',
      url: parsed.toString(),
      body: {
        msg_type: 'interactive',
        card: {
          config: { wide_screen_mode: true },
          header: { template, title: { tag: 'plain_text', content: title } },
          elements,
        },
      },
    };
  }
  if ((host === 'discord.com' || host === 'discordapp.com') && parsed.pathname.startsWith('/api/webhooks/')) {
    return {
      kind: 'discord',
      url: parsed.toString(),
      body: { content: baseText, allowed_mentions: { parse: [] } },
    };
  }
  if (host === 'api.telegram.org') {
    const chatId = parsed.searchParams.get('chat_id');
    if (!chatId) return null;
    parsed.searchParams.delete('chat_id');
    return {
      kind: 'telegram',
      url: parsed.toString(),
      body: { chat_id: chatId, text: baseText, link_preview_options: { is_disabled: true } },
    };
  }
  return { kind: 'generic', url: parsed.toString(), body: payload };
}

async function sendWebhook(payload, timeoutMs = 10_000) {
  if (!webhookUrl) return { attempted: false, delivered: false, reason: 'no_webhook_configured' };
  const formatted = formatWebhookForProvider(webhookUrl, payload);
  if (!formatted) return { attempted: true, delivered: false, error: 'invalid_webhook_url' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(formatted.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': PROBE_UA },
      body: JSON.stringify(formatted.body),
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { attempted: true, delivered: false, kind: formatted.kind, status: res.status };
    }
    if (formatted.kind === 'feishu') {
      const bodyText = await res.text().catch(() => '');
      try {
        const data = bodyText.trim() ? JSON.parse(bodyText) : {};
        const code = typeof data.code === 'number' ? data.code : data.StatusCode;
        if (typeof code === 'number' && code !== 0) {
          return {
            attempted: true,
            delivered: false,
            kind: 'feishu',
            status: res.status,
            feishuCode: code,
            feishuMsg: typeof data.msg === 'string' ? data.msg : undefined,
          };
        }
      } catch {
        return { attempted: true, delivered: false, kind: 'feishu', status: res.status, error: 'invalid_json' };
      }
      return { attempted: true, delivered: true, kind: 'feishu', status: res.status };
    }
    await res.body?.cancel().catch(() => {});
    return { attempted: true, delivered: true, kind: formatted.kind, status: res.status };
  } catch (err) {
    return {
      attempted: true,
      delivered: false,
      kind: formatted.kind,
      error: err instanceof Error ? err.name : 'request_failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readProbeState(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const consecutiveFailures = Number(parsed.consecutiveFailures) || 0;
      const alertActive = Boolean(parsed.alertActive);
      const hasFailedRoutes = Array.isArray(parsed.failedRoutes);
      const parsedFailedRoutes = hasFailedRoutes
        ? parsed.failedRoutes.filter((r) => typeof r === 'string' && r.startsWith('/'))
        : alertActive || consecutiveFailures > 0
          ? [...FULL_KEY_ROUTES]
          : [];
      return {
        consecutiveFailures,
        consecutiveSuccesses: Number(parsed.consecutiveSuccesses) || 0,
        alertActive,
        fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : '',
        lastNotifiedAtUtc: typeof parsed.lastNotifiedAtUtc === 'string' ? parsed.lastNotifiedAtUtc : null,
        lastFailures: Array.isArray(parsed.lastFailures) ? parsed.lastFailures : [],
        failedRoutes: parsedFailedRoutes,
      };
    }
  } catch {
    // Missing or unreadable state starts clean
  }
  return {
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    alertActive: false,
    fingerprint: '',
    lastNotifiedAtUtc: null,
    lastFailures: [],
    failedRoutes: [],
  };
}

async function writeProbeState(filePath, state) {
  const abs = path.resolve(filePath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

async function run() {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (simulateFailure || simulateRecovery) {
    const isRecover = simulateRecovery && !simulateFailure;
    const msg = isRecover
      ? `[CrossingCams][RECOVERED][ops-probe-drill] Simulated recovery verified at ${nowIso}`
      : `[CrossingCams][CRITICAL][ops-probe-drill] Simulated outage drill at ${nowIso} — verify webhook delivery`;
    const payload = {
      service: 'crossingcams',
      scope: 'ops-probe-drill',
      event: isRecover ? 'alert_recovered' : 'probe_failed',
      severity: isRecover ? 'info' : 'critical',
      timestamp: nowIso,
      healthzUrl: `${origin}/healthz`,
      content: msg,
      text: msg,
    };
    const delivery = await sendWebhook(payload);
    const drillOk = !delivery.attempted || delivery.delivered;
    console.log(JSON.stringify({ ok: drillOk, drill: true, payload, delivery }, null, 2));
    process.exit(drillOk ? 0 : 1);
  }

  const failureItems = [];
  const addFailure = (key, detail) => {
    failureItems.push({ key, detail });
  };
  let healthBody = null;

  try {
    const headers = healthzToken ? { 'X-Healthz-Token': healthzToken } : {};
    const hRes = await fetchTextWithTimeout(`${origin}/healthz`, headers);
    try {
      healthBody = JSON.parse(hRes.text);
    } catch {
      healthBody = null;
    }
    if (hRes.status !== 200 || !healthBody || healthBody.ok !== true) {
      const reasons = Array.isArray(healthBody?.reasons)
        ? [...healthBody.reasons].map(String).sort()
        : ['invalid_json'];
      addFailure(
        `healthz:http_${hRes.status}:${reasons.join(',')}`,
        `healthz HTTP ${hRes.status}: reasons=${JSON.stringify(reasons)}`,
      );
    } else {
      if ((healthBody.parseAnomalyCount ?? 0) > 0) {
        addFailure(
          'healthz:parse_anomalies',
          `healthz parseAnomalyCount=${healthBody.parseAnomalyCount}`,
        );
      }
      if ((healthBody.activeAlertCount ?? 0) > 0) {
        const keys = Array.isArray(healthBody.alertKeys)
          ? [...healthBody.alertKeys].map(String).sort()
          : ['unknown_alert'];
        addFailure(
          `healthz:alerts:${keys.join(',')}`,
          `healthz activeAlerts=${JSON.stringify(keys)}`,
        );
      }
      if ((healthBody.cameras?.total ?? 0) > 0 && (healthBody.cameras?.available ?? 0) === 0) {
        addFailure('healthz:all_cameras_unavailable', 'all official snapshot cameras unavailable');
      }
      if (healthBody.passesD3?.loaded && (healthBody.passesD3?.consecutiveFailures ?? 0) >= 3) {
        addFailure(
          'healthz:passes_d3_consecutive_failures',
          `passesD3 consecutiveFailures=${healthBody.passesD3.consecutiveFailures}`,
        );
      }
    }
  } catch (err) {
    addFailure(
      'healthz:fetch_error',
      `healthz fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Read persisted state BEFORE probing so any deep routes currently in an active outage
  // (e.g. discovered by a `--full` run) are automatically re-verified even if a narrower
  // default probe runs next — preventing false `alert_recovered` notices.
  const prev = await readProbeState(stateFile);
  const routesToProbe = Array.from(
    new Set([
      ...KEY_ROUTES,
      ...(prev.alertActive || prev.consecutiveFailures > 0 ? prev.failedRoutes : []),
    ]),
  );

  const failedRoutesThisRun = [];
  const routeResults = await Promise.all(
    routesToProbe.map(async (route) => {
      try {
        const res = await fetchTextWithTimeout(`${origin}${route}`);
        if (res.status !== 200) {
          return {
            route,
            key: `route:${route}:http_${res.status}`,
            detail: `${route} HTTP ${res.status}`,
          };
        }
        if (!res.text.includes('CrossingCams') || !res.text.includes('<h1')) {
          return {
            route,
            key: `route:${route}:missing_shell`,
            detail: `${route} missing expected SSR HTML shell`,
          };
        }
        return null;
      } catch (err) {
        return {
          route,
          key: `route:${route}:fetch_error`,
          detail: `${route} fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }),
  );
  for (const item of routeResults) {
    if (item) {
      addFailure(item.key, item.detail);
      failedRoutesThisRun.push(item.route);
    }
  }

  const failures = failureItems.map((item) => item.detail);
  const stableKeys = Array.from(new Set(failureItems.map((item) => item.key))).sort();
  const nextFailedRoutes = Array.from(new Set(failedRoutesThisRun)).sort();

  const ok = failureItems.length === 0;
  let webhook = null;
  let transition = 'none';
  let nextState = { ...prev };

  if (ok) {
    const nextSuccesses = prev.consecutiveSuccesses + 1;
    if (prev.alertActive) {
      if (nextSuccesses >= recoverThreshold) {
        transition = 'recover';
        const headline = `[CrossingCams][RECOVERED][ops-probe] All health checks passed (${nextSuccesses} consecutive) at ${nowIso} (cleared: ${prev.lastFailures.join('; ') || 'outage'})`;
        webhook = await sendWebhook({
          service: 'crossingcams',
          scope: 'ops-probe',
          event: 'alert_recovered',
          severity: 'info',
          timestamp: nowIso,
          consecutiveSuccesses: nextSuccesses,
          resolvedFailures: prev.lastFailures,
          healthzUrl: `${origin}/healthz`,
          content: headline,
          text: headline,
        });
        if (!webhook.attempted || webhook.delivered) {
          nextState = {
            consecutiveFailures: 0,
            consecutiveSuccesses: 0,
            alertActive: false,
            fingerprint: '',
            lastNotifiedAtUtc: null,
            lastFailures: [],
            failedRoutes: [],
          };
        } else {
          nextState = {
            ...prev,
            consecutiveFailures: 0,
            consecutiveSuccesses: nextSuccesses,
          };
        }
      } else {
        // Hold alertActive until consecutive healthy checks reach recoverThreshold
        nextState = {
          ...prev,
          consecutiveFailures: 0,
          consecutiveSuccesses: nextSuccesses,
        };
      }
    } else {
      nextState = {
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        alertActive: false,
        fingerprint: '',
        lastNotifiedAtUtc: null,
        lastFailures: [],
        failedRoutes: [],
      };
    }
  } else {
    const nextConsecutive = prev.consecutiveFailures + 1;
    const fingerprint = stableKeys.join('|');
    const lastNotifiedMs = prev.lastNotifiedAtUtc ? Date.parse(prev.lastNotifiedAtUtc) : Number.NaN;
    const shouldTrigger = !prev.alertActive && nextConsecutive >= failThreshold;
    const shouldUpdate = prev.alertActive && prev.fingerprint !== fingerprint;
    const shouldRemind =
      prev.alertActive &&
      prev.fingerprint === fingerprint &&
      (!Number.isFinite(lastNotifiedMs) || nowMs - lastNotifiedMs >= reminderMs);

    const unionFailedRoutes = Array.from(
      new Set([
        ...(prev.alertActive || prev.consecutiveFailures > 0 ? prev.failedRoutes : []),
        ...nextFailedRoutes,
      ]),
    ).sort();

    nextState = {
      consecutiveFailures: nextConsecutive,
      consecutiveSuccesses: 0,
      alertActive: prev.alertActive,
      fingerprint: prev.alertActive ? prev.fingerprint : '',
      lastNotifiedAtUtc: prev.lastNotifiedAtUtc,
      lastFailures: prev.alertActive ? prev.lastFailures : failures,
      failedRoutes: unionFailedRoutes,
    };

    if (shouldTrigger || shouldUpdate || shouldRemind) {
      transition = shouldRemind ? 'reminder' : 'trigger';
      const tag = shouldRemind ? 'REMINDER' : 'CRITICAL';
      const headline = `[CrossingCams][${tag}][ops-probe] ${failures.length} check(s) failed (${nextConsecutive} consecutive) at ${nowIso}\n- ${failures.join('\n- ')}\nCheck: ${origin}/healthz`;
      webhook = await sendWebhook({
        service: 'crossingcams',
        scope: 'ops-probe',
        event: shouldRemind ? 'alert_reminder' : 'probe_failed',
        severity: 'critical',
        timestamp: nowIso,
        consecutiveFailures: nextConsecutive,
        failures,
        healthzUrl: `${origin}/healthz`,
        content: headline,
        text: headline,
      });
      if (!webhook.attempted || webhook.delivered) {
        nextState = {
          consecutiveFailures: nextConsecutive,
          consecutiveSuccesses: 0,
          alertActive: true,
          fingerprint,
          lastNotifiedAtUtc: nowIso,
          lastFailures: failures,
          failedRoutes: unionFailedRoutes,
        };
      }
    }
  }

  await writeProbeState(stateFile, nextState);

  const summary = {
    ok,
    transition,
    checkedAtUtc: nowIso,
    origin,
    consecutiveFailures: nextState.consecutiveFailures,
    alertActive: nextState.alertActive,
    ageSeconds: healthBody?.ageSeconds ?? null,
    parseAnomalyCount: healthBody?.parseAnomalyCount ?? null,
    activeAlertCount: healthBody?.activeAlertCount ?? null,
    camerasAvailable: healthBody?.cameras
      ? `${healthBody.cameras.available}/${healthBody.cameras.total}`
      : null,
    caltransHls: healthBody?.caltransMedia
      ? `${healthBody.caltransMedia.hlsAvailable}/${healthBody.caltransMedia.totalProbed}`
      : null,
    failures,
    webhook,
  };

  if (jsonOut || !ok || transition !== 'none') {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `[ops-probe] OK age=${summary.ageSeconds}s cams=${summary.camerasAvailable} hls=${summary.caltransHls}`,
    );
  }
  process.exit(ok ? 0 : 1);
}

run().catch((err) => {
  console.error('[ops-probe] fatal:', err);
  process.exit(1);
});
