import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

// ---------------- State ----------------
const state = {
  dashboard: null,
  basis: 'weeklyPct',      // 'weeklyPct' | 'fiveHourPct'
  hmMetric: 'weeklyPct',   // 'weeklyPct' | 'fiveHourPct' | 'qu' | 'tokens' | 'steps'
  prevQuotaHmMetric: null, // saved quota metric while viewing BYOK pool
  hmRange: 365,            // 365 | 90
  hmPalette: 'green',      // 'green' | 'heat'
  convoRange: 'last7d',    // 'last7d' | 'allTime'
  selectedDate: null,
  selectedPool: 'all',     // 'all' | 'gemini' | 'other' | 'byok'
  selectedModel: 'all',
  dayDetail: null,
  dayDetailLoading: false,
  modalTab: 'quota',       // 'quota' | 'routing'
  pendingRoutingPreset: null,
  popoverModelId: null,
  busy: false,
  connected: false,
  previewMode: false,
  theme: 'dark',
};

const POOL_LABELS = {
  gemini: 'Gemini 订阅池',
  other: '官方第三方池',
  byok: '自接 API / BYOK',
  ignored: '已忽略',
};

const POOL_SHORT_LABELS = {
  gemini: 'Gemini',
  other: '官方第三方',
  byok: '自接 API',
  ignored: '已忽略',
};

const ROUTING_PRESET_LABELS = {
  consumer: '标准订阅',
  team_enterprise: 'Team / Enterprise',
  all_byok: '纯 BYOK / PAYG',
};

const PRESET_LABELS = {
  free: 'Free / Plus',
  pro: 'Pro (1x) 预设',
  ultra: 'Ultra 5x 预设',
  ultra5x: 'Ultra 5x 预设',
  ultra20x: 'Ultra 20x 预设',
  auto: '历史峰值自适应',
  custom: '自定义上限',
};

const PRESET_LIMITS = {
  free: { fiveHourLimitQu: 5, weeklyLimitQu: 20 },
  pro: { fiveHourLimitQu: 25, weeklyLimitQu: 100 },
  ultra: { fiveHourLimitQu: 125, weeklyLimitQu: 500 },
  ultra5x: { fiveHourLimitQu: 125, weeklyLimitQu: 500 },
  ultra20x: { fiveHourLimitQu: 500, weeklyLimitQu: 2000 },
};

const OTHER_PRESET_LIMITS = {
  free: { fiveHourLimitQu: 2, weeklyLimitQu: 8 },
  pro: { fiveHourLimitQu: 10, weeklyLimitQu: 40 },
  ultra: { fiveHourLimitQu: 50, weeklyLimitQu: 200 },
  ultra5x: { fiveHourLimitQu: 50, weeklyLimitQu: 200 },
  ultra20x: { fiveHourLimitQu: 200, weeklyLimitQu: 800 },
};

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const MONTH_ZH = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

const METRIC_LABELS = {
  weeklyPct: '周额度 %',
  fiveHourPct: '5h 额度 %',
  qu: '加权 QU',
  tokens: '总 Tokens',
  steps: '调用步数',
};

// ---------------- DOM Helpers ----------------
const $ = (id) => document.getElementById(id);

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function fmtQu(num) {
  const n = safeNum(num, 0);
  if (n === 0) return '0';
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(1)}K`;
  if (Math.abs(n) >= 100) return n.toFixed(1).replace(/\.0$/, '');
  if (Math.abs(n) >= 10) return n.toFixed(1).replace(/\.0$/, '');
  return n.toFixed(2).replace(/\.?0+$/, '');
}

function fmtCompact(num) {
  const n = safeNum(num, 0);
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(abs >= 1e7 ? 1 : 2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}

function fmtInt(num) {
  return Math.round(safeNum(num, 0)).toLocaleString('en-US');
}

function fmtPct(num, digits = 1) {
  const n = safeNum(num, 0);
  if (n > 0 && n < 0.1) return '<0.1%';
  const fixed = n >= 100 ? n.toFixed(0) : n.toFixed(digits);
  return `${fixed.replace(/\.0$/, '')}%`;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(safeNum(seconds, 0)));
  if (s <= 0) return '已满额 / 无待恢复';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}小时${m > 0 ? ` ${m}分钟` : ''}`;
  if (m > 0) return `${m} 分钟`;
  return `${s} 秒`;
}

function fmtResetTime(iso, tz) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz || undefined,
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}

function fmtThresholdValue(metric, val) {
  const n = safeNum(val, 0);
  if (metric === 'weeklyPct' || metric === 'fiveHourPct') {
    return n >= 10 ? `${Math.round(n)}%` : `${n.toFixed(1).replace(/\.0$/, '')}%`;
  }
  if (metric === 'qu') return fmtQu(n);
  if (metric === 'steps') return String(Math.round(n));
  return fmtCompact(n);
}

function statusLevelClass(usedPct) {
  const p = safeNum(usedPct, 0);
  if (p > 85) return 'level-danger';
  if (p >= 60) return 'level-warn';
  return 'level-ok';
}

function parseLocalDate(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
}

function shiftDateStr(dateStr, deltaDays) {
  const dt = parseLocalDate(dateStr);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatTodayLocalFallback() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

let modalInitial = null;
let manualLimitDirtyFh = false;
let manualLimitDirtyWk = false;
let unknownDefaultDirty = false;
function getWeekdayFromDate(dateStr) {
  const dt = parseLocalDate(dateStr);
  return WEEKDAY_ZH[dt.getUTCDay()] || '';
}

function getPoolShortLabel(pool) {
  return POOL_SHORT_LABELS[pool] || '官方第三方';
}

function getPoolFullLabel(pool) {
  return POOL_LABELS[pool] || '官方第三方池';
}

function formatMatchSource(src) {
  const s = String(src || '').toLowerCase();
  if (!s) return '自动识别';
  if (s.includes('rule')) return '路由规则';
  if (s.includes('override')) return '手动指定';
  if (s.includes('dir')) return '目录默认';
  if (s.includes('meta')) return '日志元数据';
  if (s.includes('syntax') || s.includes('uri') || s.includes('gateway')) return '自接语法';
  if (s.includes('family') || s.includes('external') || s.includes('non_official')) return '非官方模型';
  if (s.includes('placeholder')) return '占位符编号';
  if (s.includes('gemini') || s.includes('official_gemini')) return '官方 Gemini';
  if (s.includes('other') || s.includes('official_other')) return '官方第三方';
  if (s.includes('fallback') || s.includes('unknown')) return '未知默认';
  return src;
}

function getActivePoolContext(data) {
  const poolFilter = data?.filter?.pool || state.selectedPool || 'all';
  const modelFilter = data?.filter?.model || state.selectedModel || 'all';
  const isSplit = poolFilter === 'all' && modelFilter === 'all' && Boolean(data?.pools?.gemini && data?.pools?.other);
  let activePool = 'gemini';
  if (poolFilter === 'byok') activePool = 'byok';
  else if (poolFilter === 'other') activePool = 'other';
  else if (modelFilter !== 'all') {
    const mInfo = (data?.availableModels || []).find((m) => m && m.id === modelFilter)
      || (data?.models || []).find((m) => m && m.id === modelFilter)
      || (data?.routingMeta?.allModels || []).find((m) => m && m.id === modelFilter);
    if (mInfo?.pool === 'byok') activePool = 'byok';
    else if (mInfo?.pool === 'other') activePool = 'other';
  }
  const isByokMode = activePool === 'byok';
  return { poolFilter, modelFilter, activePool, isSplit, isByokMode };
}

function getExistingModelOverride(modelId) {
  const overrides = state.dashboard?.settings?.poolRouting?.modelOverrides;
  if (!overrides || typeof overrides !== 'object' || !modelId) return null;
  if (Object.prototype.hasOwnProperty.call(overrides, modelId)) {
    return overrides[modelId];
  }
  const lower = String(modelId).toLowerCase();
  for (const [k, v] of Object.entries(overrides)) {
    if (String(k).toLowerCase() === lower) return v;
  }
  return null;
}

function findModelMeta(modelId) {
  if (!modelId) return null;
  const all = state.dashboard?.routingMeta?.allModels;
  if (Array.isArray(all)) {
    const found = all.find((m) => m && m.id === modelId);
    if (found) return found;
  }
  const lists = [state.dashboard?.models, state.dayDetail?.models, state.dashboard?.availableModels];
  for (const list of lists) {
    if (Array.isArray(list)) {
      const found = list.find((m) => m && m.id === modelId);
      if (found) return found;
    }
  }
  return null;
}

function renderPoolPillButton(m) {
  const pool = m?.pool || 'gemini';
  const clsPool = pool === 'byok' ? 'is-byok' : pool === 'other' ? 'is-other' : pool === 'ignored' ? 'is-ignored' : 'is-gemini';
  const overridden = Boolean(m?.overridden);
  const needsReview = Boolean(m?.needsReview && !overridden);
  const prefix = overridden ? '✎ ' : needsReview ? '⚠ ' : '';
  const extraCls = `${overridden ? ' is-overridden' : ''}${needsReview ? ' is-review' : ''}`;
  const label = m?.label || m?.id || '';
  return `<button type="button" class="model-pool-tag ${clsPool} is-interactive${extraCls}" data-reclassify-model="${escapeHtml(m?.id || '')}" title="点击修改「${escapeHtml(label)}」的额度池归属">${prefix}${escapeHtml(getPoolShortLabel(pool))} ▾</button>`;
}

function setBanner(text, kind = 'info', action = null) {
  const el = $('status-banner');
  if (!text) {
    el.className = 'status-banner hidden';
    el.innerHTML = '';
    return;
  }
  el.className = `status-banner is-${kind}`;
  el.innerHTML = '';
  const span = document.createElement('span');
  span.className = 'status-banner-text';
  span.textContent = text;
  el.appendChild(span);
  if (action && action.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'banner-action-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', () => action.onClick());
    el.appendChild(btn);
  }
}

function setLoading(show, text = '正在扫描本地 Antigravity 日志...') {
  const overlay = $('loading-overlay');
  if (show) {
    $('loading-text').textContent = text;
    overlay.classList.remove('hidden');
  } else {
    overlay.classList.add('hidden');
  }
}

function setBusy(busy) {
  state.busy = busy;
  const ids = [
    'btn-refresh',
    'btn-calibrate',
    'btn-save-settings',
    'btn-force-rescan',
    'model-filter',
    'btn-notice-configure',
    'btn-notice-dismiss',
  ];
  for (const id of ids) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
  document.querySelectorAll('.pool-tab').forEach((el) => {
    el.disabled = busy;
  });
}

// ---------------- Theme Sync ----------------
function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    state.theme = ctx.theme;
    document.documentElement.setAttribute('data-theme', ctx.theme);
    try {
      applyDocumentTheme(ctx.theme);
    } catch {
      // Ignore if running outside host
    }
  }
  if (ctx.styles?.variables && typeof ctx.styles.variables === 'object') {
    try {
      applyHostStyleVariables(ctx.styles.variables);
    } catch {
      // Fallback inline CSS variable set
      const root = document.documentElement.style;
      for (const [k, v] of Object.entries(ctx.styles.variables)) {
        if (typeof k === 'string' && k.startsWith('--') && typeof v === 'string') {
          root.setProperty(k, v);
        }
      }
    }
  }
}

