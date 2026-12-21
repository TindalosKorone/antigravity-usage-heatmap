import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { scanUsageDataAsync } from './parser.mjs';
import {
  applyCalibration,
  applyPoolRoutingInput,
  buildDashboardPayload,
  buildDayDetail,
  computeCalibrationMetrics,
} from './quota.mjs';
import {
  DEFAULT_MODEL_WEIGHTS,
  PLUGIN_ROOT,
  loadSettings,
  saveSettings,
  resolveDataDir,
  isValidTimezone,
} from './store.mjs';

const RESOURCE_URI = 'ui://usage-heatmap/app.html';
const RESOURCE_MIME = 'text/html;profile=mcp-app';
const RESOURCE_META = {
  ui: { prefersBorder: false },
  'com.google.antigravity/ui': { scrollable: true },
};

const DATA_DIR = resolveDataDir();

const usageArgsSchema = z.object({
  pool: z.enum(['all', 'gemini', 'other', 'byok']).optional(),
  model: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
  forceRescan: z.boolean().optional(),
});

const dayDetailArgsSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  pool: z.enum(['all', 'gemini', 'other', 'byok']).optional(),
  model: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
});

const modelWeightsSchema = z
  .object({
    neon: z.number().positive().max(20).optional(),
    carbon: z.number().positive().max(20).optional(),
    helium: z.number().positive().max(20).optional(),
    hydrogen: z.number().positive().max(20).optional(),
    legacy: z.number().positive().max(20).optional(),
  })
  .strict();

const routingTargetSchema = z.enum(['gemini', 'other', 'byok', 'ignored']);
const dirDefaultTargetSchema = z.enum(['auto', 'gemini', 'other', 'byok', 'ignored']);
const routingRuleSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    pool: routingTargetSchema,
    dir: z.string().min(1).max(128).nullable().optional(),
    modelPattern: z.string().min(1).max(256).nullable().optional(),
    since: z.string().min(1).max(64).nullable().optional(),
    until: z.string().min(1).max(64).nullable().optional(),
    note: z.string().max(120).optional(),
  })
  .strict();

const calibrationArgsSchema = z.object({
  pool: z.enum(['gemini', 'other']).optional(),
  viewPool: z.enum(['all', 'gemini', 'other', 'byok']).optional(),
  planPreset: z.enum(['free', 'pro', 'ultra', 'ultra5x', 'ultra20x', 'auto', 'custom']).optional(),
  fiveHourLimitQu: z.number().positive().max(100000).optional(),
  weeklyLimitQu: z.number().positive().max(1000000).optional(),
  otherFiveHourLimitQu: z.number().positive().max(100000).optional(),
  otherWeeklyLimitQu: z.number().positive().max(1000000).optional(),
  observedFiveHourRemainingPct: z.number().min(0).max(100).optional(),
  observedWeeklyRemainingPct: z.number().min(0).max(100).optional(),
  observedOtherFiveHourRemainingPct: z.number().min(0).max(100).optional(),
  observedOtherWeeklyRemainingPct: z.number().min(0).max(100).optional(),
  weeklyMode: z.enum(['rolling7d', 'fixedWeekly']).optional(),
  weeklyResetDay: z.number().int().min(0).max(6).optional(),
  weeklyResetHour: z.number().int().min(0).max(23).optional(),
  timezone: z.string().min(1).optional(),
  modelWeights: modelWeightsSchema.optional(),
  modelOverrides: z.record(z.string().min(1).max(256), routingTargetSchema.nullable()).optional(),
  dirDefaults: z.record(z.string().min(1).max(128), dirDefaultTargetSchema.nullable()).optional(),
  unknownDefault: z.enum(['other', 'byok']).optional(),
  routingPreset: z.enum(['consumer', 'team_enterprise', 'all_byok']).optional(),
  routingRules: z.array(routingRuleSchema).max(100).optional(),
  dismissReviewModels: z.array(z.string().min(1).max(256)).max(500).optional(),
  forceRescan: z.boolean().optional(),
});

