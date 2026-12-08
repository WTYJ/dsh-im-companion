import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isInQuietHours } from './config.mjs';

export const PROACTIVE_MARKER = '[DSH IM COMPANION PROACTIVE V1]';
const LEGACY_SCOPE = 'legacy';
const BATCH_HEADER = '[SCHEDULE REMINDER BATCH]';

function isManagedProactivePrompt(prompt) {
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
      return { managed: isManagedProactivePrompt(prompt) };
    }
    if (lines[0] === BATCH_HEADER && lines.length === 3 && lines[2].startsWith('reminders_json: ')) {
      const entries = JSON.parse(lines[2].slice('reminders_json: '.length));
      if (!Array.isArray(entries) || !entries.length
        || !entries.every((entry) => typeof entry?.schedule_id === 'string'
          && typeof entry.occurrence_at === 'string' && typeof entry.reminder_prompt === 'string')) return null;
      const ordinary = entries.filter((entry) => !isManagedProactivePrompt(entry.reminder_prompt));
      return { managed: ordinary.length === 0, ordinary, framing: lines[1], hasManaged: ordinary.length < entries.length };
    }
  } catch {
    // Unrecognized framing is passed through as an ordinary reminder.
  }
  return null;
}

export function isManagedProactiveMessage(message) {
  return scheduleFrame(message)?.managed === true;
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

  const stateFor = (scope, sessionId) => {
    const state = states.get(scope);
    if (state) return state;
    const legacy = states.get(LEGACY_SCOPE);
    if (scope !== LEGACY_SCOPE && sessionId && legacy?.lastCountedTurnKey?.startsWith(`${sessionId}\u0000`)) {
      states.delete(LEGACY_SCOPE);
      states.set(scope, legacy);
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
      const state = stateFor(scope, sessionId);
      const changed = state.unrepliedCount !== 0;
      states.set(scope, { ...state, unrepliedCount: 0, lastUserReplyAt: nowFn() });
      if (changed) persist();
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
      const activeScope = activeTurns.get(turnKey) ?? scope;
      const state = stateFor(activeScope, sessionId);
      if (!guardConfig?.enabled || (turnKey && state.lastCountedTurnKey === turnKey)) {
        return { allowed: true, reason: null, state: { ...state } };
      }
      const now = nowFn();
      const pendingTurn = pending.get(activeScope);
      const reject = (reason) => ({ allowed: false, reason, state: { ...state } });
      if (pendingTurn && pendingTurn !== turnKey) return reject('another proactive turn is in progress');
      if (!(commit && pendingTurn === turnKey) && isInQuietHours(now, guardConfig)) {
        return reject(`quiet hours active (${guardConfig.quietStart ?? '02:30'}~${guardConfig.quietEnd ?? '11:30'})`);
      }
      if (state.unrepliedCount >= guardConfig.maxUnreplied) {
        return reject(`unreplied limit reached (${state.unrepliedCount}/${guardConfig.maxUnreplied})`);
      }
      const cooldownMs = guardConfig.cooldownMinutes * 60_000;
      if (state.lastProactiveAt !== null && now - state.lastProactiveAt < cooldownMs) {
        return reject(`proactive cooldown active (${Math.ceil((cooldownMs - now + state.lastProactiveAt) / 60_000)} min remaining)`);
      }
      if (commit) {
        const updated = { ...state, unrepliedCount: state.unrepliedCount + 1, lastProactiveAt: now, lastCountedTurnKey: turnKey || null };
        states.set(activeScope, updated);
        if (pendingTurn === turnKey) pending.delete(activeScope);
        persist();
        return { allowed: true, reason: null, state: { ...updated } };
      }
      if (reserve && turnKey) {
        pending.set(activeScope, turnKey);
        activeTurns.set(turnKey, activeScope);
      }
      return { allowed: true, reason: null, state: { ...state } };
    },
  };
}