function detectInitialTheme() {
  try {
    const isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = isDark ? 'dark' : 'light';
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
  } catch {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
}

// ---------------- Payload Unwrapping ----------------
function unwrapToolResult(result) {
  if (!result) return null;
  let sc = result.structuredContent;
  if (!sc && Array.isArray(result.content)) {
    const txt = result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
    if (txt) {
      try {
        sc = JSON.parse(txt.text);
      } catch {
        return null;
      }
    }
  }
  if (!sc || typeof sc !== 'object') return null;

  // Handle wrapper returned by calibrate_quota / app_save_settings
  if (sc.dashboard && typeof sc.dashboard === 'object') {
    return {
      dashboard: sc.dashboard,
      ok: sc.ok !== false,
      message: sc.message || '',
      warnings: Array.isArray(sc.warnings) ? sc.warnings : [],
    };
  }

  // Handle direct DashboardPayload
  if (sc.fiveHour && sc.weekly && sc.heatmap) {
    return {
      dashboard: sc,
      ok: true,
      message: '',
      warnings: [],
    };
  }

  // Handle DayDetailPayload
  if (sc.hours && sc.date) {
    return { dayDetail: sc, ok: true };
  }

  return null;
}

// ---------------- Rendering ----------------
function syncHeatmapMetricForPool(isByokMode) {
  const select = $('hm-metric');
  if (!select) return;
  const wkOpt = select.querySelector('option[value="weeklyPct"]');
  const fhOpt = select.querySelector('option[value="fiveHourPct"]');
  if (isByokMode) {
    if (wkOpt) wkOpt.disabled = true;
    if (fhOpt) fhOpt.disabled = true;
    if (state.hmMetric === 'weeklyPct' || state.hmMetric === 'fiveHourPct') {
      state.prevQuotaHmMetric = state.hmMetric;
      state.hmMetric = 'tokens';
    }
  } else {
    if (wkOpt) wkOpt.disabled = false;
    if (fhOpt) fhOpt.disabled = false;
    if (state.prevQuotaHmMetric) {
      state.hmMetric = state.prevQuotaHmMetric;
      state.prevQuotaHmMetric = null;
    }
  }
}

function renderAll() {
  const data = state.dashboard;
  if (!data) return;

  setLoading(false);
  closePoolPopover();
  const ctx = getActivePoolContext(data);
  syncHeatmapMetricForPool(ctx.isByokMode);
  renderHeader(data);
  renderUnreviewedNotice(data);
  renderHeroCards(data);
  renderKpiStrip(data);
  renderHeatmap(data);
  renderModels(data);
  renderConversations(data);

  if (state.selectedDate && state.dayDetail && state.dayDetail.date === state.selectedDate) {
    renderDayInspector(state.dayDetail);
  }
}

function renderHeader(data) {
  const settings = data.settings || {};
  const { poolFilter, isByokMode } = getActivePoolContext(data);
  state.selectedPool = poolFilter;

  const presetKey = settings.planPreset || 'pro';
  const presetText = PRESET_LABELS[presetKey] || presetKey;
  const isCal = poolFilter === 'other'
    ? Boolean(settings.calibratedOtherFiveHour || settings.calibratedOtherWeekly)
    : poolFilter === 'gemini'
      ? Boolean(settings.calibratedFiveHour || settings.calibratedWeekly)
      : Boolean(
          settings.calibratedFiveHour ||
          settings.calibratedWeekly ||
          settings.calibratedOtherFiveHour ||
          settings.calibratedOtherWeekly
        );

  const badge = $('plan-badge');
  if (isByokMode) {
    badge.textContent = '自接 API · 不计订阅';
    badge.className = 'badge badge-byok';
  } else {
    badge.textContent = isCal ? `${presetText} · 已校准` : presetText;
    badge.className = isCal ? 'badge badge-calibrated' : 'badge badge-neutral';
  }

  const scan = data.scan || {};
  const parts = [];
  if (scan.filesScanned != null) parts.push(`${fmtInt(scan.filesScanned)} 日志`);
  if (scan.totalEvents != null) parts.push(`${fmtCompact(scan.totalEvents)} 步`);
  if (data.timezone) parts.push(data.timezone);
  if (scan.durationMs != null) parts.push(`${Math.round(scan.durationMs)}ms`);
  $('scan-meta').textContent = parts.join(' · ') || '本地日志已加载';

  // Auto-hide 4th BYOK tab unless BYOK activity/overrides exist or viewing byok
  const routingMeta = data.routingMeta || {};
  const showByokTab = Boolean(routingMeta.hasByokActivity || poolFilter === 'byok');
  const poolBar = $('pool-bar');
  const byokTab = $('pool-tab-byok');
  if (poolBar) poolBar.classList.toggle('has-byok', showByokTab);
  if (byokTab) byokTab.classList.toggle('hidden', !showByokTab);

  // Sync pool bar active state
  document.querySelectorAll('.pool-tab[data-pool]').forEach((btn) => {
    const active = btn.dataset.pool === poolFilter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  if (data.pools?.gemini) {
    const g = data.pools.gemini;
    $('pool-meta-gemini').textContent = `5h ${fmtPct(g.fiveHour.usedPct)} · 周 ${fmtPct(g.weekly.usedPct)} · ${fmtQu(g.weekly.usedQu)}/${fmtQu(g.weekly.limitQu)} QU`;
  }
  if (data.pools?.other) {
    const o = data.pools.other;
    $('pool-meta-other').textContent = `5h ${fmtPct(o.fiveHour.usedPct)} · 周 ${fmtPct(o.weekly.usedPct)} · ${fmtQu(o.weekly.usedQu)}/${fmtQu(o.weekly.limitQu)} QU`;
  }
  const byokPool = data.pools?.byok;
  if ($('pool-meta-byok')) {
    const byok7dTok = safeNum(byokPool?.weekly?.totalTokens, 0);
    $('pool-meta-byok').textContent = `不计订阅 · 7日 ${fmtCompact(byok7dTok)} Tok`;
  }
  const unreviewed = Array.isArray(routingMeta.unreviewedModels) ? routingMeta.unreviewedModels : [];
  const byokUnreviewedCount = unreviewed.filter(
    (m) => m && (m.pool === 'byok' || /^model_placeholder_m\d+/i.test(String(m.id || '')))
  ).length;
  const byokBadge = $('pool-badge-byok');
  if (byokBadge) {
    if (byokUnreviewedCount > 0) {
      byokBadge.textContent = `${byokUnreviewedCount} 待核对`;
      byokBadge.classList.remove('hidden');
    } else {
      byokBadge.textContent = '';
      byokBadge.classList.add('hidden');
    }
  }
  if (data.totals) {
    const gSteps = safeNum(data.pools?.gemini?.totals?.steps, 0);
    const oSteps = safeNum(data.pools?.other?.totals?.steps, 0);
    const bSteps = safeNum(byokPool?.totals?.steps, 0);
    $('pool-meta-all').textContent = showByokTab && bSteps > 0
      ? `Gemini ${fmtCompact(gSteps)} · 第三方 ${fmtCompact(oSteps)} · 自接 ${fmtCompact(bSteps)}`
      : `Gemini ${fmtCompact(gSteps)} 步 · 第三方 ${fmtCompact(oSteps)} 步`;
  }

  // Sync model filter dropdown
  const select = $('model-filter');
  const currentFilter = data.filter?.model || state.selectedModel || 'all';
  state.selectedModel = currentFilter;
  const models = Array.isArray(data.availableModels) ? data.availableModels : [];
  const allOptLabel = poolFilter === 'gemini'
    ? '全部 Gemini 模型'
    : poolFilter === 'other'
      ? '全部官方第三方模型'
      : poolFilter === 'byok'
        ? '全部自接 API 模型'
        : '全部模型';
  const optionsHtml = [
    `<option value="all"${currentFilter === 'all' ? ' selected' : ''}>${allOptLabel}</option>`,
    ...models
      .filter((m) => m && m.id && m.id !== 'all')
      .map((m) => {
        const id = m.id;
        const label = m.label || id;
        const sel = id === currentFilter ? ' selected' : '';
        const tag = poolFilter === 'all' && m.pool ? ` [${getPoolShortLabel(m.pool)}]` : '';
        return `<option value="${escapeHtml(id)}"${sel}>${escapeHtml(label + tag)}</option>`;
      }),
  ].join('');
  select.innerHTML = optionsHtml;

  // Sync basis segmented control (disabled in BYOK mode)
  document.querySelectorAll('[data-basis]').forEach((btn) => {
    const active = btn.dataset.basis === state.basis;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.disabled = isByokMode;
    if (isByokMode) {
      btn.setAttribute('title', '自接 API 不计入订阅额度百分比');
    } else {
      btn.removeAttribute('title');
    }
  });
}

function renderUnreviewedNotice(data) {
  const host = $('unreviewed-notice');
  if (!host) return;
  const unreviewed = Array.isArray(data.routingMeta?.unreviewedModels) ? data.routingMeta.unreviewedModels : [];
  if (unreviewed.length === 0) {
    host.classList.add('hidden');
    host.innerHTML = '';
    return;
  }

  const poolsSet = new Set(unreviewed.map((m) => m?.pool).filter(Boolean));
  let poolSummary;
  if (poolsSet.size === 1 && poolsSet.has('byok')) poolSummary = '自接 API';
  else if (poolsSet.size === 1 && poolsSet.has('other')) poolSummary = '官方第三方';
  else poolSummary = '官方第三方/自接 API';

  const modelPreview = unreviewed.slice(0, 5).map((m) => m.label || m.id).join('、');
  host.classList.remove('hidden');
  host.innerHTML = `
    <span class="notice-text" title="${escapeHtml(modelPreview)}">
      <span class="notice-icon" aria-hidden="true">⚠</span>
      <span>检测到 <strong>${fmtInt(unreviewed.length)}</strong> 个未识别/占位符模型（默认归入${escapeHtml(poolSummary)}），可核对归属</span>
    </span>
    <span class="notice-actions">
      <button type="button" id="btn-notice-configure" class="btn btn-xs btn-notice-primary">去配置</button>
      <button type="button" id="btn-notice-dismiss" class="btn btn-xs btn-ghost">忽略提醒</button>
    </span>
  `;

  $('btn-notice-configure')?.addEventListener('click', () => {
    openSettingsModal('routing');
  });
  $('btn-notice-dismiss')?.addEventListener('click', () => {
    handleDismissUnreviewed(unreviewed.map((m) => m.id).filter(Boolean));
  });
}

function renderSplitPoolBars(hostId, kind, pools) {
  const host = $(hostId);
  if (!host || !pools?.gemini || !pools?.other) return;
  const entries = [
    { id: 'gemini', dot: 'is-gemini', label: 'Gemini 额度池', p: pools.gemini },
    { id: 'other', dot: 'is-other', label: '官方第三方池 (Claude)', p: pools.other },
  ];
  const byok = pools.byok;
  const byokSteps = safeNum(byok?.totals?.steps, 0);
  const byokFooterHtml = byokSteps > 0
    ? kind === '5h'
      ? `
        <button type="button" class="byok-strip-link tabular" data-jump-pool="byok" title="切换到自接 API / BYOK 活动视图">
          <span>⚡ 自接 API (不计订阅): 5h ${fmtCompact(byok.fiveHour?.totalTokens)} Tok / 7日 ${fmtCompact(byok.weekly?.totalTokens)} Tok</span>
          <span class="byok-strip-arrow">查看 →</span>
        </button>
      `
      : `
        <button type="button" class="byok-strip-link tabular" data-jump-pool="byok" title="切换到自接 API / BYOK 活动视图">
          <span>⚡ 自接 API (不计订阅): 7日 ${fmtCompact(byok.weekly?.totalTokens)} Tok · ${fmtInt(byok.weekly?.steps)} 步</span>
          <span class="byok-strip-arrow">查看 →</span>
        </button>
      `
    : '';

  host.innerHTML = entries.map(({ id, dot, label, p }) => {
    const win = kind === '5h' ? p.fiveHour : p.weekly;
    const used = safeNum(win.usedPct, 0);
    const rem = win.remainingPct != null ? safeNum(win.remainingPct, 0) : Math.max(0, 100 - used);
    const cls = statusLevelClass(used);
    const cal = kind === '5h' ? p.calibratedFiveHour : p.calibratedWeekly;
    const extra = kind === '5h'
      ? (win.nextRecoveryInSeconds > 0 ? `${fmtDuration(win.nextRecoveryInSeconds)}后释放` : '无待释放')
      : `日均 ${fmtPct(win.dailyAveragePct)}`;
    return `
      <div class="split-pool-row" data-jump-pool="${id}" title="点击切换到 ${escapeHtml(label)}">
        <div class="split-pool-top">
          <span class="split-pool-label">
            <span class="pool-dot ${dot}" aria-hidden="true"></span>
            <span>${escapeHtml(label)}</span>
            ${cal ? '<span class="badge badge-calibrated">已校准</span>' : ''}
          </span>
          <span class="split-pool-val tabular">${fmtPct(used)} 已用</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${cls}" style="width:${Math.min(100, Math.max(0, used))}%"></div>
        </div>
        <div class="split-pool-sub tabular">
          <span>${fmtQu(win.usedQu)} / ${fmtQu(win.limitQu)} QU · 剩余 ${fmtPct(rem)}</span>
          <span>${escapeHtml(extra)}</span>
        </div>
      </div>
    `;
  }).join('') + byokFooterHtml;

  host.querySelectorAll('[data-jump-pool]').forEach((el) => {
    el.addEventListener('click', () => switchPool(el.dataset.jumpPool));
  });
}

function renderHeroCards(data) {
  const fh = data.fiveHour || {};
  const wk = data.weekly || {};
  const settings = data.settings || {};
  const tz = data.timezone;
  const { activePool, isSplit, isByokMode } = getActivePoolContext(data);

  const poolCfg = settings.pools?.[activePool] || {
    calibratedFiveHour: settings.calibratedFiveHour,
    calibratedWeekly: settings.calibratedWeekly,
  };

  $('fh-single-view').classList.toggle('hidden', isSplit || isByokMode);
  $('fh-split-view').classList.toggle('hidden', !isSplit);
  $('fh-byok-view').classList.toggle('hidden', !isByokMode);
  $('wk-single-view').classList.toggle('hidden', isSplit || isByokMode);
  $('wk-split-view').classList.toggle('hidden', !isSplit);
  $('wk-byok-view').classList.toggle('hidden', !isByokMode);

  if (isByokMode) {
    $('fh-card-title').textContent = '自接 API · 近 5 小时活动';
    $('fh-window-label').textContent = '滚动 5 小时 · 10 分钟粒度';
    $('fh-cal-badge').textContent = '不计入订阅额度';
    $('fh-cal-badge').className = 'badge badge-byok';

    $('fh-byok-view').innerHTML = `
      <div class="quota-hero-row">
        <div class="quota-main-num">
          <span class="big-pct is-byok">${fmtCompact(fh.totalTokens)}</span>
          <span class="pct-label">Tokens</span>
        </div>
        <div class="quota-rem-block">
          <span class="rem-value">${fmtInt(fh.steps)} 步</span>
          <span class="qu-ratio">参考 ${fmtQu(fh.usedQu)} QU</span>
        </div>
      </div>
      <div class="quota-meta-grid">
        <div class="mini-stat">
          <span class="mini-label">Token 分布</span>
          <span class="mini-value tabular">入 ${fmtCompact(fh.inputTokens)} · 缓 ${fmtCompact(fh.cacheReadTokens)} · 出 ${fmtCompact(fh.outputTokens)}</span>
        </div>
        <div class="mini-stat">
          <span class="mini-label">计费归属</span>
          <span class="mini-value">自接 API / BYOK · 不计订阅</span>
        </div>
      </div>
    `;

    $('wk-card-title').textContent = '自接 API · 近 7 天活动';
    $('wk-mode-label').textContent = '近 7 天活动汇总 · 不计订阅';
    $('wk-cal-badge').textContent = '不计入订阅额度';
    $('wk-cal-badge').className = 'badge badge-byok';

    const dailyAvgTokens = wk.dailyAverageTokens != null
      ? safeNum(wk.dailyAverageTokens, 0)
      : safeNum(wk.totalTokens, 0) / 7;
    $('wk-byok-view').innerHTML = `
      <div class="quota-hero-row">
        <div class="quota-main-num">
          <span class="big-pct is-byok">${fmtCompact(wk.totalTokens)}</span>
          <span class="pct-label">Tokens</span>
        </div>
        <div class="quota-rem-block">
          <span class="rem-value">${fmtInt(wk.steps)} 步</span>
          <span class="qu-ratio">参考 ${fmtQu(wk.usedQu)} QU</span>
        </div>
      </div>
      <div class="quota-meta-grid">
        <div class="mini-stat">
          <span class="mini-label">Token 分布</span>
          <span class="mini-value tabular">入 ${fmtCompact(wk.inputTokens)} · 缓 ${fmtCompact(wk.cacheReadTokens)} · 出 ${fmtCompact(wk.outputTokens)}</span>
        </div>
        <div class="mini-stat">
          <span class="mini-label">日均 Tokens</span>
          <span class="mini-value tabular">日均 ${fmtCompact(dailyAvgTokens)} Tok · ${fmtQu(wk.dailyAverageQu)} QU</span>
        </div>
      </div>
    `;

    const fhBuckets = Array.isArray(fh.buckets) ? fh.buckets : [];
    const hasBucketTokens = fhBuckets.some((b) => b && b.totalTokens != null && safeNum(b.totalTokens, 0) > 0);
    const maxBucketTok = hasBucketTokens ? Math.max(...fhBuckets.map((b) => safeNum(b.totalTokens, 0)), 0) : 0;
    const maxBucketQu = Math.max(...fhBuckets.map((b) => safeNum(b.qu, 0)), 0);
    if ($('fh-spark-title')) $('fh-spark-title').textContent = '5小时活动分布（30 × 10min）';
    $('fh-peak-label').textContent = hasBucketTokens
      ? `窗口峰值 ${fmtCompact(maxBucketTok)} Tok`
      : `窗口峰值 ${fmtQu(maxBucketQu)} QU`;
    renderSparkline(fhBuckets, { isSplit: false, isByok: true, settings });

    const dayTokenMap = new Map();
    for (const d of (data.heatmap?.days || [])) {
      if (d && d.date) dayTokenMap.set(d.date, safeNum(d.totalTokens, 0));
    }
    const wkSeries = Array.isArray(wk.dailySeries) ? wk.dailySeries : [];
    const seriesTokVals = wkSeries.map((d) => (d.totalTokens != null ? safeNum(d.totalTokens, 0) : safeNum(dayTokenMap.get(d.date), 0)));
    const maxDayTok = Math.max(...seriesTokVals, 0);
    const maxDayQu = Math.max(...wkSeries.map((d) => safeNum(d.qu, 0)), 0);
    if ($('wk-spark-title')) $('wk-spark-title').textContent = '近 7 天每日活动';
    $('wk-peak-label').textContent = maxDayTok > 0
      ? `单日峰值 ${fmtCompact(maxDayTok)} Tok`
      : `单日峰值 ${fmtQu(maxDayQu)} QU`;
    renderWeeklyBars(wkSeries, data.today?.date, { isSplit: false, isByok: true, dayTokenMap, settings });
    return;
  }

  if ($('fh-spark-title')) $('fh-spark-title').textContent = '5小时脉冲分布（30 × 10min）';
  if ($('wk-spark-title')) $('wk-spark-title').textContent = '近 7 天每日消耗';
  $('fh-window-label').textContent = '滚动窗口 · 10分钟粒度';

  if (isSplit) {
    $('fh-card-title').textContent = '5小时滚动额度（分池）';
    $('wk-card-title').textContent = '周订阅额度（分池）';
    $('fh-cal-badge').textContent = '已分离';
    $('fh-cal-badge').className = 'badge badge-neutral';
    $('wk-cal-badge').textContent = '已分离';
    $('wk-cal-badge').className = 'badge badge-neutral';
    $('wk-mode-label').textContent = wk.mode === 'fixedWeekly' ? '固定周重置 · 点击池子查看明细' : '滚动 7 天 · 点击池子查看明细';
    renderSplitPoolBars('fh-split-view', '5h', data.pools);
    renderSplitPoolBars('wk-split-view', 'weekly', data.pools);
  } else {
    const poolPrefix = activePool === 'other' ? '官方第三方 · ' : 'Gemini · ';
    $('fh-card-title').textContent = `${poolPrefix}5小时滚动额度`;
    $('wk-card-title').textContent = `${poolPrefix}周订阅额度`;

    // 5-hour rolling quota
    const fhUsed = safeNum(fh.usedPct, 0);
    const fhRem = fh.remainingPct != null ? safeNum(fh.remainingPct, 0) : Math.max(0, 100 - fhUsed);
    const fhCls = statusLevelClass(fhUsed);

    $('fh-used-pct').textContent = fmtPct(fhUsed);
    $('fh-used-pct').className = `big-pct ${fhCls}`;
    $('fh-rem-pct').textContent = `剩余 ${fmtPct(fhRem)}`;
    $('fh-qu-ratio').textContent = `${fmtQu(fh.usedQu)} / ${fmtQu(fh.limitQu)} QU`;

    const fhBar = $('fh-progress-bar');
    fhBar.className = `progress-fill ${fhCls}`;
    fhBar.style.width = `${Math.min(100, Math.max(0, fhUsed))}%`;
    $('fh-progress-track').setAttribute('aria-valuenow', String(Math.round(Math.min(100, Math.max(0, fhUsed)))));

    const fhCalBadge = $('fh-cal-badge');
    fhCalBadge.textContent = poolCfg.calibratedFiveHour ? '已校准' : '预设估算';
    fhCalBadge.className = poolCfg.calibratedFiveHour ? 'badge badge-calibrated' : 'badge badge-subtle';

    $('fh-tokens').textContent = `入 ${fmtCompact(fh.inputTokens)} · 缓 ${fmtCompact(fh.cacheReadTokens)} · 出 ${fmtCompact(fh.outputTokens)}`;
    $('fh-recovery').textContent = fh.nextRecoveryInSeconds > 0
      ? `${fmtDuration(fh.nextRecoveryInSeconds)}后释放`
      : '窗口暂无待释放';

    // Weekly quota
    const wkUsed = safeNum(wk.usedPct, 0);
    const wkRem = wk.remainingPct != null ? safeNum(wk.remainingPct, 0) : Math.max(0, 100 - wkUsed);
    const wkCls = statusLevelClass(wkUsed);

    $('wk-used-pct').textContent = fmtPct(wkUsed);
    $('wk-used-pct').className = `big-pct ${wkCls}`;
    $('wk-rem-pct').textContent = `剩余 ${fmtPct(wkRem)}`;
    $('wk-qu-ratio').textContent = `${fmtQu(wk.usedQu)} / ${fmtQu(wk.limitQu)} QU`;

    const wkBar = $('wk-progress-bar');
    wkBar.className = `progress-fill ${wkCls}`;
    wkBar.style.width = `${Math.min(100, Math.max(0, wkUsed))}%`;
    $('wk-progress-track').setAttribute('aria-valuenow', String(Math.round(Math.min(100, Math.max(0, wkUsed)))));

    $('wk-mode-label').textContent = wk.mode === 'fixedWeekly' ? '固定周重置' : '滚动 7 天';
    const wkCalBadge = $('wk-cal-badge');
    wkCalBadge.textContent = poolCfg.calibratedWeekly ? '已校准' : '预设估算';
    wkCalBadge.className = poolCfg.calibratedWeekly ? 'badge badge-calibrated' : 'badge badge-subtle';

    $('wk-burn-rate').textContent = `日均 ${fmtPct(wk.dailyAveragePct)} · 7日预计 ${fmtPct(wk.projected7dPct, 0)}`;
    $('wk-reset').textContent = fmtResetTime(wk.nextResetAt, tz);
  }

  if (isSplit) {
    const g = data.pools.gemini;
    const o = data.pools.other;
    $('fh-peak-label').textContent = `分池峰值: G ${fmtQu(g.fiveHour.peakHistoricalQu)} · 第三方 ${fmtQu(o.fiveHour.peakHistoricalQu)} QU`;
    renderSparkline(fh.buckets || [], { isSplit: true, isByok: false, settings });
    $('wk-peak-label').textContent = `分池峰值: G ${fmtQu(g.weekly.peakHistoricalQu)} · 第三方 ${fmtQu(o.weekly.peakHistoricalQu)} QU`;
    renderWeeklyBars(wk.dailySeries || [], data.today?.date, { isSplit: true, isByok: false, settings });
  } else {
    const fhPeakPct = fh.limitQu > 0 ? (safeNum(fh.peakHistoricalQu) / fh.limitQu) * 100 : 0;
    $('fh-peak-label').textContent = `历史峰值 ${fmtQu(fh.peakHistoricalQu)} QU (${fmtPct(fhPeakPct, 0)})`;
    renderSparkline(fh.buckets || [], { isSplit: false, isByok: false, settings });

    const wkPeakPct = wk.limitQu > 0 ? (safeNum(wk.peakHistoricalQu) / wk.limitQu) * 100 : 0;
    $('wk-peak-label').textContent = `历史峰值 ${fmtQu(wk.peakHistoricalQu)} QU (${fmtPct(wkPeakPct, 0)})`;
    renderWeeklyBars(wk.dailySeries || [], data.today?.date, { isSplit: false, isByok: false, settings });
  }
}

function renderSparkline(buckets, opts = {}) {
  const host = $('fh-sparkline');
  if (!Array.isArray(buckets) || buckets.length === 0) {
    host.innerHTML = '<div class="empty-state">暂无脉冲数据</div>';
    return;
  }

  const isByok = Boolean(opts.isByok);
  const isSplit = Boolean(!isByok && opts.isSplit && opts.settings?.pools);
  const gemFhLimit = safeNum(opts.settings?.pools?.gemini?.fiveHourLimitQu, 25);
  const othFhLimit = safeNum(opts.settings?.pools?.other?.fiveHourLimitQu, 10);

  const useTokensScale = isByok && buckets.some((b) => safeNum(b.totalTokens, 0) > 0);
  const maxVal = Math.max(
    ...buckets.map((b) => (useTokensScale ? safeNum(b.totalTokens, 0) : safeNum(b.qu, 0))),
    1
  );
  host.innerHTML = buckets.map((b, i) => {
    const val = useTokensScale ? safeNum(b.totalTokens, 0) : safeNum(b.qu, 0);
    const pct = safeNum(b.pct, 0);
    const h = val > 0 ? Math.max(10, Math.round((val / maxVal) * 100)) : 4;
    let cls = '';
    if (val > 0) {
      if (isByok) {
        cls = 'is-byok';
      } else {
        cls = pct > 20 ? 'danger' : pct > 10 ? 'warn' : 'active';
      }
    }
    return `<div class="spark-col" data-spark-idx="${i}"><div class="spark-bar ${cls}" style="height:${h}%"></div></div>`;
  }).join('');

  host.querySelectorAll('.spark-col').forEach((el) => {
    const b = buckets[Number(el.dataset.sparkIdx)];
    el.addEventListener('pointerenter', (e) => {
      if (isByok) {
        const rows = [];
        if (b.totalTokens != null) rows.push(['Tokens', fmtCompact(b.totalTokens)]);
        rows.push(['参考 QU', fmtQu(b.qu)]);
        rows.push(['调用步数', fmtInt(b.steps)]);
        showSimpleTooltip(e, b.label || '10分钟窗口', rows);
      } else if (isSplit) {
        const gQu = safeNum(b.geminiQu, 0);
        const oQu = safeNum(b.otherQu, 0);
        const gPct = gemFhLimit > 0 ? (gQu / gemFhLimit) * 100 : 0;
        const oPct = othFhLimit > 0 ? (oQu / othFhLimit) * 100 : 0;
        const rows = [
          ['Gemini', `${fmtQu(gQu)} QU (${fmtPct(gPct)})`],
          ['官方第三方', `${fmtQu(oQu)} QU (${fmtPct(oPct)})`],
        ];
        if (safeNum(b.byokQu, 0) > 0) {
          rows.push(['自接 API (不计订阅)', `${fmtQu(b.byokQu)} QU`]);
        }
        rows.push(['合计 QU', fmtQu(b.qu)]);
        rows.push(['调用步数', fmtInt(b.steps)]);
        showSimpleTooltip(e, b.label || '10分钟窗口', rows);
      } else {
        showSimpleTooltip(e, b.label || '10分钟窗口', [
          ['消耗占比', fmtPct(b.pct)],
          ['加权 QU', fmtQu(b.qu)],
          ['调用步数', fmtInt(b.steps)],
        ]);
      }
    });
    el.addEventListener('pointermove', positionTooltip);
    el.addEventListener('pointerleave', hideTooltip);
  });
}

function renderWeeklyBars(series, todayDate, opts = {}) {
  const host = $('wk-daily-bars');
  if (!Array.isArray(series) || series.length === 0) {
    host.innerHTML = '<div class="empty-state">暂无周数据</div>';
    return;
  }

  const isByok = Boolean(opts.isByok);
  const isSplit = Boolean(!isByok && opts.isSplit && opts.settings?.pools);
  const dayTokenMap = opts.dayTokenMap;
  const gemWkLimit = safeNum(opts.settings?.pools?.gemini?.weeklyLimitQu, 100);
  const othWkLimit = safeNum(opts.settings?.pools?.other?.weeklyLimitQu, 40);

  const getDayTok = (d) => (d.totalTokens != null ? safeNum(d.totalTokens, 0) : safeNum(dayTokenMap?.get(d.date), 0));
  const useTokensScale = isByok && series.some((d) => getDayTok(d) > 0);
  const maxVal = Math.max(
    ...series.map((d) => (useTokensScale ? getDayTok(d) : safeNum(d.qu, 0))),
    1
  );

  host.innerHTML = series.map((d, i) => {
    const val = useTokensScale ? getDayTok(d) : safeNum(d.qu, 0);
    const h = val > 0 ? Math.max(10, Math.round((val / maxVal) * 100)) : 6;
    const isToday = d.date && d.date === todayDate;
    const cls = val > 0
      ? isByok
        ? (isToday ? 'is-byok-today' : 'is-byok')
        : (isToday ? 'today' : 'active')
      : '';
    const shortLabel = d.label || (d.date ? d.date.slice(5) : '');
    return `
      <div class="wk-col" data-wk-idx="${i}" title="${escapeHtml(d.date || '')}">
        <div class="wk-bar-wrap"><div class="wk-bar ${cls}" style="height:${h}%"></div></div>
        <span class="wk-label">${escapeHtml(shortLabel)}</span>
      </div>
    `;
  }).join('');

  host.querySelectorAll('.wk-col').forEach((el) => {
    const d = series[Number(el.dataset.wkIdx)];
    el.addEventListener('pointerenter', (e) => {
      if (isByok) {
        const tok = getDayTok(d);
        const rows = [
          ['总 Tokens', fmtCompact(tok)],
          ['参考 QU', fmtQu(d.qu)],
          ['调用步数', fmtInt(d.steps)],
        ];
        showSimpleTooltip(e, `${d.date || d.label} ${getWeekdayFromDate(d.date)}`, rows);
      } else if (isSplit) {
        const gQu = safeNum(d.geminiQu, 0);
        const oQu = safeNum(d.otherQu, 0);
        const gPct = gemWkLimit > 0 ? (gQu / gemWkLimit) * 100 : 0;
        const oPct = othWkLimit > 0 ? (oQu / othWkLimit) * 100 : 0;
        const rows = [
          ['Gemini 周占比', `${fmtPct(gPct)} (${fmtQu(gQu)} QU)`],
          ['官方第三方 周占比', `${fmtPct(oPct)} (${fmtQu(oQu)} QU)`],
        ];
        if (safeNum(d.byokQu, 0) > 0) {
          rows.push(['自接 API (不计订阅)', `${fmtQu(d.byokQu)} QU`]);
        }
        rows.push(['合计 QU', fmtQu(d.qu)]);
        rows.push(['调用步数', fmtInt(d.steps)]);
        showSimpleTooltip(e, `${d.date || d.label} ${getWeekdayFromDate(d.date)}`, rows);
      } else {
        showSimpleTooltip(e, `${d.date || d.label} ${getWeekdayFromDate(d.date)}`, [
          ['周额度占比', fmtPct(d.pct)],
          ['加权 QU', fmtQu(d.qu)],
          ['调用步数', fmtInt(d.steps)],
        ]);
      }
    });
    el.addEventListener('pointermove', positionTooltip);
    el.addEventListener('pointerleave', hideTooltip);
    el.addEventListener('click', () => {
      if (d.date) openDayInspector(d.date);
    });
  });
}

function renderKpiStrip(data) {
  const today = data.today || {};
  const totals = data.totals || {};
  const { isSplit, isByokMode } = getActivePoolContext(data);

  if (isByokMode) {
    $('kpi-today-main').textContent = `${fmtCompact(today.totalTokens)} Tokens`;
    $('kpi-today-sub').textContent = `${fmtInt(today.steps)} 步 · 不计订阅额度`;
  } else if (isSplit) {
    const g = data.pools.gemini;
    const o = data.pools.other;
    const b = data.pools.byok;
    const byokTodaySuffix =
      b && safeNum(b.today?.steps, 0) > 0 ? ` · 自接 ${fmtCompact(b.today.totalTokens)} Tok` : '';
    $('kpi-today-main').textContent = `${fmtQu(today.qu)} QU`;
    if (state.basis === 'fiveHourPct') {
      $('kpi-today-sub').textContent = `5h峰值: G ${fmtPct(g.today.peakFiveHourPct)} · 第三方 ${fmtPct(o.today.peakFiveHourPct)}${byokTodaySuffix}`;
    } else {
      $('kpi-today-sub').textContent = `周占比: G ${fmtPct(g.today.weeklyPct)} · 第三方 ${fmtPct(o.today.weeklyPct)}${byokTodaySuffix}`;
    }
  } else if (state.basis === 'fiveHourPct') {
    $('kpi-today-main').textContent = fmtPct(today.fiveHourPct);
    $('kpi-today-sub').textContent = `5h额度 · 周额度 ${fmtPct(today.weeklyPct)}`;
  } else {
    $('kpi-today-main').textContent = fmtPct(today.weeklyPct);
    $('kpi-today-sub').textContent = `周额度 · 5h峰值 ${fmtPct(today.peakFiveHourPct)}`;
  }

  $('kpi-days-main').textContent = `${fmtInt(totals.activeDays)} 天`;
  $('kpi-days-sub').textContent = `当前连击 ${fmtInt(totals.currentStreak)} · 最长 ${fmtInt(totals.longestStreak)}`;

  const hitPct = safeNum(totals.cacheHitRate, 0);
  $('kpi-cache-main').textContent = fmtPct(hitPct);
  $('kpi-cache-sub').textContent = `缓存读取 ${fmtCompact(totals.cacheReadTokens)}`;

  $('kpi-total-main').textContent = fmtCompact(totals.totalTokens);
  $('kpi-total-sub').textContent = `${fmtInt(totals.steps)} 步 · ${fmtQu(totals.totalQu)} QU`;
}

function getDayLevel(day, metric) {
  switch (metric) {
    case 'fiveHourPct': return safeNum(day.levelFiveHour, 0);
    case 'qu': return safeNum(day.levelQu, 0);
    case 'tokens': return safeNum(day.levelTokens, 0);
    case 'steps': return safeNum(day.levelSteps, 0);
    case 'weeklyPct':
    default: return safeNum(day.levelWeekly, 0);
  }
}

function renderHeatmap(data) {
  const hm = data.heatmap || {};
  const allDays = Array.isArray(hm.days) ? hm.days : [];
  const metric = state.hmMetric;

  // Apply palette attribute on heatmap card
  const card = document.querySelector('.heatmap-card');
  if (card) card.setAttribute('data-palette', state.hmPalette);

  // Sync controls
  $('hm-metric').value = metric;
  document.querySelectorAll('[data-range]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.range) === state.hmRange);
  });
  document.querySelectorAll('[data-palette]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.palette === state.hmPalette);
  });

  // Backend emits sparse active days; expand to a continuous calendar ending todayDate
  const endDate = data.today?.date || (allDays.length > 0 ? allDays[allDays.length - 1].date : formatTodayLocalFallback());
  const rangeLen = state.hmRange === 90 ? 90 : 365;
  const startDate = shiftDateStr(endDate, -(rangeLen - 1));
  const rawDayLookup = new Map();
  for (const d of allDays) {
    if (d && d.date) rawDayLookup.set(d.date, d);
  }

  const { isByokMode } = getActivePoolContext(data);
  const sliced = [];
  for (let i = 0; i < rangeLen; i++) {
    const dateStr = shiftDateStr(startDate, i);
    const existing = rawDayLookup.get(dateStr);
    if (existing) {
      sliced.push(existing);
    } else {
      sliced.push({
        date: dateStr,
        dow: parseLocalDate(dateStr).getUTCDay(),
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        qu: 0,
        weeklyPct: isByokMode ? null : 0,
        fiveHourPct: isByokMode ? null : 0,
        peakFiveHourPct: isByokMode ? null : 0,
        levelWeekly: 0,
        levelFiveHour: 0,
        levelQu: 0,
        levelTokens: 0,
        levelSteps: 0,
      });
    }
  }

  const activeInRange = sliced.filter((d) => safeNum(d.steps, 0) > 0).length;
  const sumQu = sliced.reduce((acc, d) => acc + safeNum(d.qu, 0), 0);
  const sumTokens = sliced.reduce((acc, d) => acc + safeNum(d.totalTokens, 0), 0);
  const sumSteps = sliced.reduce((acc, d) => acc + safeNum(d.steps, 0), 0);
  $('heatmap-summary').textContent = isByokMode
    ? `${sliced.length} 天范围 · ${activeInRange} 天活跃 · ${fmtCompact(sumTokens)} Tokens · ${fmtInt(sumSteps)} 步`
    : `${sliced.length} 天范围 · ${activeInRange} 天活跃 · ${fmtInt(sumSteps)} 步 · ${fmtQu(sumQu)} QU`;

  // Group into Sunday-start weeks
  const weeks = [];
  const firstDow = safeNum(sliced[0].dow, parseLocalDate(sliced[0].date).getUTCDay());
  let currentWeek = new Array(7).fill(null);

  for (let i = 0; i < sliced.length; i++) {
    const day = sliced[i];
    const dow = day.dow != null ? safeNum(day.dow, 0) : parseLocalDate(day.date).getUTCDay();
    if (i > 0 && dow === 0) {
      weeks.push(currentWeek);
      currentWeek = new Array(7).fill(null);
    } else if (i === 0 && firstDow > 0) {
      // Leave leading nulls for alignment
    }
    currentWeek[dow] = day;
  }
  weeks.push(currentWeek);

  // Month headers aligned to week columns with overlap suppression
  const MIN_MONTH_LABEL_GAP = 3;
  let lastMonth = -1;
  let lastLabelIdx = -MIN_MONTH_LABEL_GAP;
  const monthLabelsHtml = weeks.map((wk, wIdx) => {
    const firstValid = wk.find(Boolean);
    if (!firstValid) return '<span class="hm-month-label"></span>';
    const dt = parseLocalDate(firstValid.date);
    const month = dt.getUTCMonth();
    const dom = dt.getUTCDate();
    if (month !== lastMonth) {
      lastMonth = month;
      if (wIdx === 0 && dom > 15) {
        return '<span class="hm-month-label"></span>';
      }
      // Suppress first label if a new month starts within the next few columns
      if (wIdx === 0 && weeks.length > 2) {
        for (let look = 1; look < MIN_MONTH_LABEL_GAP && look < weeks.length; look += 1) {
          const nextFirst = weeks[look]?.find(Boolean);
          if (nextFirst && parseLocalDate(nextFirst.date).getUTCMonth() !== month) {
            return '<span class="hm-month-label"></span>';
          }
        }
      }
      if (wIdx - lastLabelIdx < MIN_MONTH_LABEL_GAP) {
        return '<span class="hm-month-label"></span>';
      }
      lastLabelIdx = wIdx;
      return `<span class="hm-month-label">${MONTH_ZH[month]}</span>`;
    }
    return '<span class="hm-month-label"></span>';
  }).join('');

  const todayDate = data.today?.date;
  const dayMap = new Map();

  const weeksHtml = weeks.map((wk) => {
    const cellsHtml = wk.map((day) => {
      if (!day) return '<span class="hm-cell is-empty" aria-hidden="true"></span>';
      dayMap.set(day.date, day);
      const lvl = Math.min(4, Math.max(0, Math.round(getDayLevel(day, metric))));
      const sel = day.date === state.selectedDate ? ' is-selected' : '';
      const tod = day.date === todayDate ? ' is-today' : '';
      return `<button type="button" class="hm-cell level-${lvl}${sel}${tod}" data-date="${escapeHtml(day.date)}" aria-label="${escapeHtml(day.date)} ${fmtInt(day.steps)}步"></button>`;
    }).join('');
    return `<div class="hm-week">${cellsHtml}</div>`;
  }).join('');

  const container = $('heatmap-container');
  container.innerHTML = `
    <div class="hm-months-row" style="grid-template-columns: repeat(${weeks.length}, var(--cell-size, 11px));">${monthLabelsHtml}</div>
    <div class="hm-body">
      <div class="hm-dow-col" aria-hidden="true">
        <span></span><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span>
      </div>
      <div class="hm-grid" style="grid-template-columns: repeat(${weeks.length}, var(--cell-size, 11px));">${weeksHtml}</div>
    </div>
  `;

  // Legend thresholds
  const th = hm.thresholds?.[metric];
  const thEl = $('legend-thresholds');
  if (Array.isArray(th) && th.length > 0) {
    thEl.textContent = `(${METRIC_LABELS[metric]} 阈值: ${th.map((v) => fmtThresholdValue(metric, v)).join(' / ')})`;
  } else {
    thEl.textContent = `(${METRIC_LABELS[metric]})`;
  }

  // Bind cell events
  container.querySelectorAll('.hm-cell[data-date]').forEach((btn) => {
    const date = btn.dataset.date;
    const day = dayMap.get(date);
    if (!day) return;

    btn.addEventListener('pointerenter', (e) => showDayTooltip(e, day));
    btn.addEventListener('pointermove', positionTooltip);
    btn.addEventListener('pointerleave', hideTooltip);
    btn.addEventListener('focus', (e) => showDayTooltip(e, day));
    btn.addEventListener('blur', hideTooltip);
    btn.addEventListener('click', () => openDayInspector(date));
  });

  // Auto-scroll horizontally to the rightmost (latest) week
  requestAnimationFrame(() => {
    const scroller = $('heatmap-scroll');
    if (scroller) {
      scroller.scrollLeft = scroller.scrollWidth;
    }
  });
}

function renderModels(data) {
  const host = $('models-list');
  const { isByokMode } = getActivePoolContext(data);
  if ($('models-title')) {
    $('models-title').textContent = isByokMode ? '自接 API 模型分布' : '模型额度分布';
  }
  if ($('models-sub')) {
    $('models-sub').textContent = isByokMode
      ? '按总 Tokens 排序 · 点击标签可调整归属'
      : '按加权 QU 占比排序 · 点击标签可调整归属';
  }

  const models = Array.isArray(data.models) ? data.models : [];
  if (models.length === 0) {
    host.innerHTML = '<div class="empty-state">当前筛选下无模型记录</div>';
    return;
  }

  const maxMetric = isByokMode
    ? Math.max(...models.map((m) => safeNum(m.totalTokens, 0)), 1)
    : Math.max(...models.map((m) => safeNum(m.sharePct, 0)), 1);

  host.innerHTML = models.slice(0, 12).map((m) => {
    const isByokRow = isByokMode || m.pool === 'byok' || m.weeklyPct == null;
    const share = safeNum(m.sharePct, 0);
    const barVal = isByokMode ? safeNum(m.totalTokens, 0) : share;
    const barW = Math.max(barVal > 0 ? 2 : 0, Math.min(100, (barVal / maxMetric) * 100));
    const hitPct = safeNum(m.cacheHitRate, 0);
    const weight = safeNum(m.weight, 1);
    const poolBtn = renderPoolPillButton(m);

    const rightText = isByokRow
      ? `<div class="model-share is-byok">${fmtCompact(m.totalTokens)} Tok</div>`
      : `<div class="model-share">${fmtPct(share)}</div>`;

    const metaHtml = isByokRow
      ? `
        <span>${fmtCompact(m.totalTokens)} Tokens</span>
        <span>参考 ${fmtQu(m.qu)} QU</span>
        <span>${fmtInt(m.steps)} 步</span>
        <span>缓存命中 ${fmtPct(hitPct)}</span>
        <span>不计订阅</span>
      `
      : `
        <span>${fmtQu(m.qu)} QU</span>
        <span>周额度 ${fmtPct(m.weeklyPct)}</span>
        <span>${fmtInt(m.steps)} 步</span>
        <span>缓存命中 ${fmtPct(hitPct)}</span>
      `;

    return `
      <div class="model-row">
        <div class="model-row-top">
          <div class="model-name" title="${escapeHtml(m.id || m.label)}">
            <span class="model-name-text">${escapeHtml(m.label || m.id)}</span>
            ${isByokRow ? '' : `<span class="model-weight-tag">×${weight.toFixed(weight % 1 === 0 ? 0 : 1)}</span>`}
            ${poolBtn}
          </div>
          ${rightText}
        </div>
        <div class="model-bar-track">
          <div class="model-bar-fill${isByokRow ? ' is-byok' : ''}" style="width:${barW}%"></div>
        </div>
        <div class="model-row-meta">
          ${metaHtml}
        </div>
      </div>
    `;
  }).join('');
}

function renderConversations(data) {
  const host = $('convos-list');
  document.querySelectorAll('[data-convo-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.convoRange === state.convoRange);
  });

  const group = data.topConversations || {};
  const list = Array.isArray(group[state.convoRange]) ? group[state.convoRange] : [];
  if (list.length === 0) {
    host.innerHTML = '<div class="empty-state">该时间范围内暂无对话消耗记录</div>';
    return;
  }

  const { poolFilter, isByokMode } = getActivePoolContext(data);
  host.innerHTML = list.slice(0, 10).map((c) => {
    const title = (c.title && c.title.trim()) ? c.title.trim() : `对话 ${String(c.id || '').slice(0, 8)}`;
    const isByokConvo = isByokMode || c.pool === 'byok' || (c.weeklyPct == null && c.fiveHourPct == null);
    const pctVal = state.basis === 'fiveHourPct' ? safeNum(c.fiveHourPct, 0) : safeNum(c.weeklyPct, 0);
    const pctLabel = state.basis === 'fiveHourPct' ? '5h' : '周';
    const subBadge = safeNum(c.subagentCount, 0) > 0
      ? `<span class="badge-subagent">含 ${fmtInt(c.subagentCount)} 个子任务</span>`
      : '';
    const poolTag = poolFilter === 'all' && c.pool
      ? c.pool === 'byok'
        ? '<span class="model-pool-tag is-byok">自接 API</span>'
        : c.pool === 'other'
          ? '<span class="model-pool-tag is-other">官方第三方</span>'
          : c.pool === 'mixed'
            ? '<span class="model-pool-tag is-mixed">多池</span>'
            : '<span class="model-pool-tag is-gemini">Gemini</span>'
      : '';

    const rightBadge = isByokConvo
      ? `<div class="convo-pct is-byok">${fmtCompact(c.totalTokens)} Tok</div>`
      : `<div class="convo-pct">${fmtPct(pctVal)} ${pctLabel}</div>`;

    return `
      <div class="convo-row" data-date="${escapeHtml(c.date || '')}" title="点击查看当日明细">
        <div class="convo-top">
          <div class="convo-title">${escapeHtml(title)}${poolTag}</div>
          ${rightBadge}
        </div>
        <div class="convo-meta">
          <span>${escapeHtml(c.date || '')}</span>
          <span>·</span>
          <span>${fmtInt(c.steps)} 步</span>
          <span>·</span>
          <span>${fmtCompact(c.totalTokens)} Tokens</span>
          <span>·</span>
          <span>${isByokConvo ? '参考 ' : ''}${fmtQu(c.qu)} QU</span>
          ${subBadge}
        </div>
      </div>
    `;
  }).join('');

  host.querySelectorAll('.convo-row[data-date]').forEach((el) => {
    const d = el.dataset.date;
    if (d) el.addEventListener('click', () => openDayInspector(d));
  });
}

