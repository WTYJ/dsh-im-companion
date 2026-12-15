import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { beijingDateParts } from './config.mjs';

const MAX_CHATS = 20;
const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_AGE_HOURS = 18;
const DEFAULT_FADE_AFTER_TURNS = 6;
const MAX_USER_CHARS = 80;
const MAX_ASSISTANT_CHARS = 90;

const STRIP_XML_BLOCKS_RE = /<(system-reminder|dsh_im_[a-z_]+)>[\s\S]*?<\/\1>/gi;
const IMAGE_CAPTION_LINE_RE = /^图片\s*\d+（原图文件：[^）]*）$/;
const IMAGE_ORIGINALS_NOTE_RE = /^(?:图片原文件已保存到工作区|Original images are saved in the workspace|Оригиналы изображений сохранены в рабочей области)/;
const BARE_IMAGE_PLACEHOLDERS = new Set([
  '请分析这张图片。',
  'Analyze this image.',
  'Проанализируйте это изображение.',
]);

function chatKey(botId, conversationKey) {
  if (!botId || !conversationKey) return null;
  return `${botId}\u0000${conversationKey}`;
}

function cleanLine(text, maxChars) {
  if (typeof text !== 'string') return '';
  const collapsed = text
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  const chars = [...collapsed];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : collapsed;
}

export function summarizeUserContents(contents, { sawProactive = false, maxChars = MAX_USER_CHARS } = {}) {
  const list = Array.isArray(contents) ? contents : (contents ? [contents] : []);
  let hasImage = false;
  const pieces = [];

  for (const content of list) {
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === 'image') {
          hasImage = true;
          continue;
        }
        if (part?.type !== 'text' || typeof part.text !== 'string') continue;
        const stripped = part.text.replace(STRIP_XML_BLOCKS_RE, '').trim();
        if (!stripped) continue;
        for (const rawLine of stripped.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          if (IMAGE_CAPTION_LINE_RE.test(line) || IMAGE_ORIGINALS_NOTE_RE.test(line)) continue;
          if (BARE_IMAGE_PLACEHOLDERS.has(line)) {
            hasImage = true;
            continue;
          }
          pieces.push(line);
        }
      }
    } else if (typeof content === 'string') {
      const stripped = content.replace(STRIP_XML_BLOCKS_RE, '').trim();
      if (stripped && !BARE_IMAGE_PLACEHOLDERS.has(stripped)) {
        pieces.push(stripped);
      } else if (BARE_IMAGE_PLACEHOLDERS.has(stripped)) {
        hasImage = true;
      }
    }
  }

  const joined = cleanLine(pieces.join(' '), maxChars);
  if (joined) return hasImage ? `[图片] ${joined}` : joined;
  if (hasImage) return '（发了一张图片）';
  return sawProactive ? '（主动问候）' : '';
}

export function summarizeAssistantParts(parts, { maxChars = MAX_ASSISTANT_CHARS } = {}) {
  const list = Array.isArray(parts) ? parts : (parts ? [parts] : []);
  const seen = new Set();
  const cleaned = [];
  for (const raw of list) {
    const line = cleanLine(raw, maxChars);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    cleaned.push(line);
  }
  return cleanLine(cleaned.join(' / '), maxChars);
}

function formatBeijingShort(ts) {
  const { utc8, formatted } = beijingDateParts(ts);
  const m = String(utc8.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc8.getUTCDate()).padStart(2, '0');
  return `${m}-${d} ${formatted}`;
}

export function countCompletedTurns(events) {
  if (!Array.isArray(events)) return 0;
  let count = 0;
  for (const ev of events) {
    if (ev?.type !== 'turn/end') continue;
    const reason = ev.data?.reason;
    if ((reason?.kind ?? reason) === 'completed') count += 1;
  }
  return count;
}

