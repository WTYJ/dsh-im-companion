import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));

export function sanitizeSinglePathSegment(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed
    || isAbsolute(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes(':')
    || trimmed === '.'
    || trimmed === '..'
    || /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

export function resolveSafeWorkspaceEntry(workspaceDir, entryName, { kind = 'any' } = {}) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return null;
  const safeName = sanitizeSinglePathSegment(entryName, '');
  if (!safeName) return null;
  try {
    if (!lstatSync(workspaceDir).isDirectory()) return null;
    const root = realpathSync(workspaceDir);
    const candidate = resolve(root, safeName);
    const rel = relative(root, candidate);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    if (!existsSync(candidate)) return null;
    const st = lstatSync(candidate);
    if (kind === 'dir' && !st.isDirectory()) return null;
    if (kind === 'file' && !st.isFile()) return null;
    if (kind === 'any' && st.isSymbolicLink()) return null;
    const realTarget = realpathSync(candidate);
    const realRel = relative(root, realTarget);
    if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return null;
    return { safeName, fullPath: realTarget };
  } catch {
    return null;
  }
}

export function writeFileAtomicSync(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

function defaultConfigFilePath() {
  const localFile = join(PLUGIN_ROOT, 'companion-settings.json');
  if (existsSync(localFile)) return localFile;
  const dshHome = process.env.DSH_HOME?.trim()
    ? resolve(process.env.DSH_HOME.trim())
    : join(homedir(), '.dsh');
  return join(dshHome, 'integrations', 'dsh-im-companion', 'companion-settings.json');
}

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  configFile: null,
  multiBubble: Object.freeze({
    enabled: true,
    maxBubblesPerTurn: 3,
    maxTextLength: 500,
    channels: null, // null = all supported channels
    antiMonotonyEnabled: true,
  }),
  typingDelay: Object.freeze({
    enabled: true,
    baseDelayMs: 900,
    msPerChar: 180,
    minDelayMs: 1200,
    maxDelayMs: 5500,
    jitterRatio: 0.2,
    rateLimitFloorMs: 250,
    tailPauseEnabled: true,
    preReplyPauseEnabled: true,
    preReplyMinMs: 1200,
    preReplyMaxMs: 2400,
  }),
  sticker: Object.freeze({
    enabled: true,
    dirName: '表情',
  }),
  qqFaceHint: Object.freeze({
    enabled: true,
  }),
  bareImageHint: Object.freeze({
    enabled: true,
  }),
  plainLinkHint: Object.freeze({
    enabled: true,
  }),
  clockHint: Object.freeze({
    enabled: true,
    lateNightDateGuardEnabled: true,
    lateNightStart: '00:00',
    lateNightEnd: '05:00',
  }),
  proactiveGuard: Object.freeze({
    enabled: true,
    maxUnreplied: 3,
    cooldownMinutes: 180, // 3 hours
    jitterMinutes: 15,
    quietHoursEnabled: true,
    quietStart: '02:30',
    quietEnd: '11:30',
    avoidRoundMinutes: true,
    autoRemindWhenEmpty: true,
    recentReplyGuardEnabled: true,
    recentReplyCooldownMinutes: 45,
  }),
  fallbackTarget: Object.freeze({
    enabled: true,
    preferredChannel: 'qq',
    preferredTargetId: '',
  }),
  fileGuard: Object.freeze({
    enabled: true,
    workspaceDirs: [],
    protectedFiles: ['AGENTS.md', '关于他.md'],
  }),
  keepAwake: Object.freeze({
    enabled: false,
    preventDisplaySleep: false,
    sidebarSleepDisplayButton: true,
  }),
  importantDates: Object.freeze({
    enabled: true,
    fileName: '重要日子.md',
    windowDays: 30,
  }),
  diaryGuard: Object.freeze({
    enabled: true,
    dirName: '日记',
    cutoffHour: 4,
    lookbackDays: 3,
    remindOnGoodnight: true,
  }),
  sessionSwitchGuard: Object.freeze({
    enabled: true,
    blockFallbackDelivery: true,
    handoffPendingNotice: true,
    autoCleanOldSchedules: true,
    handoffRecentChat: true,
    recentChatMaxTurns: 8,
    recentChatMaxAgeHours: 18,
  }),
  toolErrorGuard: Object.freeze({
    enabled: true,
    inboundImageFormatGuard: true,
    readBeforeEditHint: true,
  }),
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function numOr(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function timeStrOr(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(trimmed) ? trimmed : fallback;
}

export const CONFIG_SECTION_KEYS = Object.freeze([
  'multiBubble',
  'typingDelay',
  'sticker',
  'qqFaceHint',
  'bareImageHint',
  'plainLinkHint',
  'clockHint',
  'proactiveGuard',
  'fallbackTarget',
  'fileGuard',
  'keepAwake',
  'importantDates',
  'diaryGuard',
  'sessionSwitchGuard',
  'toolErrorGuard',
]);

function mergeSection(base, override) {
  if (!isRecord(override)) return { ...base };
  return { ...base, ...override };
}

export function mergeConfigSections(base, patch = {}) {
  const src = isRecord(patch) ? patch : {};
  const merged = { ...base, ...src };
  for (const key of CONFIG_SECTION_KEYS) {
    merged[key] = mergeSection(base?.[key], src[key]);
  }
  return merged;
}

export function pickPersistedConfig(cfg) {
  const persisted = { enabled: Boolean(cfg?.enabled) };
  for (const key of CONFIG_SECTION_KEYS) {
    persisted[key] = cfg?.[key];
  }
  return persisted;
}

export function normalizeConfig(raw = {}) {
  const src = isRecord(raw) ? raw : {};
  const mb = mergeSection(DEFAULT_CONFIG.multiBubble, src.multiBubble);
  const td = mergeSection(DEFAULT_CONFIG.typingDelay, src.typingDelay);
  const st = mergeSection(DEFAULT_CONFIG.sticker, src.sticker);
  const qfh = mergeSection(DEFAULT_CONFIG.qqFaceHint, src.qqFaceHint);
  const bih = mergeSection(DEFAULT_CONFIG.bareImageHint, src.bareImageHint);
  const plh = mergeSection(DEFAULT_CONFIG.plainLinkHint, src.plainLinkHint);
  const ch = mergeSection(DEFAULT_CONFIG.clockHint, src.clockHint);
  const pg = mergeSection(DEFAULT_CONFIG.proactiveGuard, src.proactiveGuard);
  const ft = mergeSection(DEFAULT_CONFIG.fallbackTarget, src.fallbackTarget);
  const fg = mergeSection(DEFAULT_CONFIG.fileGuard, src.fileGuard);
  const ka = mergeSection(DEFAULT_CONFIG.keepAwake, src.keepAwake);
  const idates = mergeSection(DEFAULT_CONFIG.importantDates, src.importantDates);
  const dg = mergeSection(DEFAULT_CONFIG.diaryGuard, src.diaryGuard);
  const ssg = mergeSection(DEFAULT_CONFIG.sessionSwitchGuard, src.sessionSwitchGuard);
  const teg = mergeSection(DEFAULT_CONFIG.toolErrorGuard, src.toolErrorGuard);

  const channels = Array.isArray(mb.channels)
    ? mb.channels.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
    : null;

  const minDelayMs = numOr(td.minDelayMs, DEFAULT_CONFIG.typingDelay.minDelayMs, { min: 0, max: 30_000 });
  const maxDelayMs = numOr(td.maxDelayMs, DEFAULT_CONFIG.typingDelay.maxDelayMs, { min: minDelayMs, max: 60_000 });
  const preReplyMinMs = numOr(td.preReplyMinMs, DEFAULT_CONFIG.typingDelay.preReplyMinMs, { min: 0, max: 15_000 });
  const preReplyMaxMs = numOr(td.preReplyMaxMs, DEFAULT_CONFIG.typingDelay.preReplyMaxMs, { min: preReplyMinMs, max: 30_000 });

  const workspaceDirs = Array.isArray(fg.workspaceDirs)
    ? fg.workspaceDirs.map((d) => String(d ?? '').trim()).filter(Boolean)
    : [...DEFAULT_CONFIG.fileGuard.workspaceDirs];
  const protectedFiles = Array.isArray(fg.protectedFiles)
    ? fg.protectedFiles.filter((f) => typeof f === 'string').map((f) => f.trim())
      .filter((f) => f && !isAbsolute(f) && !f.split(/[\\/]/).includes('..') && !/[\u0000-\u001f]/u.test(f))
    : [...DEFAULT_CONFIG.fileGuard.protectedFiles];

  const resolvedConfigFile = src.configFile === false
    ? null
    : (typeof src.configFile === 'string' && src.configFile.trim()
      ? src.configFile.trim()
      : defaultConfigFilePath());

  return {
    enabled: boolOr(src.enabled, DEFAULT_CONFIG.enabled),
    configFile: resolvedConfigFile,
    multiBubble: {
      enabled: boolOr(mb.enabled, DEFAULT_CONFIG.multiBubble.enabled),
      maxBubblesPerTurn: Math.floor(numOr(mb.maxBubblesPerTurn, DEFAULT_CONFIG.multiBubble.maxBubblesPerTurn, { min: 1, max: 10 })),
      maxTextLength: Math.floor(numOr(mb.maxTextLength, DEFAULT_CONFIG.multiBubble.maxTextLength, { min: 20, max: 4000 })),
      channels,
      antiMonotonyEnabled: boolOr(mb.antiMonotonyEnabled, DEFAULT_CONFIG.multiBubble.antiMonotonyEnabled),
    },
    typingDelay: {
      enabled: boolOr(td.enabled, DEFAULT_CONFIG.typingDelay.enabled),
      baseDelayMs: numOr(td.baseDelayMs, DEFAULT_CONFIG.typingDelay.baseDelayMs, { min: 0, max: 15_000 }),
      msPerChar: numOr(td.msPerChar, DEFAULT_CONFIG.typingDelay.msPerChar, { min: 0, max: 1000 }),
      minDelayMs,
      maxDelayMs,
      jitterRatio: numOr(td.jitterRatio, DEFAULT_CONFIG.typingDelay.jitterRatio, { min: 0, max: 0.5 }),
      rateLimitFloorMs: numOr(td.rateLimitFloorMs, DEFAULT_CONFIG.typingDelay.rateLimitFloorMs, { min: 0, max: 5000 }),
      tailPauseEnabled: boolOr(td.tailPauseEnabled, DEFAULT_CONFIG.typingDelay.tailPauseEnabled),
      preReplyPauseEnabled: boolOr(td.preReplyPauseEnabled, DEFAULT_CONFIG.typingDelay.preReplyPauseEnabled),
      preReplyMinMs,
      preReplyMaxMs,
    },
    sticker: {
      enabled: boolOr(st.enabled, DEFAULT_CONFIG.sticker.enabled),
      dirName: sanitizeSinglePathSegment(st.dirName, DEFAULT_CONFIG.sticker.dirName),
    },
    qqFaceHint: {
      enabled: boolOr(qfh.enabled, DEFAULT_CONFIG.qqFaceHint.enabled),
    },
    bareImageHint: {
      enabled: boolOr(bih.enabled, DEFAULT_CONFIG.bareImageHint.enabled),
    },
    plainLinkHint: {
      enabled: boolOr(plh.enabled, DEFAULT_CONFIG.plainLinkHint.enabled),
    },
    clockHint: {
      enabled: boolOr(ch.enabled, DEFAULT_CONFIG.clockHint.enabled),
      lateNightDateGuardEnabled: boolOr(ch.lateNightDateGuardEnabled, DEFAULT_CONFIG.clockHint.lateNightDateGuardEnabled),
      lateNightStart: timeStrOr(ch.lateNightStart, DEFAULT_CONFIG.clockHint.lateNightStart),
      lateNightEnd: timeStrOr(ch.lateNightEnd, DEFAULT_CONFIG.clockHint.lateNightEnd),
    },
    proactiveGuard: {
      enabled: boolOr(pg.enabled, DEFAULT_CONFIG.proactiveGuard.enabled),
      maxUnreplied: Math.floor(numOr(pg.maxUnreplied, DEFAULT_CONFIG.proactiveGuard.maxUnreplied, { min: 1, max: 20 })),
      cooldownMinutes: Math.floor(numOr(pg.cooldownMinutes, DEFAULT_CONFIG.proactiveGuard.cooldownMinutes, { min: 5, max: 1440 })),
      jitterMinutes: Math.floor(numOr(pg.jitterMinutes, DEFAULT_CONFIG.proactiveGuard.jitterMinutes, { min: 0, max: 120 })),
      quietHoursEnabled: boolOr(pg.quietHoursEnabled, DEFAULT_CONFIG.proactiveGuard.quietHoursEnabled),
      quietStart: timeStrOr(pg.quietStart, DEFAULT_CONFIG.proactiveGuard.quietStart),
      quietEnd: timeStrOr(pg.quietEnd, DEFAULT_CONFIG.proactiveGuard.quietEnd),
      avoidRoundMinutes: boolOr(pg.avoidRoundMinutes, DEFAULT_CONFIG.proactiveGuard.avoidRoundMinutes),
      autoRemindWhenEmpty: boolOr(pg.autoRemindWhenEmpty, DEFAULT_CONFIG.proactiveGuard.autoRemindWhenEmpty),
      recentReplyGuardEnabled: boolOr(pg.recentReplyGuardEnabled, DEFAULT_CONFIG.proactiveGuard.recentReplyGuardEnabled),
      recentReplyCooldownMinutes: Math.floor(
        numOr(pg.recentReplyCooldownMinutes, DEFAULT_CONFIG.proactiveGuard.recentReplyCooldownMinutes, { min: 5, max: 240 }),
      ),
    },
    fallbackTarget: {
      enabled: boolOr(ft.enabled, DEFAULT_CONFIG.fallbackTarget.enabled),
      preferredChannel: typeof ft.preferredChannel === 'string' && ft.preferredChannel.trim()
        ? ft.preferredChannel.trim().toLowerCase()
        : DEFAULT_CONFIG.fallbackTarget.preferredChannel,
      preferredTargetId: typeof ft.preferredTargetId === 'string' ? ft.preferredTargetId.trim() : '',
    },
    fileGuard: {
      enabled: boolOr(fg.enabled, DEFAULT_CONFIG.fileGuard.enabled),
      workspaceDirs,
      protectedFiles,
    },
    keepAwake: {
      enabled: boolOr(ka.enabled, DEFAULT_CONFIG.keepAwake.enabled),
      preventDisplaySleep: boolOr(ka.preventDisplaySleep, DEFAULT_CONFIG.keepAwake.preventDisplaySleep),
      sidebarSleepDisplayButton: boolOr(
        ka.sidebarSleepDisplayButton,
        DEFAULT_CONFIG.keepAwake.sidebarSleepDisplayButton,
      ),
    },
    importantDates: {
      enabled: boolOr(idates.enabled, DEFAULT_CONFIG.importantDates.enabled),
      fileName: sanitizeSinglePathSegment(idates.fileName, DEFAULT_CONFIG.importantDates.fileName),
      windowDays: Math.floor(numOr(idates.windowDays, DEFAULT_CONFIG.importantDates.windowDays, { min: 1, max: 120 })),
    },
    diaryGuard: {
      enabled: boolOr(dg.enabled, DEFAULT_CONFIG.diaryGuard.enabled),
      dirName: sanitizeSinglePathSegment(dg.dirName, DEFAULT_CONFIG.diaryGuard.dirName),
      cutoffHour: Math.floor(numOr(dg.cutoffHour, DEFAULT_CONFIG.diaryGuard.cutoffHour, { min: 0, max: 8 })),
      lookbackDays: Math.floor(numOr(dg.lookbackDays, DEFAULT_CONFIG.diaryGuard.lookbackDays, { min: 1, max: 7 })),
      remindOnGoodnight: boolOr(dg.remindOnGoodnight, DEFAULT_CONFIG.diaryGuard.remindOnGoodnight),
    },
    sessionSwitchGuard: {
      enabled: boolOr(ssg.enabled, DEFAULT_CONFIG.sessionSwitchGuard.enabled),
      blockFallbackDelivery: boolOr(ssg.blockFallbackDelivery, DEFAULT_CONFIG.sessionSwitchGuard.blockFallbackDelivery),
      handoffPendingNotice: boolOr(ssg.handoffPendingNotice, DEFAULT_CONFIG.sessionSwitchGuard.handoffPendingNotice),
      autoCleanOldSchedules: boolOr(ssg.autoCleanOldSchedules, DEFAULT_CONFIG.sessionSwitchGuard.autoCleanOldSchedules),
      handoffRecentChat: boolOr(ssg.handoffRecentChat, DEFAULT_CONFIG.sessionSwitchGuard.handoffRecentChat),
      recentChatMaxTurns: Math.floor(
        numOr(ssg.recentChatMaxTurns, DEFAULT_CONFIG.sessionSwitchGuard.recentChatMaxTurns, { min: 2, max: 20 }),
      ),
      recentChatMaxAgeHours: Math.floor(
        numOr(ssg.recentChatMaxAgeHours, DEFAULT_CONFIG.sessionSwitchGuard.recentChatMaxAgeHours, { min: 1, max: 48 }),
      ),
    },
    toolErrorGuard: {
      enabled: boolOr(teg.enabled, DEFAULT_CONFIG.toolErrorGuard.enabled),
      inboundImageFormatGuard: boolOr(teg.inboundImageFormatGuard, DEFAULT_CONFIG.toolErrorGuard.inboundImageFormatGuard),
      readBeforeEditHint: boolOr(teg.readBeforeEditHint, DEFAULT_CONFIG.toolErrorGuard.readBeforeEditHint),
    },
  };
}

export function resolveLiveConfig(baseConfig) {
  if (!baseConfig?.configFile) return baseConfig;
  try {
    const raw = JSON.parse(readFileSync(baseConfig.configFile, 'utf8'));
    if (!isRecord(raw)) return baseConfig;
    return normalizeConfig({
      ...mergeConfigSections(baseConfig, raw),
      configFile: baseConfig.configFile,
    });
  } catch {
    return baseConfig;
  }
}

export function computeTypingDelayMs(text, typingConfig, random = Math.random) {
  if (!typingConfig?.enabled) {
    return typingConfig?.rateLimitFloorMs ?? 0;
  }
  const len = [...String(text ?? '')].length;
  const raw = typingConfig.baseDelayMs + len * typingConfig.msPerChar;
  const clamped = Math.min(typingConfig.maxDelayMs, Math.max(typingConfig.minDelayMs, raw));
  const ratio = typingConfig.jitterRatio ?? 0;
  if (ratio <= 0) return Math.round(clamped);
  const factor = 1 + (random() * 2 - 1) * ratio;
  return Math.max(0, Math.round(clamped * factor));
}

export function computeTailPauseMs(typingConfig, random = Math.random) {
  if (!typingConfig?.enabled || !typingConfig?.tailPauseEnabled) {
    return 0;
  }
  const base = Math.max(typingConfig.minDelayMs ?? 1200, typingConfig.baseDelayMs ?? 900);
  const max = typingConfig.maxDelayMs ?? 5500;
  const clamped = Math.min(max, Math.max(typingConfig.rateLimitFloorMs ?? 250, base));
  const ratio = typingConfig.jitterRatio ?? 0;
  if (ratio <= 0) return Math.round(clamped);
  const factor = 1 + (random() * 2 - 1) * ratio;
  return Math.max(0, Math.round(clamped * factor));
}

export function computePreReplyPauseMs(typingConfig, random = Math.random) {
  if (!typingConfig?.enabled || !typingConfig?.preReplyPauseEnabled) {
    return 0;
  }
  const min = Math.max(0, typingConfig.preReplyMinMs ?? 1200);
  const max = Math.max(min, typingConfig.preReplyMaxMs ?? 2400);
  return Math.round(min + random() * (max - min));
}

export function parseHhMmToMinutes(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function beijingDateParts(ts) {
  const utc8 = new Date(new Date(ts).getTime() + 480 * 60_000);
  const hours = utc8.getUTCHours();
  const minutes = utc8.getUTCMinutes();
  return {
    utc8,
    hours,
    minutes,
    minuteOfDay: hours * 60 + minutes,
    formatted: `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`,
  };
}

const BEIJING_WEEKDAYS = Object.freeze(['周日', '周一', '周二', '周三', '周四', '周五', '周六']);

function formatBeijingIsoDate(ts) {
  const { utc8 } = beijingDateParts(ts);
  const y = utc8.getUTCFullYear();
  const m = String(utc8.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc8.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatBeijingClock(ts) {
  const { utc8, formatted } = beijingDateParts(ts);
  const wd = BEIJING_WEEKDAYS[utc8.getUTCDay()] ?? '';
  return `${formatBeijingIsoDate(ts)} ${wd} ${formatted}`;
}

function isInTimeRange(ts, startHhMm, endHhMm) {
  const startMin = parseHhMmToMinutes(startHhMm);
  const endMin = parseHhMmToMinutes(endHhMm);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const { minuteOfDay } = beijingDateParts(ts);
  if (startMin < endMin) {
    return minuteOfDay >= startMin && minuteOfDay < endMin;
  }
  return minuteOfDay >= startMin || minuteOfDay < endMin;
}

export function buildBeijingClockHint(ts, clockConfig = DEFAULT_CONFIG.clockHint) {
  const base = `当前北京时间：${formatBeijingClock(ts)}（24小时制；请以此为准判断当下时段，勿将定时报文中的 UTC 时间或下文建议的下一次提醒时刻误当成当前时间）。`;
  const guardEnabled = clockConfig?.lateNightDateGuardEnabled !== false;
  const start = clockConfig?.lateNightStart ?? DEFAULT_CONFIG.clockHint.lateNightStart;
  const end = clockConfig?.lateNightEnd ?? DEFAULT_CONFIG.clockHint.lateNightEnd;
  if (guardEnabled && isInTimeRange(ts, start, end)) {
    const todayIso = formatBeijingIsoDate(ts);
    const tomorrowIso = formatBeijingIsoDate(new Date(ts).getTime() + 86_400_000);
    return `${base}【凌晨定闹钟防错日提醒】当前处于设定的熬夜凌晨时段（${start}～${end}），已过零点；对方若说“今晚/今天凌晨 X 点”且 X 点就在接下来几小时内，对应公历日期是今天 ${todayIso} 的凌晨，定闹钟前请务必核对日期，切勿误定到明天 ${tomorrowIso}！`;
  }
  return base;
}

export function isInQuietHours(ts, guardConfig) {
  if (!guardConfig?.quietHoursEnabled) return false;
  return isInTimeRange(ts, guardConfig.quietStart ?? '02:30', guardConfig.quietEnd ?? '11:30');
}

function avoidRoundMinute(ts, earliestTs, guardConfig, random) {
  const { minutes } = beijingDateParts(ts);
  if (minutes % 5 !== 0) return ts;
  const candidates = [-3, -2, -1, 1, 2, 3].map((offset) => ts + offset * 60_000)
    .filter((time) => time >= earliestTs && !isInQuietHours(time, guardConfig));
  const idx = Math.min(candidates.length - 1, Math.floor(random() * candidates.length));
  return candidates[idx] ?? ts;
}

export function computeNextProactiveTimestamp(nowTs, guardConfig, random = Math.random) {
  const cooldownMin = guardConfig?.cooldownMinutes ?? 180;
  const jitterSpan = guardConfig?.jitterMinutes ?? 15;
  const earliestTs = nowTs + Math.max(5, cooldownMin) * 60_000;
  let targetTs = earliestTs + Math.round(random() * jitterSpan) * 60_000;
  if (isInQuietHours(targetTs, guardConfig)) {
    const endMin = parseHhMmToMinutes(guardConfig.quietEnd ?? '11:30');
    const { minuteOfDay } = beijingDateParts(targetTs);
    const deltaMinutes = (endMin - minuteOfDay + 24 * 60) % (24 * 60);
    targetTs += deltaMinutes * 60_000;
    const bufferedTs = targetTs + (10 + Math.round(random() * 25)) * 60_000;
    if (!isInQuietHours(bufferedTs, guardConfig)) targetTs = bufferedTs;
  }
  return guardConfig?.avoidRoundMinutes === false ? targetTs : avoidRoundMinute(targetTs, earliestTs, guardConfig, random);
}

/**
 * Compute a proactive chat timestamp after the user explicitly says they are
 * going to sleep. Jumps to `quietEnd` (+10..35m jitter) during night/morning
 * hours even when `quietHoursEnabled` is off; falls back to ~3h+ for daytime naps.
 */
export function computeWakeUpProactiveTimestamp(nowTs, guardConfig, random = Math.random) {
  const cooldownMin = guardConfig?.cooldownMinutes ?? 180;
  const endMin = parseHhMmToMinutes(guardConfig?.quietEnd ?? '11:30');
  const earliestTs = nowTs + 60 * 60_000;
  let targetTs;
  if (endMin !== null) {
    const { minuteOfDay } = beijingDateParts(nowTs);
    const rawDelta = (endMin - minuteOfDay + 24 * 60) % (24 * 60);
    const deltaMinutes = rawDelta === 0 ? 24 * 60 : rawDelta;
    if (deltaMinutes >= 120 && deltaMinutes <= 840) {
      targetTs = nowTs + (deltaMinutes + 10 + Math.round(random() * 25)) * 60_000;
    }
  }
  if (!Number.isFinite(targetTs)) {
    const napMinutes = Math.max(180, cooldownMin) + 10 + Math.round(random() * 25);
    targetTs = nowTs + napMinutes * 60_000;
  }
  return guardConfig?.avoidRoundMinutes === false
    ? targetTs
    : avoidRoundMinute(targetTs, earliestTs, { ...guardConfig, quietHoursEnabled: false }, random);
}