// ---------------- Tooltip ----------------
function showDayTooltip(event, day) {
  const tt = $('tooltip');
  const wd = getWeekdayFromDate(day.date);
  const { isSplit, isByokMode } = getActivePoolContext(state.dashboard);
  const isByokDay = isByokMode || (day.weeklyPct == null && day.fiveHourPct == null);

  if (isByokDay) {
    tt.innerHTML = `
      <div class="tt-date">
        <span>${escapeHtml(day.date)}</span>
        <span style="color:var(--text-tertiary);font-weight:500;">${escapeHtml(wd)}</span>
      </div>
      <div class="tt-row"><span class="tt-key">总 Tokens</span><span class="tt-val">${fmtCompact(day.totalTokens)}</span></div>
      <div class="tt-row"><span class="tt-key">参考 QU</span><span class="tt-val">${fmtQu(day.qu)}</span></div>
      <div class="tt-row"><span class="tt-key">调用步数</span><span class="tt-val">${fmtInt(day.steps)}</span></div>
      <div class="tt-divider"></div>
      <div class="tt-row"><span class="tt-key">输入 / 缓存 / 输出</span><span class="tt-val">${fmtCompact(day.inputTokens)} / ${fmtCompact(day.cacheReadTokens)} / ${fmtCompact(day.outputTokens)}</span></div>
      <div class="tt-row"><span class="tt-key">计费归属</span><span class="tt-val" style="color:var(--byok);">自接 API（不计订阅）</span></div>
    `;
    tt.classList.remove('hidden');
    positionTooltip(event);
    return;
  }

  const isAllSplit = isSplit && Boolean(state.dashboard?.settings?.pools);
  let topRowsHtml;
  if (isAllSplit) {
    const gemWkLimit = safeNum(state.dashboard.settings.pools.gemini?.weeklyLimitQu, 100);
    const othWkLimit = safeNum(state.dashboard.settings.pools.other?.weeklyLimitQu, 40);
    const gQu = safeNum(day.geminiQu, 0);
    const oQu = safeNum(day.otherQu, 0);
    const bQu = safeNum(day.byokQu, 0);
    const gPct = gemWkLimit > 0 ? (gQu / gemWkLimit) * 100 : 0;
    const oPct = othWkLimit > 0 ? (oQu / othWkLimit) * 100 : 0;
    const byokRow = bQu > 0
      ? `<div class="tt-row"><span class="tt-key">自接 API (不计订阅)</span><span class="tt-val" style="color:var(--byok);">${fmtQu(bQu)} QU</span></div>`
      : '';
    topRowsHtml = `
      <div class="tt-row"><span class="tt-key">Gemini 周占比</span><span class="tt-val">${fmtPct(gPct)}</span></div>
      <div class="tt-row"><span class="tt-key">官方第三方 周占比</span><span class="tt-val">${fmtPct(oPct)}</span></div>
      <div class="tt-row"><span class="tt-key">最高池 5h 峰值</span><span class="tt-val">${fmtPct(day.peakFiveHourPct)}</span></div>
      ${byokRow}
    `;
  } else {
    topRowsHtml = `
      <div class="tt-row"><span class="tt-key">周额度占比</span><span class="tt-val">${fmtPct(day.weeklyPct)}</span></div>
      <div class="tt-row"><span class="tt-key">5h 额度占比</span><span class="tt-val">${fmtPct(day.fiveHourPct)}</span></div>
      <div class="tt-row"><span class="tt-key">当日 5h 峰值</span><span class="tt-val">${fmtPct(day.peakFiveHourPct)}</span></div>
    `;
  }
  tt.innerHTML = `
    <div class="tt-date">
      <span>${escapeHtml(day.date)}</span>
      <span style="color:var(--text-tertiary);font-weight:500;">${escapeHtml(wd)}</span>
    </div>
    ${topRowsHtml}
    <div class="tt-divider"></div>
    <div class="tt-row"><span class="tt-key">加权 QU</span><span class="tt-val">${fmtQu(day.qu)}</span></div>
    <div class="tt-row"><span class="tt-key">调用步数</span><span class="tt-val">${fmtInt(day.steps)}</span></div>
    <div class="tt-row"><span class="tt-key">输入 / 缓存 / 输出</span><span class="tt-val">${fmtCompact(day.inputTokens)} / ${fmtCompact(day.cacheReadTokens)} / ${fmtCompact(day.outputTokens)}</span></div>
  `;
  tt.classList.remove('hidden');
  positionTooltip(event);
}