export function createRecentChatTracker({ stateFile = null, nowFn = Date.now } = {}) {
  const chats = new Map();

  if (stateFile) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (loaded?.version === 1 && loaded.chats && typeof loaded.chats === 'object') {
        for (const [key, entry] of Object.entries(loaded.chats)) {
          if (!Array.isArray(entry?.turns)) continue;
          const valid = entry.turns.filter(
            (t) => t && typeof t.sessionId === 'string' && Number.isFinite(t.ts) && typeof t.assistant === 'string' && t.assistant,
          );
          if (valid.length > 0) chats.set(key, { turns: valid });
        }
      }
    } catch {
      // Missing or corrupted file starts empty cleanly.
    }
  }

  const persist = () => {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      const obj = Object.fromEntries(chats.entries());
      writeFileSync(stateFile, `${JSON.stringify({ version: 1, chats: obj }, null, 2)}\n`, 'utf8');
    } catch {
      // Best-effort persistence; in-memory state still works.
    }
  };

  const pruneTurns = (turns, now, maxTurns, maxAgeHours) => {
    const cutoff = now - Math.max(1, maxAgeHours) * 3_600_000;
    const fresh = turns.filter((t) => Number.isFinite(t.ts) && t.ts >= cutoff);
    const limit = Math.max(1, Math.min(20, Math.floor(maxTurns)));
    return fresh.slice(-limit);
  };

  return {
    recordTurn({
      botId,
      conversationKey,
      sessionId,
      sawProactive = false,
      userContents = [],
      assistantParts = [],
      maxTurns = DEFAULT_MAX_TURNS,
      maxAgeHours = DEFAULT_MAX_AGE_HOURS,
    }) {
      const key = chatKey(botId, conversationKey);
      if (!key || !sessionId) return false;
      const assistant = summarizeAssistantParts(assistantParts);
      if (!assistant) return false;
      const user = summarizeUserContents(userContents, { sawProactive });
      if (!user) return false;

      const now = nowFn();
      const prev = chats.get(key)?.turns ?? [];
      const next = pruneTurns(
        [...prev, { sessionId, ts: now, user, assistant }],
        now,
        maxTurns,
        maxAgeHours,
      );
      chats.delete(key);
      chats.set(key, { turns: next });
      while (chats.size > MAX_CHATS) {
        const oldest = chats.keys().next().value;
        if (oldest === undefined) break;
        chats.delete(oldest);
      }
      persist();
      return true;
    },

    getPreviousSessionTurns({
      botId,
      conversationKey,
      currentSessionId,
      maxTurns = DEFAULT_MAX_TURNS,
      maxAgeHours = DEFAULT_MAX_AGE_HOURS,
    }) {
      const key = chatKey(botId, conversationKey);
      if (!key || !currentSessionId) return [];
      const entry = chats.get(key);
      if (!entry?.turns?.length) return [];
      const fresh = pruneTurns(entry.turns, nowFn(), maxTurns, maxAgeHours);
      return fresh.filter((t) => t.sessionId !== currentSessionId);
    },

    buildHandoffHint({
      botId,
      conversationKey,
      currentSessionId,
      currentCompletedTurns = 0,
      maxTurns = DEFAULT_MAX_TURNS,
      maxAgeHours = DEFAULT_MAX_AGE_HOURS,
      fadeAfterTurns = DEFAULT_FADE_AFTER_TURNS,
    }) {
      if (currentCompletedTurns >= fadeAfterTurns) return null;
      const prevTurns = this.getPreviousSessionTurns({
        botId,
        conversationKey,
        currentSessionId,
        maxTurns,
        maxAgeHours,
      });
      if (prevTurns.length === 0) return null;
      const lines = prevTurns.map((t) => `- ${formatBeijingShort(t.ts)} 对方：${t.user} ｜ 我：${t.assistant}`);
      return [
        '【上一会话近期聊天交接（切勿重复询问已聊过的问题）】',
        '刚才切换了新会话，以下是切会话前最近聊过的客观摘要（北京时间；仅作短期事实衔接，保持当下自然语气即可，不必复述或提及交接本身）：',
        ...lines,
      ].join('\n');
    },
  };
}
