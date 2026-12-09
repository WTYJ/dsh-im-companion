import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const BEIJING_OFFSET_HOURS = 8;
const MAX_STORED_DAYS_PER_WORKSPACE = 14;
const GOODNIGHT_RE = /(晚安|去睡|睡觉了|睡觉啦|睡啦|先睡|准备睡|真睡了|困死了.*睡|熬不住.*睡|good\s*night)/i;
const BEDTIME_UPDATE_GRACE_MS = 20 * 60_000;

export function sanitizeDiaryDirName(raw, fallback = '日记') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed
    || isAbsolute(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed === '.'
    || trimmed === '..'
    || /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

/**
 * Compute the Beijing-time (UTC+8) "diary day" (`YYYY-MM-DD`) using an
 * overnight cutoff hour (default `4` -> `00:00~03:59` belongs to the previous day).
 * Immune to host timezone / DST.
 */
export function diaryDateOf(tsMs = Date.now(), cutoffHour = 4) {
  const safeCutoff = Number.isFinite(Number(cutoffHour))
    ? Math.min(8, Math.max(0, Math.floor(Number(cutoffHour))))
    : 4;
  const shiftedMs = Number(tsMs) + (BEIJING_OFFSET_HOURS - safeCutoff) * 3_600_000;
  return new Date(shiftedMs).toISOString().slice(0, 10);
}

export function previousDiaryDates(todayDateStr, lookbackDays = 3) {
  if (typeof todayDateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(todayDateStr)) return [];
  const count = Math.min(7, Math.max(1, Math.floor(Number(lookbackDays) || 3)));
  const baseMs = Date.parse(`${todayDateStr}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return [];
  const dates = [];
  for (let offset = count; offset >= 1; offset -= 1) {
    dates.push(new Date(baseMs - offset * 86_400_000).toISOString().slice(0, 10));
  }
  return dates;
}

export function resolveSafeDiaryDir(workspaceDir, dirName = '日记') {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return null;
  const safeName = sanitizeDiaryDirName(dirName, '');
  if (!safeName) return null;
  try {
    if (!lstatSync(workspaceDir).isDirectory()) return null;
    const root = realpathSync(workspaceDir);
    const candidate = resolve(root, safeName);
    const rel = relative(root, candidate);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    if (!existsSync(candidate)) return null;
    const st = lstatSync(candidate);
    if (!st.isDirectory()) return null;
    const realTarget = realpathSync(candidate);
    const realRel = relative(root, realTarget);
    if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function diaryFileStat(diaryDir, dateStr) {
  if (!diaryDir || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  try {
    const filePath = resolve(diaryDir, `${dateStr}.md`);
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    return st;
  } catch {
    return null;
  }
}

function isRealUserEventSource(source) {
  if (!source || typeof source !== 'object') return false;
  const kind = String(source.kind ?? '').toLowerCase();
  if (!kind || kind === 'schedule' || kind === 'system' || kind === 'tool' || kind === 'assistant') return false;
  return true;
}

export function collectChattedDiaryDaysFromEvents(events, cutoffHour = 4) {
  const days = new Set();
  if (!Array.isArray(events)) return days;
  for (const ev of events) {
    if (ev?.type !== 'user/message') continue;
    const src = ev.data?.source ?? ev.data?.message?.source;
    if (!isRealUserEventSource(src)) continue;
    const rawTs = ev.time ?? ev.timestamp ?? ev.createdAt ?? ev.data?.timestamp ?? ev.data?.message?.timestamp;
    const tsMs = typeof rawTs === 'number' ? rawTs : (typeof rawTs === 'string' ? Date.parse(rawTs) : NaN);
    if (!Number.isFinite(tsMs)) continue;
    days.add(diaryDateOf(tsMs, cutoffHour));
  }
  return days;
}

export function isGoodnightText(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120) return false;
  return GOODNIGHT_RE.test(trimmed);
}

function workspaceKeyOf(workspaceDir) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return null;
  try {
    return realpathSync(workspaceDir.trim());
  } catch {
    return resolve(workspaceDir.trim());
  }
}

export function createDiaryActivityTracker({ stateFile = null, nowFn = Date.now } = {}) {
  const workspaces = new Map();

  if (stateFile) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (loaded?.version === 1 && loaded.workspaces && typeof loaded.workspaces === 'object') {
        for (const [key, list] of Object.entries(loaded.workspaces)) {
          if (!Array.isArray(list)) continue;
          const valid = [...new Set(list.filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))]
            .sort()
            .slice(-MAX_STORED_DAYS_PER_WORKSPACE);
          if (valid.length > 0) workspaces.set(key, valid);
        }
      }
    } catch {
      // Missing or unreadable state starts empty.
    }
  }

  const persist = () => {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      const payload = {
        version: 1,
        workspaces: Object.fromEntries(workspaces),
      };
      writeFileSync(stateFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch {
      // In-memory state remains active even if disk write fails.
    }
  };

  return {
    recordActivity(workspaceDir, cutoffHour = 4, tsMs = nowFn()) {
      const key = workspaceKeyOf(workspaceDir);
      if (!key || !Number.isFinite(Number(tsMs))) return null;
      const day = diaryDateOf(tsMs, cutoffHour);
      const list = workspaces.get(key) ?? [];
      if (list.includes(day)) return day;
      const updated = [...list, day].sort().slice(-MAX_STORED_DAYS_PER_WORKSPACE);
      workspaces.set(key, updated);
      persist();
      return day;
    },
    getDays(workspaceDir) {
      const key = workspaceKeyOf(workspaceDir);
      if (!key) return new Set();
      return new Set(workspaces.get(key) ?? []);
    },
  };
}

export function buildDiaryGuardHint({
  workspaceDir,
  config,
  nowMs = Date.now(),
  events = [],
  latestUserText = '',
  recordedDays = null,
} = {}) {
  if (!config?.enabled) return null;
  const dirName = sanitizeDiaryDirName(config.dirName, '日记');
  const diaryDir = resolveSafeDiaryDir(workspaceDir, dirName);
  if (!diaryDir) return null;

  const cutoffHour = config.cutoffHour ?? 4;
  const lookbackDays = config.lookbackDays ?? 3;
  const todayDate = diaryDateOf(nowMs, cutoffHour);

  const chattedDays = collectChattedDiaryDaysFromEvents(events, cutoffHour);
  if (recordedDays) {
    for (const d of recordedDays) chattedDays.add(d);
  }

  const missingPastDays = previousDiaryDates(todayDate, lookbackDays)
    .filter((day) => chattedDays.has(day) && !diaryFileStat(diaryDir, day));

  const hints = [];

  if (missingPastDays.length > 0) {
    const fileList = missingPastDays.map((d) => `${dirName}/${d}.md`).join('、');
    hints.push(
      `【日记漏写提醒】检测到近几天有过真实聊天但尚未写入对应日记：${fileList}。请在本轮顺手将仍记得的真实聊天内容补写入对应日记文件（记不清的细节不要编造），写完后下一轮该提醒会自动消失；写完无需在聊天中汇报。`,
    );
  }

  if (config.remindOnGoodnight !== false && isGoodnightText(latestUserText)) {
    const todayStat = diaryFileStat(diaryDir, todayDate);
    const needsUpdate = !todayStat || (nowMs - todayStat.mtimeMs > BEDTIME_UPDATE_GRACE_MS);
    if (needsUpdate) {
      const action = todayStat ? '追加' : '写入';
      hints.push(
        `【睡前日记提醒】检测到对方准备休息，且今日（按凌晨 ${String(cutoffHour).padStart(2, '0')}:00 日界线归属 ${todayDate}）的日记「${dirName}/${todayDate}.md」尚未${action}近期内容。请在本轮先顺手将今天真实聊过的内容${action}该文件，再自然回复道别（无需提写日记这件事）。`,
      );
    }
  }

  return hints.length > 0 ? hints.join('\n') : null;
}