function showSimpleTooltip(event, title, rows) {
  const tt = $('tooltip');
  const rowsHtml = rows.map(([k, v]) => `<div class="tt-row"><span class="tt-key">${escapeHtml(k)}</span><span class="tt-val">${escapeHtml(v)}</span></div>`).join('');
  tt.innerHTML = `<div class="tt-date"><span>${escapeHtml(title)}</span></div>${rowsHtml}`;
  tt.classList.remove('hidden');
  positionTooltip(event);
}

function positionTooltip(event) {
  const tt = $('tooltip');
  if (tt.classList.contains('hidden')) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rect = tt.getBoundingClientRect();
  const margin = 10;

  let clientX = event.clientX;
  let clientY = event.clientY;
  if (clientX == null || clientY == null) {
    const targetRect = event.currentTarget?.getBoundingClientRect?.();
    if (targetRect) {
      clientX = targetRect.left + targetRect.width / 2;
      clientY = targetRect.top;
    } else {
      return;
    }
  }

  let left = clientX + 12;
  let top = clientY + 14;

  if (left + rect.width + margin > vw) {
    left = clientX - rect.width - 12;
  }
  if (left < margin) left = margin;

  if (top + rect.height + margin > vh) {
    top = clientY - rect.height - 12;
  }
  if (top < margin) top = margin;

  tt.style.left = `${left}px`;
  tt.style.top = `${top}px`;
}