const USAGE_INPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    pool: {
      type: 'string',
      enum: ['all', 'gemini', 'other', 'byok'],
      description: 'Quota pool filter: "gemini" (Gemini models), "other" (official hosted 3P models), "byok" (self-connected API / BYOK non-subscription pool), or "all" (split overview).',
    },
    model: {
      type: 'string',
      description: 'Optional model ID filter, or "all" for all models.',
    },
    timezone: {
      type: 'string',
      description: 'Optional IANA timezone override (e.g. "Asia/Shanghai").',
    },
    forceRescan: {
      type: 'boolean',
      description: 'Bypass incremental mtime+size cache and rescan all transcript files.',
    },
  },
  additionalProperties: false,
};

const CALIBRATION_INPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    pool: {
      type: 'string',
      enum: ['gemini', 'other'],
      description: 'Target quota pool for manual limit or observed remaining % calibration ("gemini" or "other").',
    },
    viewPool: {
      type: 'string',
      enum: ['all', 'gemini', 'other', 'byok'],
      description: 'Optional dashboard view pool to return after saving settings.',
    },
    planPreset: {
      type: 'string',
      enum: ['free', 'pro', 'ultra5x', 'ultra20x', 'ultra', 'auto', 'custom'],
      description: 'Subscription preset used to estimate 5h and weekly quota limits for both pools: free, pro (1x), ultra5x (5x, alias ultra), ultra20x (20x), auto, or custom.',
    },
    fiveHourLimitQu: {
      type: 'number',
      description: 'Manual 5-hour quota limit in QU for target pool (default gemini).',
    },
    weeklyLimitQu: {
      type: 'number',
      description: 'Manual weekly quota limit in QU for target pool (default gemini).',
    },
    otherFiveHourLimitQu: {
      type: 'number',
      description: 'Explicit manual 5-hour quota limit in QU for the other (Claude/GPT) pool.',
    },
    otherWeeklyLimitQu: {
      type: 'number',
      description: 'Explicit manual weekly quota limit in QU for the other (Claude/GPT) pool.',
    },
    observedFiveHourRemainingPct: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'Observed remaining 5-hour quota percentage (0-100) for target pool (default gemini).',
    },
    observedWeeklyRemainingPct: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'Observed remaining weekly quota percentage (0-100) for target pool (default gemini).',
    },
    observedOtherFiveHourRemainingPct: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'Explicit observed remaining 5-hour quota percentage (0-100) for the other (Claude/GPT) pool.',
    },
    observedOtherWeeklyRemainingPct: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'Explicit observed remaining weekly quota percentage (0-100) for the other (Claude/GPT) pool.',
    },
    weeklyMode: {
      type: 'string',
      enum: ['rolling7d', 'fixedWeekly'],
      description: 'Weekly quota window mode: rolling 7 days or fixed weekly reset.',
    },
    weeklyResetDay: {
      type: 'integer',
      minimum: 0,
      maximum: 6,
      description: 'Weekly reset day of week for fixedWeekly mode (0=Sun .. 6=Sat).',
    },
    weeklyResetHour: {
      type: 'integer',
      minimum: 0,
      maximum: 23,
      description: 'Weekly reset local hour (0-23) for fixedWeekly mode.',
    },
    timezone: {
      type: 'string',
      description: 'IANA timezone name (e.g. "Asia/Shanghai").',
    },
    modelWeights: {
      type: 'object',
      properties: {
        neon: { type: 'number' },
        carbon: { type: 'number' },
        helium: { type: 'number' },
        hydrogen: { type: 'number' },
        legacy: { type: 'number' },
      },
      additionalProperties: false,
      description: 'Optional per-family quota weight multipliers.',
    },
    modelOverrides: {
      type: 'object',
      additionalProperties: {
        type: ['string', 'null'],
        enum: ['gemini', 'other', 'byok', 'ignored', null],
      },
      description: 'Per-model pool overrides ("gemini", "other", "byok", "ignored", or null to reset to auto).',
    },
    dirDefaults: {
      type: 'object',
      additionalProperties: {
        type: ['string', 'null'],
        enum: ['auto', 'gemini', 'other', 'byok', 'ignored', null],
      },
      description: 'Directory-level default pool routing keyed by dirTag ("auto", "gemini", "other", "byok", "ignored", or null to delete).',
    },
    unknownDefault: {
      type: 'string',
      enum: ['other', 'byok'],
      description: 'Default fallback pool for unrecognized bare model IDs ("other" or "byok").',
    },
    routingPreset: {
      type: 'string',
      enum: ['consumer', 'team_enterprise', 'all_byok'],
      description: 'Quick pool routing preset: "consumer" (standard subscription), "team_enterprise" (Claude routed to BYOK/PAYG), or "all_byok" (all models to BYOK).',
    },
    routingRules: {
      type: 'array',
      maxItems: 100,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          enabled: { type: 'boolean' },
          pool: { type: 'string', enum: ['gemini', 'other', 'byok', 'ignored'] },
          dir: { type: ['string', 'null'] },
          modelPattern: { type: ['string', 'null'] },
          since: { type: ['string', 'null'] },
          until: { type: ['string', 'null'] },
          note: { type: 'string' },
        },
        required: ['pool'],
        additionalProperties: false,
      },
      description: 'Ordered scoped routing rules supporting dir, glob modelPattern, and since/until timestamps.',
    },
    dismissReviewModels: {
      type: 'array',
      items: { type: 'string' },
      description: 'Model IDs to dismiss from the unreviewed model callout.',
    },
    forceRescan: {
      type: 'boolean',
      description: 'Force full rescan of local transcript logs.',
    },
  },
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'open_usage_heatmap',
    title: 'Open Usage Heatmap',
    description:
      'Open the interactive Antigravity Usage Heatmap MCP App showing 5-hour and weekly quota percentages, GitHub-style activity heatmap, model breakdown, and top conversations.',
    inputSchema: USAGE_INPUT_JSON_SCHEMA,
    _meta: {
      ui: { resourceUri: RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Usage Heatmap' },
          { type: 'global', title: 'Usage Heatmap' },
        ],
      },
    },
  },
  {
    name: 'get_usage_summary',
    title: 'Get Usage Summary',
    description:
      'Read local Antigravity transcript logs and return a structured summary of 5-hour window quota, weekly quota, streaks, daily heatmap, model breakdown, and top conversations.',
    inputSchema: USAGE_INPUT_JSON_SCHEMA,
  },
  {
    name: 'calibrate_quota',
    title: 'Calibrate Quota',
    description:
      'Update plan preset, manual 5h/weekly QU limits, weekly reset schedule, timezone, model weights, or calibrate quota limits from observed remaining percentages.',
    inputSchema: CALIBRATION_INPUT_JSON_SCHEMA,
  },
  {
    name: 'app_refresh_usage',
    title: 'Refresh Usage (App)',
    description: 'Internal MCP App tool to refresh usage heatmap data.',
    inputSchema: USAGE_INPUT_JSON_SCHEMA,
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_get_day_detail',
    title: 'Get Day Detail (App)',
    description: 'Internal MCP App tool to fetch 24-hour breakdown, models, and conversations for a specific date.',
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'Local date in YYYY-MM-DD format.',
        },
        pool: {
          type: 'string',
          enum: ['all', 'gemini', 'other', 'byok'],
          description: 'Optional quota pool filter ("all", "gemini", "other", or "byok").',
        },
        model: {
          type: 'string',
          description: 'Optional model ID filter, or "all".',
        },
        timezone: {
          type: 'string',
          description: 'Optional IANA timezone override.',
        },
      },
      required: ['date'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_save_settings',
    title: 'Save Settings (App)',
    description: 'Internal MCP App tool to save settings and calibrate quota limits.',
    inputSchema: CALIBRATION_INPUT_JSON_SCHEMA,
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

function getAppHtmlPath() {
  return process.env.USAGE_HEATMAP_HTML || path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
}

function readAppHtml() {
  const htmlPath = getAppHtmlPath();
  try {
    if (fs.existsSync(htmlPath)) {
      return fs.readFileSync(htmlPath, 'utf8');
    }
  } catch (err) {
    console.error('[usage-heatmap] Failed to read UI bundle:', err?.message || err);
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Usage Heatmap</title>
  <style>
    body { font-family: system-ui, sans-serif; padding: 24px; color: #333; line-height: 1.6; }
    code { background: #f2f2f2; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <h2>Usage Heatmap UI 尚未构建</h2>
  <p>未找到构建产物：<code>${htmlPath}</code></p>
  <p>请先完成前端构建，然后重新打开此面板。</p>
</body>
</html>`;
}

function formatSummaryText(payload) {
  const fh = payload.fiveHour;
  const wk = payload.weekly;
  const td = payload.today;
  const tot = payload.totals;
  const poolFilter = payload.filter?.pool || 'all';
  const isByok = poolFilter === 'byok' || fh.limitQu === null;
  const poolLabel =
    poolFilter === 'gemini'
      ? 'Gemini 额度池'
      : poolFilter === 'other'
        ? '其他模型池（Claude/GPT）'
        : poolFilter === 'byok'
          ? '自接 API / BYOK（不计入订阅额度）'
          : '全部视图（分池统计）';
  const modelLabel = payload.filter.model === 'all' ? '全部模型' : payload.filter.model;
  const lines = [
    `Antigravity 用量摘要（${poolLabel} | ${modelLabel} | 预设: ${payload.settings.planPreset} | 时区: ${payload.timezone}）`,
  ];
  if (isByok) {
    lines.push(
      `- 自接 API / BYOK（不计入订阅额度）：5h ${fh.totalTokens.toLocaleString('en-US')} Tokens（步数 ${fh.steps}）| 7日 ${wk.totalTokens.toLocaleString('en-US')} Tokens（步数 ${wk.steps}，日均 ${(wk.dailyAverageTokens || 0).toLocaleString('en-US')} Tokens）`
    );
    lines.push(
      `- 今日（${td.date}）：${td.totalTokens.toLocaleString('en-US')} Tokens，步数 ${td.steps}（不计入订阅额度）`
    );
  } else if (poolFilter === 'all' && payload.filter.model === 'all' && payload.pools) {
    const g = payload.pools.gemini;
    const o = payload.pools.other;
    const b = payload.pools.byok;
    lines.push(
      `- Gemini 额度池：5h 已用 ${g.fiveHour.usedPct}%（${g.fiveHour.usedQu}/${g.fiveHour.limitQu} QU，余 ${g.fiveHour.remainingPct}%）| 周已用 ${g.weekly.usedPct}%（${g.weekly.usedQu}/${g.weekly.limitQu} QU，余 ${g.weekly.remainingPct}%）`
    );
    lines.push(
      `- 其他模型池（Claude/GPT）：5h 已用 ${o.fiveHour.usedPct}%（${o.fiveHour.usedQu}/${o.fiveHour.limitQu} QU，余 ${o.fiveHour.remainingPct}%）| 周已用 ${o.weekly.usedPct}%（${o.weekly.usedQu}/${o.weekly.limitQu} QU，余 ${o.weekly.remainingPct}%）`
    );
    if (b && b.totals.steps > 0) {
      lines.push(
        `- 自接 API / BYOK（不计入订阅额度）：5h ${b.fiveHour.totalTokens.toLocaleString('en-US')} Tokens（${b.fiveHour.steps} 步）| 7日 ${b.weekly.totalTokens.toLocaleString('en-US')} Tokens（${b.weekly.steps} 步）`
      );
    }
    const byokTodayNote =
      b && b.today.steps > 0 ? ` / 自接 ${b.today.totalTokens.toLocaleString('en-US')} Tok` : '';
    lines.push(
      `- 今日（${td.date}）：共 ${td.qu} QU（Gemini 周 ${g.today.weeklyPct}% / 其他 周 ${o.today.weeklyPct}%${byokTodayNote}），步数 ${td.steps}`
    );
  } else {
    lines.push(`- 5 小时窗口：已用 ${fh.usedPct}%（${fh.usedQu} / ${fh.limitQu} QU），剩余 ${fh.remainingPct}%，步数 ${fh.steps}`);
    lines.push(`- 周额度（${wk.mode === 'fixedWeekly' ? '固定周重置' : '滚动 7 天'}）：已用 ${wk.usedPct}%（${wk.usedQu} / ${wk.limitQu} QU），剩余 ${wk.remainingPct}%，预计 7 日 ${wk.projected7dPct}%`);
    lines.push(`- 今日（${td.date}）：${td.qu} QU，周占比 ${td.weeklyPct}%，5h 峰值 ${td.peakFiveHourPct}%，步数 ${td.steps}`);
  }
  lines.push(`- 累计：活跃 ${tot.activeDays} 天，当前连续 ${tot.currentStreak} 天（最长 ${tot.longestStreak} 天），总步数 ${tot.steps}，总 ${tot.totalQu} QU，缓存命中率 ${tot.cacheHitRate}%`);
  return lines.join('\n');
}

function formatDayDetailText(detail) {
  const t = detail.totals;
  if (detail.pool === 'byok' || t.weeklyPct === null) {
    return [
      `${detail.date}（${detail.weekday}）用量详情（自接 API / BYOK，不计入订阅额度）：`,
      `- 总 Token ${t.totalTokens.toLocaleString('en-US')}，步数 ${t.steps}，参考 ${t.qu} QU`,
      `- 模型数：${detail.models.length}，会话数：${detail.conversations.length}`,
    ].join('\n');
  }
  return [
    `${detail.date}（${detail.weekday}）用量详情：`,
    `- 消耗 ${t.qu} QU，周占比 ${t.weeklyPct}%，5h 峰值 ${t.peakFiveHourPct}%，步数 ${t.steps}，总 Token ${t.totalTokens.toLocaleString('en-US')}`,
    `- 模型数：${detail.models.length}，会话数：${detail.conversations.length}`,
  ].join('\n');
}

async function handleGetUsage(rawArgs) {
  const args = usageArgsSchema.parse(rawArgs || {});
  const settings = loadSettings(DATA_DIR);
  const allowRecentCache = Boolean(
    !args.forceRescan && ((args.model && args.model !== 'all') || (args.pool && args.pool !== 'all'))
  );
  const parsedData = await scanUsageDataAsync(DATA_DIR, {
    forceRescan: args.forceRescan,
    allowRecentCache,
  });
  const dashboard = buildDashboardPayload(parsedData, settings, {
    pool: args.pool,
    model: args.model,
    timezone: args.timezone,
    dataDir: DATA_DIR,
  });
  return {
    content: [{ type: 'text', text: formatSummaryText(dashboard) }],
    structuredContent: dashboard,
  };
}

async function handleGetDayDetail(rawArgs) {
  const args = dayDetailArgsSchema.parse(rawArgs || {});
  const settings = loadSettings(DATA_DIR);
  const parsedData = await scanUsageDataAsync(DATA_DIR, { allowRecentCache: true });
  const detail = buildDayDetail(parsedData, settings, {
    date: args.date,
    pool: args.pool,
    model: args.model,
    timezone: args.timezone,
  });
  return {
    content: [{ type: 'text', text: formatDayDetailText(detail) }],
    structuredContent: detail,
  };
}

async function handleCalibration(rawArgs) {
  const args = calibrationArgsSchema.parse(rawArgs || {});
  const currentSettings = loadSettings(DATA_DIR);
  const parsedData = await scanUsageDataAsync(DATA_DIR, {
    forceRescan: args.forceRescan,
    allowRecentCache: !args.forceRescan,
  });

  // Measure current window QU using any timezone/weeklyMode/modelWeights/poolRouting updates applied first
  const preRouting = applyPoolRoutingInput(currentSettings.poolRouting, args).poolRouting;
  const preSettings = {
    ...currentSettings,
    timezone: args.timezone && isValidTimezone(args.timezone) ? args.timezone : currentSettings.timezone,
    weeklyMode: args.weeklyMode ?? currentSettings.weeklyMode,
    weeklyResetDay: args.weeklyResetDay ?? currentSettings.weeklyResetDay,
    weeklyResetHour: args.weeklyResetHour ?? currentSettings.weeklyResetHour,
    modelWeights: {
      ...DEFAULT_MODEL_WEIGHTS,
      ...(currentSettings.modelWeights || {}),
      ...(args.modelWeights || {}),
    },
    poolRouting: preRouting,
  };
  const needPeaks = args.planPreset === 'auto';
  const metrics = computeCalibrationMetrics(
    parsedData,
    preSettings,
    Date.now(),
    needPeaks,
    args.pool === 'other' ? 'other' : 'gemini'
  );

  const { settings: nextSettings, warnings, message } = applyCalibration(
    currentSettings,
    args,
    metrics.byPool.gemini.fiveHourUsedQu,
    metrics.byPool.gemini.weeklyUsedQu,
    metrics.byPool.gemini.peak5hQu,
    metrics.byPool.gemini.peak7dQu,
    metrics.byPool.other
  );

  const saved = saveSettings(DATA_DIR, nextSettings);
  const dashboard = buildDashboardPayload(parsedData, saved, {
    pool: args.viewPool || (args.pool ? args.pool : 'all'),
    model: 'all',
    dataDir: DATA_DIR,
  });

  const textLines = [message];
  if (warnings.length > 0) {
    textLines.push('警告：');
    for (const w of warnings) textLines.push(`- ${w}`);
  }
  textLines.push(formatSummaryText(dashboard));

  return {
    content: [{ type: 'text', text: textLines.join('\n') }],
    structuredContent: {
      ok: true,
      message,
      warnings,
      dashboard,
    },
  };
}

const server = new Server(
  {
    name: 'usage-heatmap',
    version: '1.1.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: RESOURCE_URI,
      name: 'Usage Heatmap',
      description: 'Interactive GitHub-style Antigravity usage heatmap dashboard',
      mimeType: RESOURCE_MIME,
      _meta: RESOURCE_META,
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== RESOURCE_URI) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown resource URI: ${request.params.uri}`);
  }
  return {
    contents: [
      {
        uri: RESOURCE_URI,
        mimeType: RESOURCE_MIME,
        text: readAppHtml(),
        _meta: RESOURCE_META,
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  try {
    switch (name) {
      case 'open_usage_heatmap':
      case 'get_usage_summary':
      case 'app_refresh_usage':
        return await handleGetUsage(rawArgs);
      case 'app_get_day_detail':
        return await handleGetDayDetail(rawArgs);
      case 'calibrate_quota':
      case 'app_save_settings':
        return await handleCalibration(rawArgs);
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
  } catch (err) {
    if (err instanceof McpError) throw err;
    if (err instanceof z.ZodError) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `参数校验失败：${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
          },
        ],
      };
    }
    console.error(`[usage-heatmap] Tool ${name} failed:`, err);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `工具执行失败：${err?.message || String(err)}`,
        },
      ],
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[usage-heatmap] Fatal server error:', err);
  process.exit(1);
});
