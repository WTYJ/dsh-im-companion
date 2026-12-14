import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isInQuietHours } from './config.mjs';

export const PROACTIVE_MARKER = '[DSH IM COMPANION PROACTIVE V1]';
const LEGACY_SCOPE = 'legacy';
const BATCH_HEADER = '[SCHEDULE REMINDER BATCH]';

export function isManagedProactivePrompt(prompt) {
  return typeof prompt === 'string' && prompt.startsWith(`${PROACTIVE_MARKER}\n`);
}

function scheduleFrame(message) {
  if (message?.source?.kind !== 'schedule') return null;
  const block = typeof message.content === 'string' ? message.content : message.content?.[0]?.text;
  if (typeof block !== 'string' || (Array.isArray(message.content) && message.content.length !== 1)) return null;
  const lines = block.split('\n');
  try {
    if (lines[0] === '[SCHEDULE REMINDER]' && lines.length === 5 && lines[4].startsWith('reminder_prompt_json: ')) {
      const prompt = JSON.parse(lines[4].slice('reminder_prompt_json: '.length));
      let scheduleId = null;
      if (lines[2]?.startsWith('schedule_id_json: ')) {
        const parsedId = JSON.parse(lines[2].slice('schedule_id_json: '.length));
        if (typeof parsedId === 'string' && parsedId) scheduleId = parsedId;
      }
      return { managed: isManagedProactivePrompt(prompt), scheduleIds: scheduleId ? [scheduleId] : [] };
    }
    if (lines[0] === BATCH_HEADER && lines.length === 3 && lines[2].startsWith('reminders_json: ')) {
      const entries = JSON.parse(lines[2].slice('reminders_json: '.length));
      if (!Array.isArray(entries) || !entries.length
        || !entries.every((entry) => typeof entry?.schedule_id === 'string'
          && typeof entry.occurrence_at === 'string' && typeof entry.reminder_prompt === 'string')) return null;
      const managedEntries = entries.filter((entry) => isManagedProactivePrompt(entry.reminder_prompt));
      const ordinary = entries.filter((entry) => !isManagedProactivePrompt(entry.reminder_prompt));
      return {
        managed: ordinary.length === 0,
        ordinary,
        framing: lines[1],
        hasManaged: ordinary.length < entries.length,
        scheduleIds: managedEntries.map((entry) => entry.schedule_id),
      };
    }
  } catch {
    // Unrecognized framing is passed through as an ordinary reminder.
  }
  return null;
}

export function isManagedProactiveMessage(message) {
  return scheduleFrame(message)?.managed === true;
}