function hideTooltip() {
  $('tooltip').classList.add('hidden');
}

// ---------------- Day Inspector ----------------
async function openDayInspector(date) {
  state.selectedDate = date;
  document.querySelectorAll('.hm-cell[data-date]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.date === date);
  });

  const panel = $('day-inspector');
  panel.classList.remove('hidden');
  $('inspector-title').textContent = `${date} ${getWeekdayFromDate(date)} 明细`;
  $('inspector-sub').textContent = '正在读取当日小时分布与对话...';
  $('inspector-tz').textContent = state.dashboard?.timezone || '';

  // Preview mode fallback using heatmap day data
  if (state.previewMode || !state.connected) {
    const previewDetail = window.__PREVIEW_DAY_DETAILS__?.[date];
    if (previewDetail) {
      renderDayInspector(previewDetail);
    } else {
      const day = state.dashboard?.heatmap?.days?.find((d) => d.date === date);
      if (day) {
        renderDayInspector({
          date,
          weekday: getWeekdayFromDate(date),
          pool: state.selectedPool,
          model: state.selectedModel,
          totals: { ...day },
          hours: Array.from({ length: 24 }, (_, hour) => ({
            hour,
            label: `${String(hour).padStart(2, '0')}:00`,
            qu: 0,
            fiveHourPct: state.selectedPool === 'byok' ? null : 0,
            weeklyPct: state.selectedPool === 'byok' ? null : 0,
            steps: 0,
            totalTokens: 0,
          })),
          models: [],
          conversations: [],
        });
      }
    }
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }

  state.dayDetailLoading = true;
  try {
    const res = await app.callServerTool({
      name: 'app_get_day_detail',
      arguments: {
        date,
        pool: state.selectedPool !== 'all' ? state.selectedPool : undefined,
        model: state.selectedModel !== 'all' ? state.selectedModel : undefined,
        timezone: state.dashboard?.timezone || undefined,
      },
    });
    const unwrapped = unwrapToolResult(res);
    if (unwrapped?.dayDetail) {
      state.dayDetail = unwrapped.dayDetail;
      if (state.selectedDate === date) {
        renderDayInspector(unwrapped.dayDetail);
      }
    } else {
      $('inspector-sub').textContent = '未获取到该日期的明细数据';
    }
  } catch (err) {
    $('inspector-sub').textContent = `加载失败：${err?.message || err}`;
  } finally {
    state.dayDetailLoading = false;
  }
}

function renderDayInspector(detail) {
  const t = detail.totals || {};
  const isByokDetail = detail.pool === 'byok'
    || getActivePoolContext(state.dashboard).isByokMode
    || (t.weeklyPct == null && t.fiveHourPct == null);
  const isAllSplit = !isByokDetail && detail.pool === 'all' && t.geminiWeeklyPct != null;
  $('inspector-title').textContent = `${detail.date} ${detail.weekday || getWeekdayFromDate(detail.date)} 明细`;
  $('inspector-sub').textContent = isByokDetail
    ? `自接 API（不计订阅） · 共 ${fmtInt(t.steps)} 步 · ${fmtCompact(t.totalTokens)} Tokens · 参考 ${fmtQu(t.qu)} QU`
    : isAllSplit
      ? `共 ${fmtInt(t.steps)} 步 · ${fmtCompact(t.totalTokens)} Tokens · ${fmtQu(t.qu)} QU · Gemini 周 ${fmtPct(t.geminiWeeklyPct)} · 官方第三方 周 ${fmtPct(t.otherWeeklyPct)}`
      : `共 ${fmtInt(t.steps)} 步 · ${fmtCompact(t.totalTokens)} Tokens · ${fmtQu(t.qu)} QU`;

  if (isByokDetail) {
    $('inspector-stats').innerHTML = `
      <div class="insp-stat"><div class="insp-stat-label">总 Tokens</div><div class="insp-stat-value" style="color:var(--byok);">${fmtCompact(t.totalTokens)}</div></div>
      <div class="insp-stat"><div class="insp-stat-label">调用步数</div><div class="insp-stat-value">${fmtInt(t.steps)}</div></div>
      <div class="insp-stat"><div class="insp-stat-label">参考 QU</div><div class="insp-stat-value">${fmtQu(t.qu)}</div></div>
      <div class="insp-stat"><div class="insp-stat-label">输入 / 缓存 / 输出</div><div class="insp-stat-value" style="font-size:11.5px;">${fmtCompact(t.inputTokens)} / ${fmtCompact(t.cacheReadTokens)} / ${fmtCompact(t.outputTokens)}</div></div>
    `;
  } else {
    $('inspector-stats').innerHTML = `
      <div class="insp-stat"><div class="insp-stat-label">${isAllSplit ? '最高池周 %' : '周额度 %'}</div><div class="insp-stat-value">${fmtPct(t.weeklyPct)}</div></div>
      <div class="insp-stat"><div class="insp-stat-label">${isAllSplit ? '最高池 5h %' : '5h 额度 %'}</div><div class="insp-stat-value">${fmtPct(t.fiveHourPct)}</div></div>
      <div class="insp-stat"><div class="insp-stat-label">${isAllSplit ? '最高池 5h 峰值 %' : '5h 峰值 %'}</div><div class="insp-stat-value">${fmtPct(t.peakFiveHourPct)}</div></div>
      <div class="insp-stat"><div class="insp-stat-label">输入 / 缓存 / 输出</div><div class="insp-stat-value" style="font-size:11.5px;">${fmtCompact(t.inputTokens)} / ${fmtCompact(t.cacheReadTokens)} / ${fmtCompact(t.outputTokens)}</div></div>
    `;
  }

  // 24-hour bars
  const hours = Array.isArray(detail.hours) ? detail.hours : [];
  const hoursHost = $('inspector-hours');
  const useTokensHours = isByokDetail && hours.some((h) => safeNum(h.totalTokens, 0) > 0);
  const maxVal = Math.max(
    ...hours.map((h) => (useTokensHours ? safeNum(h.totalTokens, 0) : safeNum(h.qu, 0))),
    1
  );
  hoursHost.innerHTML = hours.map((h, i) => {
    const val = useTokensHours ? safeNum(h.totalTokens, 0) : safeNum(h.qu, 0);
    const barH = val > 0 ? Math.max(8, Math.round((val / maxVal) * 100)) : 4;
    const label = (h.hour % 3 === 0) ? String(h.hour).padStart(2, '0') : '';
    const barCls = val > 0 ? (isByokDetail ? 'is-byok' : 'active') : '';
    return `
      <div class="hr-col" data-hr-idx="${i}">
        <div class="hr-bar-wrap"><div class="hr-bar ${barCls}" style="height:${barH}%"></div></div>
        <span class="hr-label">${label}</span>
      </div>
    `;
  }).join('');

  hoursHost.querySelectorAll('.hr-col').forEach((el) => {
    const h = hours[Number(el.dataset.hrIdx)];
    el.addEventListener('pointerenter', (e) => {
      const title = `${detail.date} ${h.label || `${String(h.hour).padStart(2, '0')}:00`}`;
      if (isByokDetail) {
        showSimpleTooltip(e, title, [
          ['Tokens', fmtCompact(h.totalTokens)],
          ['参考 QU', fmtQu(h.qu)],
          ['调用步数', fmtInt(h.steps)],
        ]);
      } else {
        showSimpleTooltip(e, title, [
          ['5h 额度占比', fmtPct(h.fiveHourPct)],
          ['周额度占比', fmtPct(h.weeklyPct)],
          ['加权 QU', fmtQu(h.qu)],
          ['调用步数', fmtInt(h.steps)],
          ['Tokens', fmtCompact(h.totalTokens)],
        ]);
      }
    });
    el.addEventListener('pointermove', positionTooltip);
    el.addEventListener('pointerleave', hideTooltip);
  });

  // Models for that day
  const mHost = $('inspector-models');
  const models = Array.isArray(detail.models) ? detail.models : [];
  if (models.length === 0) {
    mHost.innerHTML = '<div class="empty-state">当日无模型记录</div>';
  } else {
    mHost.innerHTML = models.map((m) => {
      const isByokM = isByokDetail || m.pool === 'byok' || m.weeklyPct == null;
      const rightLabel = isByokDetail
        ? `<span class="model-share is-byok">${fmtCompact(m.totalTokens)} Tok</span>`
        : `<span class="model-share">${fmtPct(m.sharePct)}</span>`;
      return `
        <div class="model-row">
          <div class="model-row-top">
            <span class="model-name">
              <span class="model-name-text">${escapeHtml(m.label || m.id)}</span>
              ${renderPoolPillButton(m)}
            </span>
            ${rightLabel}
          </div>
          <div class="model-row-meta">
            <span>${isByokM ? '参考 ' : ''}${fmtQu(m.qu)} QU</span>
            <span>${fmtInt(m.steps)} 步</span>
            <span>${fmtCompact(m.totalTokens)} Tokens</span>
            ${isByokM ? '<span>不计订阅</span>' : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  // Conversations for that day
  const cHost = $('inspector-convos');
  const convos = Array.isArray(detail.conversations) ? detail.conversations : [];
  if (convos.length === 0) {
    cHost.innerHTML = '<div class="empty-state">当日无对话明细</div>';
  } else {
    cHost.innerHTML = convos.slice(0, 8).map((c) => {
      const title = (c.title && c.title.trim()) ? c.title.trim() : `对话 ${String(c.id || '').slice(0, 8)}`;
      const isByokC = isByokDetail || c.pool === 'byok' || (c.weeklyPct == null && c.fiveHourPct == null);
      const subBadge = safeNum(c.subagentCount, 0) > 0
        ? `<span class="badge-subagent">含 ${fmtInt(c.subagentCount)} 子任务</span>`
        : '';
      const poolTag = detail.pool === 'all' && c.pool
        ? c.pool === 'byok'
          ? '<span class="model-pool-tag is-byok">自接 API</span>'
          : c.pool === 'other'
            ? '<span class="model-pool-tag is-other">官方第三方</span>'
            : c.pool === 'mixed'
              ? '<span class="model-pool-tag is-mixed">多池</span>'
              : '<span class="model-pool-tag is-gemini">Gemini</span>'
        : '';
      const rightPct = isByokC
        ? `<span class="convo-pct is-byok">${fmtCompact(c.totalTokens)} Tok</span>`
        : `<span class="convo-pct">${fmtPct(c.weeklyPct)} 周</span>`;
      return `
        <div class="convo-row" style="cursor:default;">
          <div class="convo-top">
            <span class="convo-title">${escapeHtml(title)}${poolTag}</span>
            ${rightPct}
          </div>
          <div class="convo-meta">
            <span>${fmtInt(c.steps)} 步</span>
            <span>·</span>
            <span>${fmtCompact(c.totalTokens)} Tokens</span>
            <span>·</span>
            <span>${isByokC ? '参考 ' : ''}${fmtQu(c.qu)} QU</span>
            ${subBadge}
          </div>
        </div>
      `;
    }).join('');
  }
}

function closeDayInspector() {
  state.selectedDate = null;
  state.dayDetail = null;
  $('day-inspector').classList.add('hidden');
  document.querySelectorAll('.hm-cell.is-selected').forEach((el) => el.classList.remove('is-selected'));
}

// ---------------- Model Pool Reclassification Popover ----------------
function closePoolPopover() {
  state.popoverModelId = null;
  const pop = $('pool-popover');
  if (pop) {
    pop.classList.add('hidden');
    pop.innerHTML = '';
  }
}

function openPoolPopover(triggerBtn, modelId) {
  const pop = $('pool-popover');
  if (!pop || !modelId || state.busy) return;
  if (state.popoverModelId === modelId && !pop.classList.contains('hidden')) {
    closePoolPopover();
    return;
  }

  hideTooltip();
  const meta = findModelMeta(modelId) || { id: modelId, label: modelId, pool: 'other', autoPool: 'other' };
  const currentPool = meta.pool || 'gemini';
  const explicitOverride = getExistingModelOverride(modelId);
  const hasModelOverride = explicitOverride != null;
  const overridden = Boolean(hasModelOverride || meta.overridden);
  const autoPool = meta.autoPool || currentPool;
  const label = meta.label || modelId;

  const options = [
    { target: 'gemini', dot: 'is-gemini', label: 'Gemini 订阅池' },
    { target: 'other', dot: 'is-other', label: '官方第三方池' },
    { target: 'byok', dot: 'is-byok', label: '自接 API / BYOK（不计订阅）' },
    { target: 'ignored', dot: 'is-ignored', label: '忽略此模型' },
  ];

  const resetHtml = hasModelOverride
    ? `
      <div class="popover-divider"></div>
      <button type="button" class="popover-item popover-item-reset" role="menuitem" data-popover-target="__auto__">
        <span class="popover-item-left">↺ 恢复自动识别（${escapeHtml(getPoolShortLabel(autoPool))}）</span>
      </button>
    `
    : '';

  pop.innerHTML = `
    <div class="popover-head">
      <div class="popover-model-title">${escapeHtml(label)}</div>
      <div class="popover-model-id" title="${escapeHtml(modelId)}">${escapeHtml(modelId)}</div>
    </div>
    ${options.map((opt) => {
      const isCur = currentPool === opt.target;
      return `
        <button type="button" class="popover-item${isCur ? ' is-current' : ''}" role="menuitem" data-popover-target="${opt.target}">
          <span class="popover-item-left">
            <span class="pool-dot ${opt.dot}" aria-hidden="true"></span>
            <span>${escapeHtml(opt.label)}</span>
          </span>
          ${isCur ? '<span class="popover-check" aria-hidden="true">✓</span>' : ''}
        </button>
      `;
    }).join('')}
    ${resetHtml}
  `;

  state.popoverModelId = modelId;
  pop.classList.remove('hidden');

  // Position within viewport bounds
  const btnRect = triggerBtn.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const margin = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = btnRect.left;
  if (left + popRect.width + margin > vw) {
    left = Math.max(margin, vw - popRect.width - margin);
  }
  if (left < margin) left = margin;

  let top = btnRect.bottom + 5;
  if (top + popRect.height + margin > vh) {
    top = btnRect.top - popRect.height - 5;
  }
  if (top < margin) top = margin;

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  pop.querySelectorAll('[data-popover-target]').forEach((itemBtn) => {
    itemBtn.addEventListener('click', () => {
      const raw = itemBtn.dataset.popoverTarget;
      const target = raw === '__auto__' ? null : raw;
      const prevOverride = getExistingModelOverride(modelId);
      closePoolPopover();
      if (target !== null && target === currentPool && hasModelOverride) return;
      if (target === null && !hasModelOverride) return;
      reclassifyModel(modelId, label, target, prevOverride, { isUndo: false, autoPool });
    });
  });
}

async function reclassifyModel(modelId, modelLabel, targetPool, prevOverride, opts = {}) {
  if (state.previewMode || !state.connected) {
    setBanner('预览模式下无法保存模型归属，请在 Antigravity 中运行。', 'warn');
    return;
  }
  if (state.busy) return;

  setBusy(true);
  setBanner(`正在更新「${modelLabel}」的归属...`, 'info');
  try {
    const res = await app.callServerTool({
      name: 'app_save_settings',
      arguments: {
        viewPool: state.selectedPool,
        modelOverrides: { [modelId]: targetPool },
        timezone: state.dashboard?.timezone || undefined,
      },
    });
    const unwrapped = unwrapToolResult(res);
    if (!unwrapped?.dashboard) {
      setBanner('保存模型归属失败：服务端返回格式异常。', 'error');
      return;
    }

    state.dashboard = unwrapped.dashboard;
    renderAll();

    // If user was viewing BYOK and just removed the last BYOK model/override, switch cleanly to 'all'
    if (state.selectedPool === 'byok' && !unwrapped.dashboard.routingMeta?.hasByokActivity) {
      await callRefresh({ pool: 'all', model: 'all', forceRescan: false, silentBanner: true });
    } else if (state.selectedDate) {
      openDayInspector(state.selectedDate);
    }

    const destLabel = targetPool == null
      ? (() => {
          const restored = findModelMeta(modelId);
          const actualPool = restored?.pool || opts.autoPool || 'other';
          const reason = restored?.overridden
            ? `（${formatMatchSource(restored.matchSource)}）`
            : '（自动识别）';
          return `${getPoolFullLabel(actualPool)}${reason}`;
        })()
      : getPoolFullLabel(targetPool);

    if (opts.isUndo) {
      setBanner(`已撤销，恢复「${modelLabel}」为「${destLabel}」。`, 'ok');
    } else {
      setBanner(
        `已将「${modelLabel}」归入「${destLabel}」`,
        'ok',
        {
          label: '撤销',
          onClick: () => reclassifyModel(modelId, modelLabel, prevOverride ?? null, targetPool, { isUndo: true, autoPool: opts.autoPool }),
        }
      );
    }
  } catch (err) {
    setBanner(`更新模型归属失败：${err?.message || err}`, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleDismissUnreviewed(modelIds) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) return;
  if (state.previewMode || !state.connected) {
    setBanner('预览模式下无法保存提醒设置。', 'warn');
    return;
  }
  if (state.busy) return;

  setBusy(true);
  try {
    const res = await app.callServerTool({
      name: 'app_save_settings',
      arguments: {
        viewPool: state.selectedPool,
        dismissReviewModels: modelIds,
        timezone: state.dashboard?.timezone || undefined,
      },
    });
    const unwrapped = unwrapToolResult(res);
    if (unwrapped?.dashboard) {
      state.dashboard = unwrapped.dashboard;
      renderAll();
      setBanner('已忽略当前未识别模型提醒（随时可在设置中修改归属）。', 'ok');
    }
  } catch (err) {
    setBanner(`忽略提醒失败：${err?.message || err}`, 'error');
  } finally {
    setBusy(false);
  }
}

// ---------------- Modal / Calibration & Routing ----------------
function getPoolLimitSettings(settings, poolId) {
  const poolObj = settings?.pools?.[poolId];
  if (poolObj) {
    return {
      fiveHourLimitQu: poolObj.fiveHourLimitQu,
      weeklyLimitQu: poolObj.weeklyLimitQu,
    };
  }
  if (poolId === 'other') {
    return {
      fiveHourLimitQu: settings?.otherFiveHourLimitQu ?? 10,
      weeklyLimitQu: settings?.otherWeeklyLimitQu ?? 40,
    };
  }
  return {
    fiveHourLimitQu: settings?.fiveHourLimitQu ?? 25,
    weeklyLimitQu: settings?.weeklyLimitQu ?? 100,
  };
}

function switchModalTab(tab) {
  const next = tab === 'routing' ? 'routing' : 'quota';
  state.modalTab = next;
  document.querySelectorAll('.modal-tab[data-modal-tab]').forEach((btn) => {
    const active = btn.dataset.modalTab === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('modal-pane-quota')?.classList.toggle('hidden', next !== 'quota');
  $('modal-pane-routing')?.classList.toggle('hidden', next !== 'routing');
}

function detectAppliedRoutingPreset(routing) {
  const rules = Array.isArray(routing?.rules) ? routing.rules : [];
  if (rules.some((r) => r && r.enabled !== false && r.id === 'preset-all-byok')) {
    return 'all_byok';
  }
  if (rules.some((r) => r && r.enabled !== false && String(r.id || '').startsWith('preset-team-'))) {
    return 'team_enterprise';
  }
  return 'consumer';
}

function syncRoutingPresetUi() {
  const applied = detectAppliedRoutingPreset(state.dashboard?.settings?.poolRouting);
  document.querySelectorAll('.routing-preset-btn[data-routing-preset]').forEach((btn) => {
    const p = btn.dataset.routingPreset;
    btn.classList.toggle('active', p === state.pendingRoutingPreset);
    btn.classList.toggle('is-applied', !state.pendingRoutingPreset && p === applied);
  });
  const hint = $('routing-preset-hint');
  if (hint) {
    if (state.pendingRoutingPreset) {
      hint.textContent = `已选场景预设「${ROUTING_PRESET_LABELS[state.pendingRoutingPreset] || state.pendingRoutingPreset}」，点击底部「保存设置」后生效（再次点击可取消）。`;
    } else {
      hint.textContent = `当前预设：${ROUTING_PRESET_LABELS[applied] || applied}。选择新预设后点击底部「保存设置」即可批量更新路由规则。`;
    }
  }
}

function renderModalRoutingTab(data) {
  const s = data?.settings || {};
  const routing = s.poolRouting || {};
  const meta = data?.routingMeta || {};
  const unknownDefault = routing.unknownDefault === 'byok' ? 'byok' : 'other';
  const dirDefaults = routing.dirDefaults && typeof routing.dirDefaults === 'object' ? routing.dirDefaults : {};

  state.pendingRoutingPreset = null;
  unknownDefaultDirty = false;
  syncRoutingPresetUi();

  if ($('cfg-unknown-default')) {
    $('cfg-unknown-default').value = unknownDefault;
  }

  const unreviewedCount = Array.isArray(meta.unreviewedModels) ? meta.unreviewedModels.length : 0;
  const tabBadge = $('modal-tab-routing-badge');
  if (tabBadge) {
    if (unreviewedCount > 0) {
      tabBadge.textContent = String(unreviewedCount);
      tabBadge.classList.remove('hidden');
    } else {
      tabBadge.textContent = '';
      tabBadge.classList.add('hidden');
    }
  }

  // Detected directories routing list
  const dirHost = $('cfg-dir-routing-list');
  const detectedDirs = Array.isArray(meta.detectedDirs) ? meta.detectedDirs : [];
  const initialDirs = {};
  if (dirHost) {
    if (detectedDirs.length === 0) {
      dirHost.innerHTML = '<div class="routing-empty">暂未检测到本地 Antigravity 日志目录</div>';
    } else {
      dirHost.innerHTML = detectedDirs.map((d) => {
        const tag = String(d.tag || '');
        const curVal = dirDefaults[tag] || d.effectiveDefault || 'auto';
        initialDirs[tag] = curVal;
        return `
          <div class="routing-row">
            <div class="routing-row-info">
              <div class="routing-row-title">
                <span class="routing-row-title-text">${escapeHtml(tag)}</span>
              </div>
              <div class="routing-row-sub tabular">${fmtInt(d.fileCount)} 日志 · ${fmtCompact(d.eventCount)} 步</div>
            </div>
            <select class="select-input select-sm routing-select" data-dir-tag="${escapeHtml(tag)}" aria-label="${escapeHtml(tag)} 目录路由">
              <option value="auto"${curVal === 'auto' ? ' selected' : ''}>自动识别 (auto)</option>
              <option value="byok"${curVal === 'byok' ? ' selected' : ''}>全部归为自接 API</option>
              <option value="gemini"${curVal === 'gemini' ? ' selected' : ''}>Gemini 订阅池</option>
              <option value="other"${curVal === 'other' ? ' selected' : ''}>官方第三方池</option>
              <option value="ignored"${curVal === 'ignored' ? ' selected' : ''}>忽略此目录</option>
            </select>
          </div>
        `;
      }).join('');
    }
  }

  // All discovered models routing list (including ignored models)
  const modelHost = $('cfg-model-routing-list');
  const allModels = Array.isArray(meta.allModels)
    ? meta.allModels
    : (Array.isArray(data?.models) ? data.models : []);
  const ignoredModelsCount = allModels.filter((m) => m && m.pool === 'ignored').length;
  const ignoredSteps = safeNum(meta.ignoredCount, 0);
  if ($('cfg-model-routing-meta')) {
    $('cfg-model-routing-meta').textContent = ignoredModelsCount > 0 || ignoredSteps > 0
      ? `共 ${fmtInt(allModels.length)} 个模型 · 忽略 ${fmtInt(ignoredModelsCount)} 模型 / ${fmtCompact(ignoredSteps)} 步`
      : `共 ${fmtInt(allModels.length)} 个已发现模型`;
  }

  const initialModelOverrides = {};
  if (modelHost) {
    if (allModels.length === 0) {
      modelHost.innerHTML = '<div class="routing-empty">暂无已发现的模型记录</div>';
    } else {
      modelHost.innerHTML = allModels.map((m) => {
        const id = String(m.id || '');
        const label = m.label || id;
        const autoPool = m.autoPool || m.pool || 'other';
        const explicit = getExistingModelOverride(id);
        const curVal = explicit || '';
        initialModelOverrides[id] = curVal;
        const reviewBadge = m.needsReview && !curVal
          ? '<span class="pool-review-badge">待核对</span>'
          : '';
        const srcText = formatMatchSource(m.matchSource);
        const idCode = label !== id ? `<code>${escapeHtml(id)}</code> · ` : '';
        const sourceDetail = m.overridden || curVal
          ? `当前: ${escapeHtml(getPoolShortLabel(m.pool))} (${escapeHtml(srcText)}) · 自动: ${escapeHtml(getPoolShortLabel(autoPool))}`
          : `自动: ${escapeHtml(getPoolShortLabel(autoPool))} (${escapeHtml(srcText)})`;
        return `
          <div class="routing-row">
            <div class="routing-row-info">
              <div class="routing-row-title">
                <span class="routing-row-title-text" title="${escapeHtml(id)}">${escapeHtml(label)}</span>
                ${reviewBadge}
              </div>
              <div class="routing-row-sub tabular">
                ${idCode}${sourceDetail} · ${fmtCompact(m.totalTokens)} Tok
              </div>
            </div>
            <select class="select-input select-sm routing-select" data-model-override="${escapeHtml(id)}" aria-label="${escapeHtml(label)} 归属">
              <option value=""${curVal === '' ? ' selected' : ''}>自动 (${escapeHtml(getPoolShortLabel(autoPool))})</option>
              <option value="gemini"${curVal === 'gemini' ? ' selected' : ''}>Gemini 订阅池</option>
              <option value="other"${curVal === 'other' ? ' selected' : ''}>官方第三方池</option>
              <option value="byok"${curVal === 'byok' ? ' selected' : ''}>自接 API / BYOK</option>
              <option value="ignored"${curVal === 'ignored' ? ' selected' : ''}>忽略此模型</option>
            </select>
          </div>
        `;
      }).join('');
    }
  }

  return {
    unknownDefault,
    dirDefaults: initialDirs,
    modelOverrides: initialModelOverrides,
  };
}

function openSettingsModal(initialTab = 'quota') {
  closePoolPopover();
  const s = state.dashboard?.settings || {};
  const preset = s.planPreset === 'ultra' ? 'ultra5x' : (s.planPreset || 'pro');
  const calPool = state.selectedPool === 'other' ? 'other' : 'gemini';
  const poolLimits = getPoolLimitSettings(s, calPool);
  const limFh = poolLimits.fiveHourLimitQu != null ? Number(Number(poolLimits.fiveHourLimitQu).toFixed(2)) : '';
  const limWk = poolLimits.weeklyLimitQu != null ? Number(Number(poolLimits.weeklyLimitQu).toFixed(2)) : '';
  const wkMode = s.weeklyMode === 'fixedWeekly' ? 'fixedWeekly' : 'rolling7d';
  const resetDay = String(s.weeklyResetDay ?? 1);
  const resetHour = String(s.weeklyResetHour ?? 0);

  const routingSnapshot = renderModalRoutingTab(state.dashboard);

  modalInitial = {
    planPreset: preset,
    calPool,
    fiveHourLimitQu: String(limFh),
    weeklyLimitQu: String(limWk),
    weeklyMode: wkMode,
    weeklyResetDay: resetDay,
    weeklyResetHour: resetHour,
    unknownDefault: routingSnapshot.unknownDefault,
    dirDefaults: routingSnapshot.dirDefaults,
    modelOverrides: routingSnapshot.modelOverrides,
  };
  manualLimitDirtyFh = false;
  manualLimitDirtyWk = false;
  unknownDefaultDirty = false;

  $('cfg-preset').value = preset;
  $('cfg-cal-pool').value = calPool;
  $('cfg-obs-fh').value = '';
  $('cfg-obs-wk').value = '';
  $('cfg-limit-fh').value = limFh;
  $('cfg-limit-wk').value = limWk;
  $('cfg-wk-mode').value = wkMode;
  $('cfg-reset-day').value = resetDay;
  $('cfg-reset-hour').value = resetHour;
  syncWeeklyModeFields();
  switchModalTab(initialTab);
  setModalFeedback('');
  $('modal-backdrop').classList.remove('hidden');
}

function closeSettingsModal() {
  $('modal-backdrop').classList.add('hidden');
}

function syncWeeklyModeFields() {
  const isFixed = $('cfg-wk-mode').value === 'fixedWeekly';
  $('group-reset-day').style.opacity = isFixed ? '1' : '0.45';
  $('group-reset-hour').style.opacity = isFixed ? '1' : '0.45';
  $('cfg-reset-day').disabled = !isFixed;
  $('cfg-reset-hour').disabled = !isFixed;
}

function setModalFeedback(msg, kind = 'ok', warnings = []) {
  const el = $('modal-feedback');
  if (!msg && (!warnings || warnings.length === 0)) {
    el.className = 'modal-feedback hidden';
    el.innerHTML = '';
    return;
  }
  const hasWarn = Array.isArray(warnings) && warnings.length > 0;
  const cls = kind === 'error' ? 'is-error' : hasWarn ? 'is-warn' : 'is-ok';
  const warnHtml = hasWarn
    ? `<div style="margin-top:4px;">${warnings.map((w) => `<div>⚠ ${escapeHtml(w)}</div>`).join('')}</div>`
    : '';
  el.className = `modal-feedback ${cls}`;
  el.innerHTML = `<div>${escapeHtml(msg)}</div>${warnHtml}`;
}

function switchPool(pool) {
  const nextPool = pool === 'gemini' || pool === 'other' || pool === 'byok' ? pool : 'all';
  if (state.busy || nextPool === state.selectedPool) return;
  callRefresh({ pool: nextPool, model: 'all', forceRescan: false });
}

// ---------------- Server Actions ----------------
async function callRefresh({ pool, model, forceRescan = false, silentBanner = false } = {}) {
  if (state.previewMode || !state.connected) {
    setBanner('当前为本地预览模式，刷新需要连接到 Antigravity MCP 服务。', 'warn');
    return;
  }
  const wasBusy = state.busy;
  if (!wasBusy) setBusy(true);
  if (!silentBanner) {
    setBanner(forceRescan ? '正在全量重扫本地日志...' : '正在刷新用量数据...', 'info');
  }
  try {
    const targetPool = pool !== undefined ? pool : state.selectedPool;
    const targetModel = model !== undefined ? model : state.selectedModel;
    const args = {
      pool: targetPool !== 'all' ? targetPool : undefined,
      model: targetModel !== 'all' ? targetModel : undefined,
      timezone: state.dashboard?.timezone || undefined,
      forceRescan: Boolean(forceRescan),
    };
    const res = await app.callServerTool({
      name: 'app_refresh_usage',
      arguments: args,
    });
    const unwrapped = unwrapToolResult(res);
    if (unwrapped?.dashboard) {
      state.dashboard = unwrapped.dashboard;
      renderAll();
      if (!silentBanner) setBanner('');
      if (state.selectedDate) {
        openDayInspector(state.selectedDate);
      }
    } else if (!silentBanner) {
      setBanner('刷新返回格式异常，请重试。', 'error');
    }
  } catch (err) {
    if (!silentBanner) setBanner(`刷新失败：${err?.message || err}`, 'error');
  } finally {
    if (!wasBusy) setBusy(false);
  }
}

async function handleSaveSettings(event) {
  event.preventDefault();
  if (state.previewMode || !state.connected) {
    setModalFeedback('预览模式下无法保存设置到服务端。', 'warn');
    return;
  }

  const preset = $('cfg-preset').value;
  const calPool = $('cfg-cal-pool').value === 'other' ? 'other' : 'gemini';
  const wkModeVal = $('cfg-wk-mode').value;
  const resetDayVal = String($('cfg-reset-day').value);
  const resetHourVal = String($('cfg-reset-hour').value);
  const payload = {
    pool: calPool,
    viewPool: state.selectedPool,
    timezone: state.dashboard?.timezone || undefined,
  };
  if (!modalInitial || wkModeVal !== modalInitial.weeklyMode) {
    payload.weeklyMode = wkModeVal;
  }
  if (!modalInitial || resetDayVal !== modalInitial.weeklyResetDay) {
    payload.weeklyResetDay = Number(resetDayVal);
  }
  if (!modalInitial || resetHourVal !== modalInitial.weeklyResetHour) {
    payload.weeklyResetHour = Number(resetHourVal);
  }
  const obsFh = $('cfg-obs-fh').value.trim();
  const obsWk = $('cfg-obs-wk').value.trim();
  const limFh = $('cfg-limit-fh').value.trim();
  const limWk = $('cfg-limit-wk').value.trim();

  // Tab 1: unchanged dirty-flag logic
  if (!modalInitial || preset !== modalInitial.planPreset) {
    payload.planPreset = preset;
  }
  if (manualLimitDirtyFh && limFh !== '' && Number(limFh) > 0) {
    payload.fiveHourLimitQu = Number(limFh);
  }
  if (manualLimitDirtyWk && limWk !== '' && Number(limWk) > 0) {
    payload.weeklyLimitQu = Number(limWk);
  }
  if (obsFh !== '') payload.observedFiveHourRemainingPct = Number(obsFh);
  if (obsWk !== '') payload.observedWeeklyRemainingPct = Number(obsWk);

  // Tab 2: routing preset, unknownDefault, dirDefaults, modelOverrides
  if (state.pendingRoutingPreset) {
    payload.routingPreset = state.pendingRoutingPreset;
  }
  const unknownVal = $('cfg-unknown-default')?.value;
  if (unknownVal && (!modalInitial || unknownDefaultDirty)) {
    payload.unknownDefault = unknownVal;
  }

  const changedDirs = {};
  document.querySelectorAll('#cfg-dir-routing-list select[data-dir-tag]').forEach((sel) => {
    const tag = sel.dataset.dirTag;
    const val = sel.value || 'auto';
    const initVal = modalInitial?.dirDefaults?.[tag] ?? 'auto';
    if (val !== initVal) {
      changedDirs[tag] = val === 'auto' ? null : val;
    }
  });
  if (Object.keys(changedDirs).length > 0) {
    payload.dirDefaults = changedDirs;
  }

  const changedModels = {};
  document.querySelectorAll('#cfg-model-routing-list select[data-model-override]').forEach((sel) => {
    const id = sel.dataset.modelOverride;
    const val = sel.value || '';
    const initVal = modalInitial?.modelOverrides?.[id] ?? '';
    if (val !== initVal) {
      changedModels[id] = val === '' ? null : val;
    }
  });
  if (Object.keys(changedModels).length > 0) {
    payload.modelOverrides = changedModels;
  }

  setBusy(true);
  setModalFeedback('正在保存并重新计算...', 'ok');
  try {
    const res = await app.callServerTool({
      name: 'app_save_settings',
      arguments: payload,
    });
    const unwrapped = unwrapToolResult(res);
    if (unwrapped?.dashboard) {
      state.dashboard = unwrapped.dashboard;
      renderAll();
      if (state.selectedPool === 'byok' && !unwrapped.dashboard.routingMeta?.hasByokActivity) {
        await callRefresh({ pool: 'all', model: 'all', forceRescan: false, silentBanner: true });
      } else if (state.selectedDate) {
        openDayInspector(state.selectedDate);
      }

      const activeDash = state.dashboard;
      const s = activeDash.settings || {};
      const nextPreset = s.planPreset === 'ultra' ? 'ultra5x' : (s.planPreset || 'pro');
      const nextPoolLimits = getPoolLimitSettings(s, calPool);
      const nextLimFh = nextPoolLimits.fiveHourLimitQu != null ? Number(Number(nextPoolLimits.fiveHourLimitQu).toFixed(2)) : '';
      const nextLimWk = nextPoolLimits.weeklyLimitQu != null ? Number(Number(nextPoolLimits.weeklyLimitQu).toFixed(2)) : '';
      $('cfg-preset').value = nextPreset;
      $('cfg-cal-pool').value = calPool;
      $('cfg-limit-fh').value = nextLimFh;
      $('cfg-limit-wk').value = nextLimWk;
      $('cfg-obs-fh').value = '';
      $('cfg-obs-wk').value = '';

      const routingSnapshot = renderModalRoutingTab(activeDash);
      modalInitial = {
        planPreset: nextPreset,
        calPool,
        fiveHourLimitQu: String(nextLimFh),
        weeklyLimitQu: String(nextLimWk),
        weeklyMode: s.weeklyMode === 'fixedWeekly' ? 'fixedWeekly' : 'rolling7d',
        weeklyResetDay: String(s.weeklyResetDay ?? 1),
        weeklyResetHour: String(s.weeklyResetHour ?? 0),
        unknownDefault: routingSnapshot.unknownDefault,
        dirDefaults: routingSnapshot.dirDefaults,
        modelOverrides: routingSnapshot.modelOverrides,
      };
      manualLimitDirtyFh = false;
      manualLimitDirtyWk = false;
      unknownDefaultDirty = false;
    }

    if (unwrapped) {
      const hasWarnings = unwrapped.warnings && unwrapped.warnings.length > 0;
      setModalFeedback(
        unwrapped.message || (unwrapped.ok ? '设置已保存并生效。' : '保存未能完成。'),
        unwrapped.ok ? 'ok' : 'error',
        unwrapped.warnings || [],
      );
      if (unwrapped.ok && !hasWarnings) {
        setBanner(unwrapped.message || '设置已保存。', 'ok');
        setTimeout(closeSettingsModal, 900);
      }
    } else {
      setModalFeedback('已收到响应，但格式异常。', 'error');
    }
  } catch (err) {
    setModalFeedback(`保存失败：${err?.message || err}`, 'error');
  } finally {
    setBusy(false);
  }
}

// ---------------- Event Bindings ----------------
function bindEvents() {
  // Basis switcher (syncs header pill, heatmap default metric, KPI emphasis, convo %)
  document.querySelectorAll('[data-basis]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const basis = btn.dataset.basis;
      if (!basis || basis === state.basis) return;
      state.basis = basis;
      if (state.hmMetric === 'weeklyPct' || state.hmMetric === 'fiveHourPct') {
        state.hmMetric = basis;
      }
      if (state.dashboard) renderAll();
    });
  });

  // Pool switcher tabs
  document.querySelectorAll('.pool-tab[data-pool]').forEach((btn) => {
    btn.addEventListener('click', () => switchPool(btn.dataset.pool));
  });

  // Delegated click handler for interactive model pool pill buttons (Models list + Day Inspector)
  $('dashboard').addEventListener('click', (e) => {
    const pill = e.target.closest?.('[data-reclassify-model]');
    if (!pill) return;
    e.stopPropagation();
    const modelId = pill.dataset.reclassifyModel;
    if (modelId) openPoolPopover(pill, modelId);
  });

  // Close popover on outside click
  document.addEventListener('click', (e) => {
    const pop = $('pool-popover');
    if (!pop || pop.classList.contains('hidden')) return;
    if (pop.contains(e.target) || e.target.closest?.('[data-reclassify-model]')) return;
    closePoolPopover();
  });

  // Model filter
  $('model-filter').addEventListener('change', (e) => {
    state.selectedModel = e.target.value || 'all';
    callRefresh({ model: state.selectedModel });
  });

  // Refresh button
  $('btn-refresh').addEventListener('click', () => callRefresh({ forceRescan: false }));

  // Calibrate & Settings modal open/close/tabs
  $('btn-calibrate').addEventListener('click', () => {
    openSettingsModal(getActivePoolContext(state.dashboard).isByokMode ? 'routing' : 'quota');
  });
  $('btn-close-modal').addEventListener('click', closeSettingsModal);
  $('btn-cancel-modal').addEventListener('click', closeSettingsModal);
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeSettingsModal();
  });

  document.querySelectorAll('.modal-tab[data-modal-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchModalTab(btn.dataset.modalTab));
  });

  // Modal Tab 2: Quick routing presets & unknown default
  document.querySelectorAll('.routing-preset-btn[data-routing-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.routingPreset;
      state.pendingRoutingPreset = state.pendingRoutingPreset === preset ? null : preset;
      if (state.pendingRoutingPreset && $('cfg-unknown-default')) {
        $('cfg-unknown-default').value = state.pendingRoutingPreset === 'all_byok' ? 'byok' : 'other';
        unknownDefaultDirty = false;
      } else if (!state.pendingRoutingPreset && modalInitial && $('cfg-unknown-default')) {
        $('cfg-unknown-default').value = modalInitial.unknownDefault || 'other';
        unknownDefaultDirty = false;
      }
      syncRoutingPresetUi();
    });
  });

  $('cfg-unknown-default')?.addEventListener('change', () => {
    unknownDefaultDirty = true;
  });

  // Preset, pool, & manual limit tracking in modal
  $('cfg-preset').addEventListener('change', (e) => {
    manualLimitDirtyFh = false;
    manualLimitDirtyWk = false;
    const calPool = $('cfg-cal-pool').value === 'other' ? 'other' : 'gemini';
    const table = calPool === 'other' ? OTHER_PRESET_LIMITS : PRESET_LIMITS;
    const presetLimits = table[e.target.value];
    if (presetLimits) {
      $('cfg-limit-fh').value = presetLimits.fiveHourLimitQu;
      $('cfg-limit-wk').value = presetLimits.weeklyLimitQu;
    }
  });
  $('cfg-cal-pool').addEventListener('change', (e) => {
    manualLimitDirtyFh = false;
    manualLimitDirtyWk = false;
    const calPool = e.target.value === 'other' ? 'other' : 'gemini';
    const s = state.dashboard?.settings || {};
    const preset = $('cfg-preset').value;
    const table = calPool === 'other' ? OTHER_PRESET_LIMITS : PRESET_LIMITS;
    if (modalInitial && preset !== modalInitial.planPreset && table[preset]) {
      $('cfg-limit-fh').value = table[preset].fiveHourLimitQu;
      $('cfg-limit-wk').value = table[preset].weeklyLimitQu;
    } else {
      const lims = getPoolLimitSettings(s, calPool);
      $('cfg-limit-fh').value = lims.fiveHourLimitQu != null ? Number(Number(lims.fiveHourLimitQu).toFixed(2)) : '';
      $('cfg-limit-wk').value = lims.weeklyLimitQu != null ? Number(Number(lims.weeklyLimitQu).toFixed(2)) : '';
    }
    $('cfg-obs-fh').value = '';
    $('cfg-obs-wk').value = '';
  });
  $('cfg-limit-fh').addEventListener('input', () => {
    manualLimitDirtyFh = true;
  });
  $('cfg-limit-wk').addEventListener('input', () => {
    manualLimitDirtyWk = true;
  });

  // Weekly mode toggle in modal
  $('cfg-wk-mode').addEventListener('change', syncWeeklyModeFields);

  // Settings form submit
  $('settings-form').addEventListener('submit', handleSaveSettings);

  // Force rescan button inside modal
  $('btn-force-rescan').addEventListener('click', async () => {
    closeSettingsModal();
    await callRefresh({ forceRescan: true });
  });

  // Heatmap controls
  $('hm-metric').addEventListener('change', (e) => {
    state.hmMetric = e.target.value;
    if (state.dashboard) renderHeatmap(state.dashboard);
  });

  document.querySelectorAll('[data-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.hmRange = Number(btn.dataset.range) || 365;
      if (state.dashboard) renderHeatmap(state.dashboard);
    });
  });

  document.querySelectorAll('[data-palette]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.hmPalette = btn.dataset.palette || 'green';
      if (state.dashboard) renderHeatmap(state.dashboard);
    });
  });

  // Close day inspector
  $('btn-close-inspector').addEventListener('click', closeDayInspector);

  // Conversation range toggle
  document.querySelectorAll('[data-convo-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.convoRange = btn.dataset.convoRange || 'last7d';
      if (state.dashboard) renderConversations(state.dashboard);
    });
  });

  // Hide tooltip & popover on scroll/resize/escape
  window.addEventListener('scroll', () => {
    hideTooltip();
    closePoolPopover();
  }, { passive: true });
  window.addEventListener('resize', () => {
    hideTooltip();
    closePoolPopover();
  }, { passive: true });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideTooltip();
      if (!$('pool-popover')?.classList.contains('hidden')) {
        closePoolPopover();
        return;
      }
      if (!$('modal-backdrop').classList.contains('hidden')) {
        closeSettingsModal();
      }
    }
  });
}

// ---------------- MCP App Bootstrap ----------------
const app = new App({ name: 'Antigravity 用量热力图', version: '1.1.0' }, {});

// Register all handlers BEFORE app.connect() so no notification is missed
app.ontoolinput = ({ arguments: args } = {}) => {
  if (args?.pool) state.selectedPool = args.pool;
  if (args?.model) state.selectedModel = args.model;
  setLoading(true, '正在计算 Antigravity 用量热力图...');
};

app.ontoolresult = (result) => {
  const unwrapped = unwrapToolResult(result);
  if (unwrapped?.dashboard) {
    state.dashboard = unwrapped.dashboard;
    renderAll();
    if (unwrapped.warnings?.length) {
      setBanner(`${unwrapped.message ? unwrapped.message + ' ' : ''}${unwrapped.warnings.join('；')}`, 'warn');
    } else if (unwrapped.message) {
      setBanner(unwrapped.message, unwrapped.ok ? 'ok' : 'error');
    } else {
      setBanner('');
    }
  } else if (result?.isError) {
    setLoading(false);
    const errText = result.content?.[0]?.text || '工具执行失败';
    setBanner(errText, 'error');
  } else {
    setLoading(false);
    setBanner('未收到有效的仪表盘数据。', 'warn');
  }
};

app.ontoolcancelled = () => {
  setLoading(false);
  setBanner('查询已取消。', 'warn');
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function init() {
  detectInitialTheme();
  bindEvents();

  // Standalone preview hook ONLY when opened directly (not inside an iframe)
  if (window.parent === window && window.__PREVIEW_DATA__) {
    state.previewMode = true;
    const unwrapped = unwrapToolResult({ structuredContent: window.__PREVIEW_DATA__ });
    if (unwrapped?.dashboard) {
      state.dashboard = unwrapped.dashboard;
      renderAll();
      return;
    }
  }

  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    applyHostContext(ctx);
  } catch (err) {
    setLoading(false);
    setBanner(`无法连接到 Antigravity 宿主：${err?.message || err}`, 'error');
  }
}

init();