export function extractManagedScheduleIds(messages) {
  const ids = new Set();
  if (!Array.isArray(messages)) return ids;
  for (const message of messages) {
    const frame = scheduleFrame(message);
    if (!frame || (!frame.managed && !frame.hasManaged)) continue;
    for (const id of frame.scheduleIds ?? []) {
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return ids;
}

export function withoutManagedProactiveMessages(messages) {
  return messages.flatMap((message) => {
    const frame = scheduleFrame(message);
    if (!frame) return [message];
    if (frame.managed) return [];
    if (!frame.hasManaged) return [message];
    const text = [BATCH_HEADER, frame.framing, `reminders_json: ${JSON.stringify(frame.ordinary)}`].join('\n');
    return [{
      ...message,
      content: typeof message.content === 'string' ? text : [{ ...message.content[0], text }],
    }];
  });
}

export function proactiveScope(sessionId, described, fallbackRoute = null) {
  if (described?.botId && described.conversationKey) {
    return JSON.stringify(['chat', described.botId, described.conversationKey]);
  }
  if (fallbackRoute?.usedFallback) {
    return JSON.stringify(['target', fallbackRoute.botId, fallbackRoute.targetOrDraft]);
  }
  return sessionId ? JSON.stringify(['session', sessionId]) : LEGACY_SCOPE;
}

function readState(raw) {
  return {
    unrepliedCount: Number.isInteger(raw?.unrepliedCount) && raw.unrepliedCount >= 0 ? raw.unrepliedCount : 0,
    lastProactiveAt: Number.isFinite(raw?.lastProactiveAt) ? raw.lastProactiveAt : null,
    lastUserReplyAt: Number.isFinite(raw?.lastUserReplyAt) ? raw.lastUserReplyAt : null,
    lastCountedTurnKey: typeof raw?.lastCountedTurnKey === 'string' ? raw.lastCountedTurnKey : null,
    lastSessionId: typeof raw?.lastSessionId === 'string' && raw.lastSessionId ? raw.lastSessionId : null,
  };
}

export function createProactiveStateTracker({ stateFile = null, nowFn = Date.now } = {}) {
  const states = new Map();
  const pending = new Map();
  const activeTurns = new Map();
  if (stateFile) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (loaded?.version === 2 && loaded.chats && typeof loaded.chats === 'object') {
        for (const [key, value] of Object.entries(loaded.chats)) states.set(key, readState(value));
      } else if (loaded && typeof loaded === 'object') {
        states.set(LEGACY_SCOPE, readState(loaded));
      }
    } catch {
      // Missing or unreadable state starts empty.
    }
  }

  const persist = () => {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, `${JSON.stringify({ version: 2, chats: Object.fromEntries(states) }, null, 2)}\n`, 'utf8');
    } catch {
      // In-memory counters still apply while the Host is running.
    }
  };

  const canonicalScope = (scope, sessionId) => {
    if (sessionId && scope === JSON.stringify(['session', sessionId])) {
      for (const [key, entry] of states.entries()) {
        if (!key.startsWith('["chat",') && !key.startsWith('["target",')) continue;
        if (entry.lastSessionId === sessionId || entry.lastCountedTurnKey?.startsWith(`${sessionId}\u0000`)) {
          return key;
        }
      }
    }
    return scope;
  };

  const stateFor = (scope, sessionId) => {
    const resolved = canonicalScope(scope, sessionId);
    const state = states.get(resolved);
    if (state) return state;
    const legacy = states.get(LEGACY_SCOPE);
    if (resolved !== LEGACY_SCOPE && sessionId && legacy?.lastCountedTurnKey?.startsWith(`${sessionId}\u0000`)) {
      states.delete(LEGACY_SCOPE);
      states.set(resolved, legacy);
      persist();
      return legacy;
    }
    return readState(null);
  };

  const getSummary = () => {
    let unrepliedCount = 0;
    let lastProactiveAt = null;
    let lastUserReplyAt = null;
    for (const state of states.values()) {
      unrepliedCount = Math.max(unrepliedCount, state.unrepliedCount);
      if ((state.lastProactiveAt ?? 0) > (lastProactiveAt ?? 0)) lastProactiveAt = state.lastProactiveAt;
      if ((state.lastUserReplyAt ?? 0) > (lastUserReplyAt ?? 0)) lastUserReplyAt = state.lastUserReplyAt;
    }
    return { unrepliedCount, lastProactiveAt, lastUserReplyAt };
  };

  return {
    getState(scope = LEGACY_SCOPE, sessionId) {
      return { ...stateFor(scope, sessionId) };
    },
    getSummary,
    reset() {
      states.clear();
      persist();
      return getSummary();
    },
    onUserTurn(scope = LEGACY_SCOPE, sessionId) {
      const resolvedScope = canonicalScope(scope, sessionId);
      const state = stateFor(resolvedScope, sessionId);
      const now = nowFn();
      const shouldPersist = state.unrepliedCount !== 0
        || state.lastUserReplyAt === null
        || Math.abs(now - state.lastUserReplyAt) >= 5_000
        || (Boolean(sessionId) && state.lastSessionId !== sessionId);
      states.set(resolvedScope, {
        ...state,
        unrepliedCount: 0,
        lastUserReplyAt: now,
        ...(sessionId ? { lastSessionId: sessionId } : {}),
      });
      if (shouldPersist) persist();
    },
    scopeForTurn(turnKey) {
      return activeTurns.get(turnKey);
    },
    releaseProactive(turnKey) {
      const scope = activeTurns.get(turnKey);
      activeTurns.delete(turnKey);
      if (scope && pending.get(scope) === turnKey) pending.delete(scope);
    },
    checkOrCommitProactive(turnKey, guardConfig, { commit = false, reserve = false, scope = LEGACY_SCOPE } = {}) {
      const sessionId = turnKey?.split('\u0000', 1)[0];
      const activeScope = activeTurns.get(turnKey) ?? canonicalScope(scope, sessionId);
      const state = stateFor(activeScope, sessionId);
      if (!guardConfig?.enabled || (turnKey && state.lastCountedTurnKey === turnKey)) {
        return { allowed: true, reason: null, code: null, state: { ...state } };
      }
      const now = nowFn();
      const pendingTurn = pending.get(activeScope);
      const reject = (reason, code = null) => ({ allowed: false, reason, code, state: { ...state } });
      if (pendingTurn && pendingTurn !== turnKey) return reject('another proactive turn is in progress', 'in_progress');
      if (!(commit && pendingTurn === turnKey) && isInQuietHours(now, guardConfig)) {
        return reject(`quiet hours active (${guardConfig.quietStart ?? '02:30'}~${guardConfig.quietEnd ?? '11:30'})`, 'quiet_hours');
      }
      if (state.unrepliedCount >= guardConfig.maxUnreplied) {
        return reject(`unreplied limit reached (${state.unrepliedCount}/${guardConfig.maxUnreplied})`, 'unreplied_limit');
      }
      const recentReplyCooldownMs = (guardConfig.recentReplyCooldownMinutes ?? 45) * 60_000;
      if (
        !(commit && pendingTurn === turnKey)
        && guardConfig.recentReplyGuardEnabled === true
        && recentReplyCooldownMs > 0
        && state.lastUserReplyAt !== null
        && now - state.lastUserReplyAt < recentReplyCooldownMs
      ) {
        return reject(
          `user chatted recently (${Math.ceil((recentReplyCooldownMs - now + state.lastUserReplyAt) / 60_000)} min remaining)`,
          'recent_user_reply',
        );
      }
      const cooldownMs = guardConfig.cooldownMinutes * 60_000;
      if (state.lastProactiveAt !== null && now - state.lastProactiveAt < cooldownMs) {
        return reject(`proactive cooldown active (${Math.ceil((cooldownMs - now + state.lastProactiveAt) / 60_000)} min remaining)`, 'cooldown');
      }
      if (commit) {
        const updated = {
          ...state,
          unrepliedCount: state.unrepliedCount + 1,
          lastProactiveAt: now,
          lastCountedTurnKey: turnKey || null,
          ...(sessionId ? { lastSessionId: sessionId } : {}),
        };
        states.set(activeScope, updated);
        if (pendingTurn === turnKey) pending.delete(activeScope);
        persist();
        return { allowed: true, reason: null, code: null, state: { ...updated } };
      }
      if (reserve && turnKey) {
        pending.set(activeScope, turnKey);
        activeTurns.set(turnKey, activeScope);
      }
      return { allowed: true, reason: null, code: null, state: { ...state } };
    },
  };
}
