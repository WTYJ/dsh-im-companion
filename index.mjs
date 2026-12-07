import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import {
  beijingDateParts,
  computeNextProactiveTimestamp,
  computePreReplyPauseMs,
  computeTailPauseMs,
  computeTypingDelayMs,
  isInQuietHours,
  normalizeConfig,
  resolveLiveConfig,
} from './config.mjs';
import { draftTargetFromConversation } from './route.mjs';
import { createKeepAwakeManager } from './keep-awake.mjs';
import { scanImportantDates } from './lunar.mjs';
import { buildQqFaceHint } from './qq-face.mjs';

export const name = 'dsh-im-companion';
export const inject = ['webServer'];
export const SETTINGS_ROUTE = '/dsh-im-companion/settings';

const PKG_META = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return Object.freeze({
      name: pkg.name || name,
      version: pkg.version || '',
      license: pkg.license || 'MIT',
      homepage: pkg.homepage || 'https://github.com/WTYJ/dsh-im-companion',
    });
  } catch {
    return Object.freeze({
      name,
      version: '',
      license: 'MIT',
      homepage: 'https://github.com/WTYJ/dsh-im-companion',
    });
  }
})();

const STICKER_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const IM_RPC_PREFIX_RE = /^(qq|feishu|wechat|wecom|telegram|matrix|discord|slack|dingtalk)-/i;

function isImMessageSource(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.kind === 'plugin:dsh-im') return true;
  return typeof source.rpcId === 'string' && IM_RPC_PREFIX_RE.test(source.rpcId);
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

export function latestUserMessageTextOf(agent) {
  const events = snapshotEventsOf(agent);
  if (events.length === 0) return '';

  let lastEndIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end') {
      lastEndIdx = i;
      break;
    }
  }

  const parts = [];
  for (let i = lastEndIdx + 1; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type === 'user/message') {
      const src = ev.data?.source;
      if (src?.kind === 'user' || src === undefined) {
        const text = extractContentText(ev.data?.content ?? ev.data?.message?.content);
        if (text) parts.push(text);
      }
      continue;
    }
    if (ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)) {
      for (const msg of ev.data.inserted) {
        const src = msg?.source;
        if (src?.kind === 'user' || src === undefined) {
          const text = extractContentText(msg?.content);
          if (text) parts.push(text);
        }
      }
    }
  }
  return parts.join('\n');
}

function hasImSignalInAgent(agent) {
  const events = snapshotEventsOf(agent);
  const start = Math.max(0, events.length - 40);
  for (let i = events.length - 1; i >= start; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'user/message' && isImMessageSource(ev.data?.source)) {
      return true;
    }
  }
  return false;
}

function normalizePathKey(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return null;
  try {
    return resolve(dirPath.trim()).replace(/[\\/]+$/, '');
  } catch {
    return dirPath.trim().replace(/[\\/]+$/, '');
  }
}

function isConfiguredProtectedWorkspace(workspaceDir, fileGuardConfig) {
  const target = normalizePathKey(workspaceDir);
  if (!target) return false;
  const configured = [
    ...(Array.isArray(fileGuardConfig?.workspaceDirs) ? fileGuardConfig.workspaceDirs : []),
    join(homedir(), '.dsh', 'im'),
  ];
  for (const dir of configured) {
    const norm = normalizePathKey(dir);
    if (norm && norm === target) return true;
  }
  return false;
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.sessionId ?? session?.header?.id;
  return typeof id === 'string' && id ? id : null;
}

function workspaceOf(agent) {
  const candidates = [
    agent?.workspace,
    agent?.cwd,
    agent?.session?.workspace,
    agent?.session?.cwd,
    agent?.session?.header?.cwd,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) return item.trim();
  }
  return null;
}

function snapshotEventsOf(agent) {
  const events = typeof agent?.session?.snapshotEvents === 'function'
    ? agent.session.snapshotEvents()
    : agent?.session?.events;
  return Array.isArray(events) ? events : [];
}

function currentTurnOf(agent) {
  const events = snapshotEventsOf(agent);
  let turn = 0;
  for (const event of events) {
    if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn)) {
      turn = event.data.turn;
    }
  }
  return turn;
}

export function classifyCurrentTurn(agent) {
  const events = snapshotEventsOf(agent);
  if (events.length === 0) return 'user';
  let lastTurnStartIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/start') {
      lastTurnStartIdx = i;
      break;
    }
  }
  const slice = lastTurnStartIdx >= 0 ? events.slice(lastTurnStartIdx + 1) : events;
  let sawScheduleOrNotice = false;
  let sawRealUser = false;
  for (const ev of slice) {
    if (ev?.type !== 'user/message') continue;
    const src = ev.data?.source;
    if (src?.kind === 'schedule' || src?.form === 'notice') {
      sawScheduleOrNotice = true;
    } else if (src?.kind === 'user' || src === undefined) {
      sawRealUser = true;
    }
  }
  if (sawRealUser) return 'user';
  if (sawScheduleOrNotice) return 'proactive';
  return 'user';
}

/**
 * Detect whether the model's most recent casual assistant reply packed multiple
 * short paragraphs into a single bubble via blank lines (`\n\n`) instead of
 * calling `im_send_bubbles`, so we can inject a gentle one-turn drift reminder.
 */
export function detectMultiBubbleDrift(agent) {
  const events = snapshotEventsOf(agent);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type !== 'assistant/message') continue;
    const content = ev.data?.message?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((c) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim())
      .map((c) => c.text.trim())
      .join('\n')
      .trim();
    if (!text) continue;
    if (!/\n\s*\n/.test(text)) return false;
    // Ignore structured technical/long-form replies (code blocks, markdown lists/headings, long essays)
    if (text.length > 260) return false;
    if (text.includes('```')) return false;
    if (/^\s*(#{1,6}\s|[-*•]\s|\d+[.)、]\s)/m.test(text)) return false;
    const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    return paras.length >= 2 && paras.length <= 4;
  }
  return false;
}

/**
 * Detect whether the model has locked into emitting the exact same number of
 * bubbles across the last `streakLength` completed turns (e.g. a monotonous
 * 3-bubble template every single turn), so we can nudge it to vary rhythm.
 */
export function detectBubbleCountMonotony(agent, { streakLength = 3 } = {}) {
  const events = snapshotEventsOf(agent);
  if (events.length === 0) return { monotonous: false, repeatedCount: null, streak: 0 };

  const completedCounts = [];
  let inTurn = false;
  let leadingBubbles = 0;
  let hasFinalText = false;

  const flushTurn = () => {
    if (inTurn && hasFinalText) {
      completedCounts.push(leadingBubbles + 1);
    }
    inTurn = false;
    leadingBubbles = 0;
    hasFinalText = false;
  };

  for (const ev of events) {
    if (ev?.type === 'turn/start') {
      flushTurn();
      inTurn = true;
      continue;
    }
    if (!inTurn) continue;

    if (ev?.type === 'tool/call' && ev.data?.name === 'im_send_bubbles') {
      try {
        const parsed = typeof ev.data.arguments === 'string'
          ? JSON.parse(ev.data.arguments)
          : ev.data.arguments;
        if (Array.isArray(parsed?.messages)) {
          leadingBubbles += parsed.messages.length;
        }
      } catch {
        // ignore malformed arguments
      }
      continue;
    }

    if (ev?.type === 'assistant/message') {
      const content = ev.data?.message?.content;
      if (Array.isArray(content)) {
        const hasText = content.some((c) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim());
        if (hasText) hasFinalText = true;
      }
      continue;
    }

    if (ev?.type === 'turn/end') {
      flushTurn();
    }
  }

  if (completedCounts.length < streakLength) {
    return { monotonous: false, repeatedCount: null, streak: 0 };
  }

  const recent = completedCounts.slice(-streakLength);
  const first = recent[0];
  if (first >= 2 && recent.every((n) => n === first)) {
    return { monotonous: true, repeatedCount: first, streak: streakLength };
  }
  return { monotonous: false, repeatedCount: null, streak: 0 };
}

function stateFilePathFrom(baseConfig) {
  if (!baseConfig?.configFile) return null;
  return join(dirname(baseConfig.configFile), 'proactive-state.json');
}

export function createProactiveStateTracker({ stateFile = null, nowFn = Date.now } = {}) {
  let state = {
    unrepliedCount: 0,
    lastProactiveAt: null,
    lastUserReplyAt: null,
    lastCountedTurnKey: null,
  };

  if (stateFile) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        state = {
          unrepliedCount: Number.isInteger(loaded.unrepliedCount) && loaded.unrepliedCount >= 0 ? loaded.unrepliedCount : 0,
          lastProactiveAt: Number.isFinite(loaded.lastProactiveAt) ? loaded.lastProactiveAt : null,
          lastUserReplyAt: Number.isFinite(loaded.lastUserReplyAt) ? loaded.lastUserReplyAt : null,
          lastCountedTurnKey: typeof loaded.lastCountedTurnKey === 'string' ? loaded.lastCountedTurnKey : null,
        };
      }
    } catch {
      // start fresh
    }
  }

  const persist = () => {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch {
      // ignore write errors
    }
  };

  return {
    getState() {
      return { ...state };
    },
    reset() {
      state = {
        unrepliedCount: 0,
        lastProactiveAt: null,
        lastUserReplyAt: nowFn(),
        lastCountedTurnKey: null,
      };
      persist();
      return { ...state };
    },
    onUserTurn() {
      if (state.unrepliedCount !== 0) {
        state.unrepliedCount = 0;
        state.lastUserReplyAt = nowFn();
        persist();
      } else {
        state.lastUserReplyAt = nowFn();
      }
    },
    checkOrCommitProactive(turnKey, guardConfig, { commit = false } = {}) {
      if (!guardConfig?.enabled) {
        return { allowed: true, reason: null, state: { ...state } };
      }
      const now = nowFn();
      const alreadyCountedThisTurn = turnKey && state.lastCountedTurnKey === turnKey;

      if (!alreadyCountedThisTurn) {
        if (isInQuietHours(now, guardConfig)) {
          return {
            allowed: false,
            reason: `quiet hours active (${guardConfig.quietStart ?? '02:30'}~${guardConfig.quietEnd ?? '11:30'})`,
            state: { ...state },
          };
        }
        if (state.unrepliedCount >= guardConfig.maxUnreplied) {
          return {
            allowed: false,
            reason: `unreplied limit reached (${state.unrepliedCount}/${guardConfig.maxUnreplied})`,
            state: { ...state },
          };
        }
        const cooldownMs = guardConfig.cooldownMinutes * 60_000;
        if (state.lastProactiveAt !== null && now - state.lastProactiveAt < cooldownMs) {
          const remainMin = Math.ceil((cooldownMs - (now - state.lastProactiveAt)) / 60_000);
          return {
            allowed: false,
            reason: `proactive cooldown active (${remainMin} min remaining)`,
            state: { ...state },
          };
        }
        if (commit) {
          state.unrepliedCount += 1;
          state.lastProactiveAt = now;
          state.lastCountedTurnKey = turnKey || null;
          persist();
        }
      }
      return { allowed: true, reason: null, state: { ...state } };
    },
  };
}

/**
 * Apply or release OS-level read-only file protection on `AGENTS.md` and `关于他.md`.
 */
export function applyFileGuard(fileGuardConfig, extraWorkspaceDir = null) {
  if (!fileGuardConfig) return { lockedCount: 0, unlockedCount: 0 };
  const dirs = new Set([
    ...(Array.isArray(fileGuardConfig.workspaceDirs) ? fileGuardConfig.workspaceDirs : []),
    join(homedir(), '.dsh', 'im'),
    ...(extraWorkspaceDir ? [extraWorkspaceDir] : []),
  ]);
  const files = Array.isArray(fileGuardConfig.protectedFiles)
    ? fileGuardConfig.protectedFiles
    : ['AGENTS.md', '关于他.md'];

  const mode = fileGuardConfig.enabled ? 0o444 : 0o666;
  let count = 0;
  for (const dir of dirs) {
    if (!dir) continue;
    for (const fileName of files) {
      if (!fileName) continue;
      const targetPath = join(dir, fileName);
      try {
        if (existsSync(targetPath) && statSync(targetPath).isFile()) {
          chmodSync(targetPath, mode);
          count += 1;
        }
      } catch {
        // ignore permission errors on non-owned paths
      }
    }
  }
  return fileGuardConfig.enabled
    ? { lockedCount: count, unlockedCount: 0 }
    : { lockedCount: 0, unlockedCount: count };
}

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function scanStickers(workspaceDir, dirName = '表情') {
  if (!workspaceDir) return [];
  const dirPath = join(workspaceDir, dirName);
  try {
    if (!statSync(dirPath).isDirectory()) return [];
    const entries = readdirSync(dirPath, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('_')) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!STICKER_EXTENSIONS.has(ext)) continue;
      items.push({
        name: entry.name.slice(0, -ext.length),
        fileName: entry.name,
        relativePath: `${dirName}/${entry.name}`,
      });
    }
    return items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  } catch {
    return [];
  }
}

function channelAllowed(channel, channels) {
  if (!Array.isArray(channels) || channels.length === 0) return true;
  return channels.includes(String(channel ?? '').toLowerCase());
}

export async function resolveDeliveryRoute(dshIm, sessionId, cfg, { isSuperseded = false } = {}) {
  const described = sessionId ? await dshIm.describeConversation(sessionId) : null;
  if (described?.botId) {
    const draftTarget = draftTargetFromConversation(described);
    if (draftTarget) {
      return {
        botId: described.botId,
        channel: described.channel,
        targetOrDraft: draftTarget,
        usedFallback: false,
      };
    }
  }

  if (isSuperseded && cfg?.sessionSwitchGuard?.enabled && cfg?.sessionSwitchGuard?.blockFallbackDelivery) {
    return null;
  }

  if (!cfg?.fallbackTarget?.enabled) return null;
  if (typeof dshIm?.listBots !== 'function' || typeof dshIm?.listTargets !== 'function') return null;

  try {
    const botsPayload = await dshIm.listBots();
    const bots = Array.isArray(botsPayload?.bots)
      ? botsPayload.bots
      : Array.isArray(botsPayload)
        ? botsPayload
        : [];
    const prefChannel = cfg.fallbackTarget.preferredChannel || 'qq';
    const prefTargetId = cfg.fallbackTarget.preferredTargetId || '';

    const orderedBots = [...bots].sort((a, b) => {
      const aMatch = a?.channel === prefChannel ? 0 : 1;
      const bMatch = b?.channel === prefChannel ? 0 : 1;
      return aMatch - bMatch;
    });

    for (const bot of orderedBots) {
      const botId = bot?.botId ?? bot?.id;
      if (!botId) continue;
      const targets = await dshIm.listTargets(botId);
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const chosen = prefTargetId
        ? targets.find((t) => t?.targetId === prefTargetId) ?? targets[0]
        : targets[0];
      if (chosen?.targetId) {
        return {
          botId,
          channel: bot?.channel ?? prefChannel,
          targetOrDraft: chosen.targetId,
          usedFallback: true,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.end(payload);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 64 * 1024) {
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(buf);
    });
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    request.on('error', reject);
  });
}

export function saveLiveConfig(baseConfig, patch = {}) {
  const current = resolveLiveConfig(baseConfig);
  const next = normalizeConfig({
    ...current,
    ...patch,
    multiBubble: { ...current.multiBubble, ...(patch?.multiBubble ?? {}) },
    typingDelay: { ...current.typingDelay, ...(patch?.typingDelay ?? {}) },
    sticker: { ...current.sticker, ...(patch?.sticker ?? {}) },
    qqFaceHint: { ...current.qqFaceHint, ...(patch?.qqFaceHint ?? {}) },
    proactiveGuard: { ...current.proactiveGuard, ...(patch?.proactiveGuard ?? {}) },
    fallbackTarget: { ...current.fallbackTarget, ...(patch?.fallbackTarget ?? {}) },
    fileGuard: { ...current.fileGuard, ...(patch?.fileGuard ?? {}) },
    keepAwake: { ...current.keepAwake, ...(patch?.keepAwake ?? {}) },
    importantDates: { ...current.importantDates, ...(patch?.importantDates ?? {}) },
    sessionSwitchGuard: { ...current.sessionSwitchGuard, ...(patch?.sessionSwitchGuard ?? {}) },
    configFile: baseConfig.configFile,
  });
  if (baseConfig.configFile) {
    mkdirSync(dirname(baseConfig.configFile), { recursive: true });
    const persisted = {
      enabled: next.enabled,
      multiBubble: next.multiBubble,
      typingDelay: next.typingDelay,
      sticker: next.sticker,
      qqFaceHint: next.qqFaceHint,
      proactiveGuard: next.proactiveGuard,
      fallbackTarget: next.fallbackTarget,
      fileGuard: next.fileGuard,
      keepAwake: next.keepAwake,
      importantDates: next.importantDates,
      sessionSwitchGuard: next.sessionSwitchGuard,
    };
    writeFileSync(baseConfig.configFile, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  }
  applyFileGuard(next.fileGuard);
  return next;
}

function mountSettingsHttp(
  webCtx,
  getBaseConfig,
  setRuntimeConfig,
  proactiveTracker,
  keepAwakeManager,
  supersededTracker,
  logger,
  getLastBubbleTrace = () => null,
) {
  if (typeof webCtx?.webServer?.register !== 'function') return;
  const registerRoute = () => webCtx.webServer.register({
    kind: 'exact',
    path: SETTINGS_ROUTE,
    handler: async (request, response) => {
      try {
        if (request.method === 'GET') {
          const cfg = resolveLiveConfig(getBaseConfig());
          sendJson(response, 200, {
            ok: true,
            meta: PKG_META,
            settings: cfg,
            proactiveState: proactiveTracker.getState(),
            keepAwakeStatus: keepAwakeManager.getStatus(),
            sessionSwitchState: supersededTracker.getState(),
            lastBubbleTrace: getLastBubbleTrace(),
          });
          return;
        }
        if (request.method === 'POST') {
          const body = await readJsonBody(request);
          if (body?.action === 'resetProactiveState') {
            const resetState = proactiveTracker.reset();
            sendJson(response, 200, {
              ok: true,
              settings: resolveLiveConfig(getBaseConfig()),
              proactiveState: resetState,
              keepAwakeStatus: keepAwakeManager.getStatus(),
              sessionSwitchState: supersededTracker.getState(),
              lastBubbleTrace: getLastBubbleTrace(),
            });
            return;
          }
          if (body?.action === 'sleepDisplayNow') {
            const result = typeof keepAwakeManager?.sleepDisplayNow === 'function'
              ? keepAwakeManager.sleepDisplayNow({ delayMs: body?.delayMs ?? 0 })
              : { ok: false, error: 'sleep-display-unavailable' };
            sendJson(response, result.ok ? 200 : 400, {
              ...result,
              keepAwakeStatus: keepAwakeManager.getStatus(),
            });
            return;
          }
          const updated = saveLiveConfig(getBaseConfig(), body);
          setRuntimeConfig(updated);
          const kaStatus = keepAwakeManager.apply(updated.enabled ? updated.keepAwake : { enabled: false });
          sendJson(response, 200, {
            ok: true,
            settings: updated,
            proactiveState: proactiveTracker.getState(),
            keepAwakeStatus: kaStatus,
            sessionSwitchState: supersededTracker.getState(),
            lastBubbleTrace: getLastBubbleTrace(),
          });
          return;
        }
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' });
      } catch (err) {
        logger?.warn?.(`[${name}] settings HTTP error:`, err);
        sendJson(response, 400, { ok: false, error: String(err?.message ?? err) });
      }
    },
  });
  if (typeof webCtx.effect === 'function') {
    webCtx.effect(registerRoute, `${name}: settings route`);
  } else {
    registerRoute();
  }
}

/**
 * Observe global `session/event` stream so single-bubble proactive turns
 * (where `im_send_bubbles` was not called) and user replies are 100% tracked.
 */
export function installSessionEventObserver(eventCtx, proactiveTracker, getConfig, { isImSession = null } = {}) {
  if (typeof eventCtx?.on !== 'function') return null;
  const turnStates = new Map();

  return eventCtx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session);
    if (!sessionId || !event?.type) return;

    if (event.type === 'turn/start') {
      const turn = Number.isInteger(event.data?.turn) ? event.data.turn : 0;
      turnStates.set(sessionId, {
        turn,
        turnKey: `${sessionId}\u0000${turn}`,
        sawUser: false,
        sawProactive: false,
        isIm: typeof isImSession === 'function' ? Boolean(isImSession(sessionId, session, event)) : true,
      });
      return;
    }

    if (event.type === 'user/message') {
      let st = turnStates.get(sessionId);
      if (!st) {
        st = {
          turn: 0,
          turnKey: `${sessionId}\u00000`,
          sawUser: false,
          sawProactive: false,
          isIm: typeof isImSession === 'function' ? Boolean(isImSession(sessionId, session, event)) : true,
        };
        turnStates.set(sessionId, st);
      } else if (!st.isIm && typeof isImSession === 'function' && isImSession(sessionId, session, event)) {
        st.isIm = true;
      }
      if (!st.isIm) return;
      const src = event.data?.source;
      if (src?.kind === 'schedule' || src?.form === 'notice') {
        st.sawProactive = true;
      } else if (src?.kind === 'user' || src === undefined) {
        st.sawUser = true;
        proactiveTracker.onUserTurn();
      }
      return;
    }

    if (event.type === 'turn/end') {
      const st = turnStates.get(sessionId);
      if (st && st.isIm && st.sawProactive && !st.sawUser) {
        const cfg = getConfig();
        if (cfg.enabled && cfg.proactiveGuard?.enabled) {
          proactiveTracker.checkOrCommitProactive(st.turnKey, cfg.proactiveGuard, { commit: true });
        }
      }
      turnStates.delete(sessionId);
    }
  }, { global: true });
}

/**
 * Add a natural pre-reply pause on IM-bound user turns via DSH's `agent/pre-step`
 * middleware so single-bubble replies do not fire instantaneously.
 * Strictly skips non-IM (desktop) sessions, scheduled proactive turns, and tool follow-ups.
 */
function cacheSessionBinding(bindingCache, sessionId, described) {
  if (!bindingCache || !sessionId || !described?.botId) return;
  bindingCache.set(sessionId, described);
  if (bindingCache.size > 200) {
    const oldest = bindingCache.keys().next().value;
    if (oldest !== undefined) bindingCache.delete(oldest);
  }
}

export function installPreReplyPauseMiddleware(
  eventCtx,
  dshIm,
  getConfig,
  { sleepFn = sleep, random = Math.random, bindingCache = null } = {},
) {
  if (
    typeof eventCtx?.on !== 'function'
    || (typeof dshIm?.describeConversation !== 'function' && typeof dshIm?.describeConversationSync !== 'function')
  ) {
    return null;
  }
  const seenBatchKeys = new Set();

  return eventCtx.on('agent/pre-step', async (payload, next) => {
    const decision = typeof next === 'function' ? await next() : payload;
    if (decision?.kind !== 'enter') return decision;

    const cfg = getConfig();
    if (!cfg?.enabled || !cfg?.typingDelay?.enabled || !cfg?.typingDelay?.preReplyPauseEnabled) {
      return decision;
    }

    const agent = payload?.agent;
    const sessionId = sessionIdOf(agent?.session);
    if (!sessionId) return decision;

    let described = null;
    if (typeof dshIm?.describeConversationSync === 'function') {
      try {
        described = dshIm.describeConversationSync(sessionId);
      } catch {
        described = null;
      }
    }
    if (!described?.botId && bindingCache?.has(sessionId)) {
      described = bindingCache.get(sessionId);
    }
    if (!described?.botId && typeof dshIm?.describeConversation === 'function') {
      try {
        described = await dshIm.describeConversation(sessionId);
        if (described?.botId) {
          cacheSessionBinding(bindingCache, sessionId, described);
        }
      } catch {
        described = null;
      }
    }
    if (!described?.botId) return decision;

    const messages = Array.isArray(decision.messages) ? decision.messages : [];
    const userMsgs = messages.filter((m) => m?.source?.kind === 'user' || m?.source === undefined);
    if (userMsgs.length === 0) return decision;

    const batchId = userMsgs.map((m) => m?.id ?? '').filter(Boolean).join(',') || `turn:${currentTurnOf(agent)}`;
    const key = `${sessionId}\u0000${batchId}`;
    if (seenBatchKeys.has(key)) return decision;
    seenBatchKeys.add(key);
    if (seenBatchKeys.size > 200) {
      const oldest = seenBatchKeys.values().next().value;
      if (oldest !== undefined) seenBatchKeys.delete(oldest);
    }

    const pauseMs = computePreReplyPauseMs(cfg.typingDelay, random);
    if (pauseMs > 0) {
      try {
        await sleepFn(pauseMs, payload?.signal ?? agent?.signal);
      } catch {
        // Ignore abort errors cleanly so DSH handles cancellation normally
      }
    }
    return decision;
  }, { global: true });
}

function supersededStateFilePathFrom(baseConfig) {
  if (!baseConfig?.configFile) return null;
  return join(dirname(baseConfig.configFile), 'superseded-sessions.json');
}

function defaultScheduleStoragePath() {
  const dshHome = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(dshHome, 'storages', 'schedule.json');
}

export function readActiveSchedulesForSession(sessionId, scheduleFilePath = defaultScheduleStoragePath()) {
  if (!sessionId || !scheduleFilePath || !existsSync(scheduleFilePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(scheduleFilePath, 'utf8'));
    const tasks = raw?.tables?.tasks;
    if (!tasks || typeof tasks !== 'object') return [];
    const results = [];
    for (const entry of Object.values(tasks)) {
      if (entry?.status !== 'active') continue;
      if (entry?.target?.sessionId !== sessionId) continue;
      results.push({
        id: entry?.record?.id ?? '',
        title: String(entry?.record?.title ?? '').trim() || '未命名提醒',
        scheduledAt: entry?.record?.scheduledAt ?? null,
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function createSupersededSessionTracker({
  stateFile = null,
  scheduleFilePath = defaultScheduleStoragePath(),
  nowFn = Date.now,
} = {}) {
  let state = {
    superseded: {},
    pendingHandoff: {},
  };

  if (stateFile) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        state = {
          superseded: loaded.superseded && typeof loaded.superseded === 'object' ? { ...loaded.superseded } : {},
          pendingHandoff: loaded.pendingHandoff && typeof loaded.pendingHandoff === 'object' ? { ...loaded.pendingHandoff } : {},
        };
      }
    } catch {
      // start fresh
    }
  }

  const persist = () => {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch {
      // ignore write errors
    }
  };

  const chatKeyOf = (payload) => {
    const botId = String(payload?.botId ?? '').trim();
    const conv = String(payload?.conversationKey ?? '').trim();
    return botId && conv ? `${botId}\u0000${conv}` : null;
  };

  return {
    getState() {
      return {
        supersededCount: Object.keys(state.superseded).length,
      };
    },
    isSuperseded(sessionId) {
      return Boolean(sessionId && Object.prototype.hasOwnProperty.call(state.superseded, sessionId));
    },
    markUnbound(payload) {
      const sid = String(payload?.sessionId ?? '').trim();
      if (!sid) return;
      state.superseded[sid] = {
        unboundAt: nowFn(),
        channel: payload?.channel ?? null,
        botId: payload?.botId ?? null,
        conversationKey: payload?.conversationKey ?? null,
      };
      // Bound map size to 200 most recent unbound sessions
      const keys = Object.keys(state.superseded);
      if (keys.length > 200) {
        const sorted = keys.sort((a, b) => (state.superseded[a]?.unboundAt ?? 0) - (state.superseded[b]?.unboundAt ?? 0));
        for (const k of sorted.slice(0, keys.length - 200)) {
          delete state.superseded[k];
        }
      }
      const cKey = chatKeyOf(payload);
      if (cKey) {
        const pending = readActiveSchedulesForSession(sid, scheduleFilePath);
        if (pending.length > 0) {
          state.pendingHandoff[cKey] = {
            fromSessionId: sid,
            recordedAt: nowFn(),
            tasks: pending.slice(0, 10),
          };
        }
      }
      persist();
    },
    markBound(payload) {
      const sid = String(payload?.sessionId ?? '').trim();
      if (!sid) return;
      if (Object.prototype.hasOwnProperty.call(state.superseded, sid)) {
        delete state.superseded[sid];
        persist();
      }
    },
    consumeHandoffNotices(botId, conversationKey) {
      const cKey = botId && conversationKey ? `${botId}\u0000${conversationKey}` : null;
      if (!cKey || !state.pendingHandoff[cKey]) return [];
      const entry = state.pendingHandoff[cKey];
      delete state.pendingHandoff[cKey];
      persist();
      return Array.isArray(entry?.tasks) ? entry.tasks : [];
    },
  };
}

export function installSessionBindingGuard(
  eventCtx,
  supersededTracker,
  getConfig,
  logger,
  { bindingCache = null } = {},
) {
  if (typeof eventCtx?.on !== 'function') return null;

  const offUnbind = eventCtx.on('dsh-im/session-unbind', (payload) => {
    if (bindingCache && payload?.sessionId) {
      bindingCache.delete(payload.sessionId);
    }
    const cfg = getConfig();
    if (!cfg?.enabled || !cfg?.sessionSwitchGuard?.enabled) return;
    supersededTracker.markUnbound(payload);
    logger?.info?.(`[${name}] marked unbound session as superseded: ${payload?.sessionId ?? 'unknown'}`);
  }, { global: true });

  const offBind = eventCtx.on('dsh-im/session-pre-bind', (payload) => {
    if (bindingCache && payload?.sessionId && payload?.botId) {
      cacheSessionBinding(bindingCache, payload.sessionId, {
        channel: payload.channel ?? null,
        botId: payload.botId,
        conversationKey: payload.conversationKey ?? null,
      });
    }
    const cfg = getConfig();
    if (!cfg?.enabled || !cfg?.sessionSwitchGuard?.enabled) return;
    supersededTracker.markBound(payload);
  }, { global: true });

  return () => {
    offUnbind?.();
    offBind?.();
  };
}

export function createCompanionPlugin({
  sleepFn = sleep,
  random = Math.random,
  nowFn = Date.now,
  keepAwakeFactory = createKeepAwakeManager,
  scheduleFilePath = defaultScheduleStoragePath(),
} = {}) {
  return Object.freeze({
    name,
    inject,
    apply(ctx, rawConfig = {}) {
      let baseConfig = normalizeConfig(rawConfig);
      const logger = typeof ctx?.logger === 'function' ? ctx.logger(name) : (ctx?.logger ?? console);
      const turnBubbleCounts = new Map();
      const turnSentTexts = new Map();
      const sessionBindingCache = new Map();
      let activeDshIm = null;
      let lastBubbleTrace = null;
      const proactiveTracker = createProactiveStateTracker({
        stateFile: stateFilePathFrom(baseConfig),
        nowFn,
      });
      const supersededTracker = createSupersededSessionTracker({
        stateFile: supersededStateFilePathFrom(baseConfig),
        scheduleFilePath,
        nowFn,
      });
      const keepAwakeManager = keepAwakeFactory({ logger });

      const getConfig = () => resolveLiveConfig(baseConfig);
      const setRuntimeConfig = (updated) => { baseConfig = updated; };
      const getTurnKey = (sessionId, agent) => `${sessionId}\u0000${currentTurnOf(agent)}`;
      const isImSessionForObserver = (sessionId, session, event) => {
        if (sessionBindingCache.has(sessionId)) return true;
        if (typeof activeDshIm?.describeConversationSync === 'function') {
          try {
            if (activeDshIm.describeConversationSync(sessionId)?.botId) return true;
          } catch {
            // ignore
          }
        }
        if (isImMessageSource(event?.data?.source)) return true;
        const sessWs = session?.workspace ?? session?.cwd ?? session?.header?.cwd ?? null;
        if (sessWs && isConfiguredProtectedWorkspace(sessWs, getConfig().fileGuard)) return true;
        return false;
      };

      // Apply file guard & keep-awake at startup
      const initialCfg = getConfig();
      applyFileGuard(initialCfg.fileGuard);
      keepAwakeManager.apply(initialCfg.enabled ? initialCfg.keepAwake : { enabled: false });

      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => () => keepAwakeManager.stop(), `${name}: keep-awake cleanup`);
      }

      // 1. Mount HTTP settings endpoint immediately on root `webServer`
      mountSettingsHttp(
        ctx,
        () => baseConfig,
        setRuntimeConfig,
        proactiveTracker,
        keepAwakeManager,
        supersededTracker,
        logger,
        () => lastBubbleTrace,
      );

      // 2. Mount global `session/event` & `dsh-im/session-unbind` observers
      if (typeof ctx?.on === 'function') {
        installSessionEventObserver(ctx, proactiveTracker, getConfig, { isImSession: isImSessionForObserver });
        const disposeBindingGuard = installSessionBindingGuard(ctx, supersededTracker, getConfig, logger, {
          bindingCache: sessionBindingCache,
        });
        if (disposeBindingGuard && typeof ctx?.effect === 'function') {
          ctx.effect(() => disposeBindingGuard, `${name}: session binding guard`);
        }
      }

      // 3. Mount Agent tools & systemPrompt when `dshIm`, `tools`, `systemPrompt` are ready
      const installAgentCapabilities = (toolCtx) => {
        const dshIm = toolCtx?.dshIm ?? null;
        if (dshIm) activeDshIm = dshIm;
        const tools = toolCtx?.tools ?? null;
        const systemPrompt = toolCtx?.systemPrompt ?? null;
        if (!dshIm || typeof tools?.register !== 'function' || typeof systemPrompt?.context !== 'function') {
          return;
        }

        if (typeof toolCtx?.on === 'function' && typeof ctx?.on !== 'function') {
          installSessionEventObserver(toolCtx, proactiveTracker, getConfig, { isImSession: isImSessionForObserver });
        }

        const resolveAgentImScope = async (agent, cfg) => {
          const ws = workspaceOf(agent);
          const sessionId = sessionIdOf(agent?.session);
          let described = sessionId && typeof dshIm.describeConversationSync === 'function'
            ? dshIm.describeConversationSync(sessionId)
            : null;
          if (!described?.botId && sessionId && sessionBindingCache.has(sessionId)) {
            described = sessionBindingCache.get(sessionId);
          }
          if (!described?.botId && sessionId && typeof dshIm.describeConversation === 'function') {
            try {
              const resolved = await dshIm.describeConversation(sessionId);
              if (resolved?.botId) {
                described = resolved;
                cacheSessionBinding(sessionBindingCache, sessionId, resolved);
              }
            } catch {
              // ignore lookup errors
            }
          }
          const isBoundIm = Boolean(described?.botId);
          const hasImSignal = hasImSignalInAgent(agent);
          const isProtectedWs = isConfiguredProtectedWorkspace(ws, cfg.fileGuard);
          const turnKind = classifyCurrentTurn(agent);
          const inImScope = isBoundIm
            || hasImSignal
            || (isProtectedWs && (turnKind === 'proactive' || cfg.fallbackTarget.enabled));
          return { ws, sessionId, described, isBoundIm, hasImSignal, isProtectedWs, turnKind, inImScope };
        };

        const sendBubblesTool = Object.freeze({
          name: 'im_send_bubbles',
          description:
            'Send leading short chat bubbles (up to the configured per-turn cap) to the current IM conversation with optional humanized typing delay. '
            + 'Use this when a reply naturally splits into multiple short messages; always leave the final sentence for your normal assistant reply so nothing is duplicated.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              messages: {
                type: 'array',
                description: 'Ordered short text bubbles to send BEFORE your final reply.',
                minItems: 1,
                maxItems: 10,
                items: {
                  type: 'string',
                  minLength: 1,
                },
              },
            },
            required: ['messages'],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sentCount: { type: 'number' },
                sentMessages: {
                  type: 'array',
                  items: { type: 'string' },
                },
                skipped: { type: 'boolean' },
                reason: { type: 'string' },
              },
              required: ['sentCount', 'skipped'],
            },
            render: (_args, value) => [{
              type: 'text',
              text: value.skipped
                ? `Skipped sending bubbles (${value.reason ?? 'disabled'}). Send your full reply normally.`
                : `Already delivered ${value.sentCount} leading bubble(s) to IM: ${JSON.stringify(value.sentMessages ?? [])}. Now output ONLY your final remaining sentence—DO NOT repeat any of the delivered sentences above.`,
            }],
          },
          async execute(args, exec) {
            const cfg = getConfig();
            if (!cfg.enabled || !cfg.multiBubble.enabled) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'multiBubble switch is disabled' };
            }

            const sessionId = sessionIdOf(exec?.agent?.session);
            const isSuperseded = supersededTracker.isSuperseded(sessionId);
            if (isSuperseded && cfg.sessionSwitchGuard?.enabled && cfg.sessionSwitchGuard?.blockFallbackDelivery) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'session superseded by a newer IM session' };
            }

            const scope = await resolveAgentImScope(exec?.agent, cfg);
            if (!scope.inImScope) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'current session is not an IM session' };
            }

            const turnKind = classifyCurrentTurn(exec?.agent);
            const turnKey = getTurnKey(sessionId ?? 'no-session', exec?.agent);

            if (turnKind === 'user') {
              proactiveTracker.onUserTurn();
            } else {
              const check = proactiveTracker.checkOrCommitProactive(turnKey, cfg.proactiveGuard, { commit: true });
              if (!check.allowed) {
                return { sentCount: 0, sentMessages: [], skipped: true, reason: check.reason };
              }
            }

            const routeInfo = await resolveDeliveryRoute(dshIm, sessionId, cfg, { isSuperseded });
            if (!routeInfo) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'current session is not bound to an IM chat and no fallback target found' };
            }

            if (!channelAllowed(routeInfo.channel, cfg.multiBubble.channels)) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: `channel ${routeInfo.channel} is not enabled` };
            }

            const alreadySent = turnBubbleCounts.get(turnKey) ?? 0;
            const remaining = Math.max(0, cfg.multiBubble.maxBubblesPerTurn - alreadySent);
            if (remaining <= 0) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'per-turn bubble limit reached' };
            }

            let seenSet = turnSentTexts.get(turnKey);
            if (!seenSet) {
              seenSet = new Set();
              turnSentTexts.set(turnKey, seenSet);
            }

            const rawList = Array.isArray(args?.messages) ? args.messages : [];
            const deduped = [];
            for (const item of rawList) {
              const text = [...String(item ?? '').trim()].slice(0, cfg.multiBubble.maxTextLength).join('');
              if (!text || seenSet.has(text)) continue;
              seenSet.add(text);
              deduped.push(text);
              if (deduped.length >= remaining) break;
            }

            if (deduped.length === 0) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'no non-duplicate messages to send' };
            }

            let sentCount = 0;
            const sentMessages = [];
            const traceBubbles = [];
            const turnStartedAt = nowFn();
            for (let i = 0; i < deduped.length; i += 1) {
              const text = deduped[i];
              const delayMs = computeTypingDelayMs(text, cfg.typingDelay, random);
              await sleepFn(delayMs, exec?.signal);
              const sendStartedAt = nowFn();
              const result = await dshIm.send(routeInfo.botId, routeInfo.targetOrDraft, text, {
                signal: exec?.signal,
                format: 'plain',
              });
              const sentAt = nowFn();
              if (result?.sent !== true) {
                throw new Error(`dshIm.send did not confirm delivery for bubble #${i + 1}`);
              }
              sentCount += 1;
              sentMessages.push(text);
              traceBubbles.push({
                index: i + 1,
                chars: [...text].length,
                delayMs,
                sendMs: Math.max(0, sentAt - sendStartedAt),
                sentAt,
              });
              turnBubbleCounts.set(turnKey, alreadySent + sentCount);
            }

            const tailPauseMs = computeTailPauseMs(cfg.typingDelay, random);
            if (tailPauseMs > 0) {
              await sleepFn(tailPauseMs, exec?.signal);
            }

            const finishedAt = nowFn();
            lastBubbleTrace = {
              recordedAt: finishedAt,
              channel: routeInfo.channel,
              bubbles: traceBubbles,
              tailPauseMs,
              totalMs: Math.max(0, finishedAt - turnStartedAt),
            };
            logger?.info?.(
              `[${name}] bubbles delivered (${routeInfo.channel}): ${traceBubbles.map((b) => `#${b.index} wait=${b.delayMs}ms api=${b.sendMs}ms`).join(' | ')} | tail=${tailPauseMs}ms`,
            );

            if (turnBubbleCounts.size > 200) {
              const firstKey = turnBubbleCounts.keys().next().value;
              if (firstKey !== undefined) {
                turnBubbleCounts.delete(firstKey);
                turnSentTexts.delete(firstKey);
              }
            }

            return { sentCount, sentMessages, skipped: false };
          },
        });

        const listStickersTool = Object.freeze({
          name: 'im_list_stickers',
          description: 'List available sticker/meme image files in the workspace sticker folder so you can pick one to send via dsh_im_return_file.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {},
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                enabled: { type: 'boolean' },
                dirName: { type: 'string' },
                stickers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      relativePath: { type: 'string' },
                    },
                    required: ['name', 'relativePath'],
                  },
                },
              },
              required: ['enabled', 'dirName', 'stickers'],
            },
            render: (_args, value) => [{
              type: 'text',
              text: !value.enabled
                ? 'Sticker feature is currently disabled.'
                : value.stickers.length === 0
                  ? `No sticker images found in "${value.dirName}/". Do not mention stickers to the user.`
                  : `Available stickers in "${value.dirName}/": ${value.stickers.map((s) => `${s.name} (${s.relativePath})`).join(', ')}. Send at most one via dsh_im_return_file.`,
            }],
          },
          async execute(_args, exec) {
            const cfg = getConfig();
            if (!cfg.enabled || !cfg.sticker.enabled) {
              return { enabled: false, dirName: cfg.sticker.dirName, stickers: [] };
            }
            const ws = workspaceOf(exec?.agent);
            const stickers = scanStickers(ws, cfg.sticker.dirName).map(({ name: sName, relativePath }) => ({
              name: sName,
              relativePath,
            }));
            return { enabled: true, dirName: cfg.sticker.dirName, stickers };
          },
        });

        const listImportantDatesTool = Object.freeze({
          name: 'im_list_important_dates',
          description: 'Read workspace important dates (supports both solar and Chinese lunar calendar conversion) and return exact upcoming Gregorian dates and countdowns.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {},
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                enabled: { type: 'boolean' },
                fileFound: { type: 'boolean' },
                fileName: { type: 'string' },
                todayIso: { type: 'string' },
                todayLunarLabel: { type: 'string' },
                upcoming: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      calendar: { type: 'string' },
                      dateRaw: { type: 'string' },
                      nextDateIso: { type: 'string' },
                      daysUntil: { type: 'number' },
                      inAlertWindow: { type: 'boolean' },
                      remark: { type: 'string' },
                    },
                    required: ['name', 'calendar', 'dateRaw', 'nextDateIso', 'daysUntil', 'inAlertWindow', 'remark'],
                  },
                },
              },
              required: ['enabled', 'fileFound', 'fileName', 'todayIso', 'todayLunarLabel', 'upcoming'],
            },
            render: (_args, value) => [{
              type: 'text',
              text: !value.enabled
                ? 'Important dates feature is currently disabled.'
                : !value.fileFound
                  ? `今天北京时间 ${value.todayIso}（农历${value.todayLunarLabel}）；工作区未找到「${value.fileName}」。`
                  : value.upcoming.length === 0
                    ? `今天北京时间 ${value.todayIso}（农历${value.todayLunarLabel}）；近期没有临近的重要日子。`
                    : `今天北京时间 ${value.todayIso}（农历${value.todayLunarLabel}）；临近重要日子：\n${value.upcoming.map((d) => `- ${d.name}：${d.nextDateIso}（${d.calendar === 'lunar' ? `农历${d.dateRaw}` : `公历${d.dateRaw}`}，${d.daysUntil === 0 ? '就是今天' : d.daysUntil === 1 ? '就在明天' : `还有 ${d.daysUntil} 天`}）${d.remark ? ` — ${d.remark}` : ''}`).join('\n')}`,
            }],
          },
          async execute(_args, exec) {
            const cfg = getConfig();
            if (!cfg.enabled || !cfg.importantDates.enabled) {
              return {
                enabled: false,
                fileFound: false,
                fileName: cfg.importantDates.fileName,
                todayIso: '',
                todayLunarLabel: '',
                upcoming: [],
              };
            }
            const ws = workspaceOf(exec?.agent);
            const result = scanImportantDates(ws, cfg.importantDates, nowFn());
            return {
              enabled: true,
              fileFound: result.fileFound,
              fileName: result.fileName,
              todayIso: result.todayIso,
              todayLunarLabel: result.todayLunarLabel,
              upcoming: result.upcoming.map((d) => ({
                name: d.name,
                calendar: d.calendar,
                dateRaw: d.dateRaw,
                nextDateIso: d.nextDateIso,
                daysUntil: d.daysUntil,
                inAlertWindow: d.inAlertWindow,
                remark: [d.calendarNote, d.remark].filter(Boolean).join('；'),
              })),
            };
          },
        });

        tools.register(sendBubblesTool, {
          when: async ({ agent } = {}) => {
            const cfg = getConfig();
            if (!cfg.enabled || !cfg.multiBubble.enabled) return false;
            const scope = await resolveAgentImScope(agent, cfg);
            if (!scope.inImScope) return false;
            if (
              cfg.sessionSwitchGuard?.enabled
              && cfg.sessionSwitchGuard?.blockFallbackDelivery
              && supersededTracker.isSuperseded(scope.sessionId)
            ) {
              return false;
            }
            const activeChannel = scope.described?.channel ?? cfg.fallbackTarget.preferredChannel;
            return channelAllowed(activeChannel, cfg.multiBubble.channels);
          },
        });
        tools.register(listStickersTool, {
          when: async ({ agent } = {}) => {
            const cfg = getConfig();
            if (!cfg.enabled || !cfg.sticker.enabled) return false;
            const scope = await resolveAgentImScope(agent, cfg);
            return scope.inImScope && scanStickers(scope.ws, cfg.sticker.dirName).length > 0;
          },
        });
        tools.register(listImportantDatesTool, {
          when: async ({ agent } = {}) => {
            const cfg = getConfig();
            if (!cfg.enabled || !cfg.importantDates.enabled) return false;
            const scope = await resolveAgentImScope(agent, cfg);
            return scope.inImScope && scanImportantDates(scope.ws, cfg.importantDates, nowFn()).fileFound;
          },
        });

        // Mount IM-only pre-reply pause middleware for single-bubble replies
        const preReplyCtx = typeof toolCtx?.on === 'function' ? toolCtx : ctx;
        if (typeof preReplyCtx?.on === 'function') {
          const disposePreReply = installPreReplyPauseMiddleware(preReplyCtx, dshIm, getConfig, {
            sleepFn,
            random,
            bindingCache: sessionBindingCache,
          });
          if (disposePreReply && typeof preReplyCtx?.effect === 'function') {
            preReplyCtx.effect(() => disposePreReply, `${name}: pre-reply pause`);
          }
        }

        systemPrompt.context({
          name: 'dsh-im-companion:guidance',
          order: 118,
          text: (assembly) => {
            const cfg = getConfig();
            if (!cfg.enabled) return '';

            const ws = workspaceOf(assembly?.agent);
            const sessionId = sessionIdOf(assembly?.agent?.session);
            let described = sessionId && typeof dshIm.describeConversationSync === 'function'
              ? dshIm.describeConversationSync(sessionId)
              : null;
            if (!described?.botId && sessionId) {
              if (sessionBindingCache.has(sessionId)) {
                described = sessionBindingCache.get(sessionId);
              } else if (typeof dshIm.describeConversation === 'function') {
                Promise.resolve(dshIm.describeConversation(sessionId))
                  .then((resolved) => {
                    if (resolved?.botId) cacheSessionBinding(sessionBindingCache, sessionId, resolved);
                  })
                  .catch(() => {});
              }
            }

            // If this session was superseded by /new or session switch, instruct it to stop and cancel its remaining schedules
            if (!described?.botId && cfg.sessionSwitchGuard?.enabled && supersededTracker.isSuperseded(sessionId)) {
              return '【旧会话已淘汰防分身】当前会话已被新的 IM 会话替代解绑。请勿再向 IM 发送消息，也不要再创建新的定时提醒；请立即使用定时任务管理工具取消本会话名下所有剩余待触发的定时任务。';
            }

            const isBoundIm = Boolean(described?.botId);
            const hasImSignal = hasImSignalInAgent(assembly?.agent);
            const isProtectedWs = isConfiguredProtectedWorkspace(ws, cfg.fileGuard);
            const turnKind = classifyCurrentTurn(assembly?.agent);

            // Strictly stay silent on non-IM desktop conversations in unrelated workspaces
            const inImScope = isBoundIm
              || hasImSignal
              || (isProtectedWs && (turnKind === 'proactive' || cfg.fallbackTarget.enabled));
            if (!inImScope) return '';

            if (isBoundIm || isProtectedWs) {
              applyFileGuard(cfg.fileGuard, ws);
            }

            const turnKey = getTurnKey(sessionId ?? 'no-session', assembly?.agent);

            if (turnKind === 'user' && (isBoundIm || hasImSignal)) {
              proactiveTracker.onUserTurn();
            }

            const lines = [];

            if (described?.botId && cfg.sessionSwitchGuard?.enabled && cfg.sessionSwitchGuard?.handoffPendingNotice) {
              const handoffTasks = supersededTracker.consumeHandoffNotices(described.botId, described.conversationKey);
              if (handoffTasks.length > 0) {
                const descList = handoffTasks
                  .map((t) => `「${t.title}」${t.scheduledAt ? `（${t.scheduledAt}）` : ''}`)
                  .join('、');
                lines.push(
                  `【新会话提醒交接】刚才被切换掉的旧会话中曾有未触发的定时提醒：${descList}。如果其中有主人明确约定的重要事项提醒，可按需在本新会话重新定一下；普通闲聊主动提醒无需照搬。`,
                );
              }
            }

            if (cfg.fileGuard.enabled && (isBoundIm || isProtectedWs)) {
              lines.push(
                `核心文件只读锁已开启：${cfg.fileGuard.protectedFiles.join('、')} 已被系统锁定为只读，严禁修改，所有新记忆请写入 记忆.md 或 日记/。`,
              );
            }

            if (cfg.proactiveGuard.enabled) {
              if (turnKind === 'proactive') {
                const check = proactiveTracker.checkOrCommitProactive(turnKey, cfg.proactiveGuard, { commit: true });
                if (!check.allowed) {
                  lines.push(
                    `【主动消息熔断已触发（${check.reason}）】主人尚未回复、处于冷却期或正在睡眠免打扰时段，本轮请不要再定新的主动提醒。`,
                  );
                }
              }
              const st = proactiveTracker.getState();
              const cooldownH = (cfg.proactiveGuard.cooldownMinutes / 60).toFixed(1).replace(/\.0$/, '');
              const suggestedNextTs = computeNextProactiveTimestamp(nowFn(), cfg.proactiveGuard, random);
              const suggestedTimeStr = beijingDateParts(suggestedNextTs).formatted;
              if (st.unrepliedCount >= cfg.proactiveGuard.maxUnreplied) {
                lines.push(
                  `IM 主动消息管控：你已连续主动找主人 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied} 次未获回复，请暂停定新的主动聊天提醒，等主人回复后再继续。`,
                );
              } else {
                const quietNote = cfg.proactiveGuard.quietHoursEnabled
                  ? `（已自动避开 ${cfg.proactiveGuard.quietStart}～${cfg.proactiveGuard.quietEnd} 睡眠免打扰时段）`
                  : '';
                const avoidRound = cfg.proactiveGuard.avoidRoundMinutes !== false;
                const roundNote = avoidRound
                  ? `（请直接照填零头时间 ${suggestedTimeStr}，严禁自行四舍五入成 :00 / :15 / :30 / :45 / :50 等整点或整五分）`
                  : '';
                const autoRemind = cfg.proactiveGuard.autoRemindWhenEmpty !== false;
                const activeSchedules = autoRemind && sessionId
                  ? readActiveSchedulesForSession(sessionId, scheduleFilePath)
                  : null;
                if (autoRemind && activeSchedules && activeSchedules.length === 0) {
                  lines.push(
                    `IM 主动消息管控：当前未回复主动次数 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied}（上限 ${cfg.proactiveGuard.maxUnreplied} 次，主人一回复即归零）；每隔约 ${cooldownH} 小时可主动找他一次。`,
                  );
                  lines.push(
                    `【当前无待触发主动提醒】你手里目前有 0 个待触发的主动定时任务！为避免聊完冷场断链，请在本轮顺手调用 schedule_create 悄悄定一个北京时间 ${suggestedTimeStr} 的单次主动聊天提醒${quietNote}${roundNote}，也不要在聊天里提定时器的事。`,
                  );
                } else if (autoRemind && activeSchedules && activeSchedules.length > 0) {
                  lines.push(
                    `IM 主动消息管控：当前未回复主动次数 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied}（上限 ${cfg.proactiveGuard.maxUnreplied} 次，主人一回复即归零）；当前已有 ${activeSchedules.length} 个待触发定时提醒，无需重复创建主动聊天任务；后续新建主动提醒请参考北京时间 ${suggestedTimeStr}${quietNote}${roundNote}。`,
                  );
                } else {
                  lines.push(
                    `IM 主动消息管控：当前未回复主动次数 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied}（上限 ${cfg.proactiveGuard.maxUnreplied} 次，主人一回复即归零）；每隔约 ${cooldownH} 小时可主动找他一次，若要定下一次主动提醒，建议选在北京时间 ${suggestedTimeStr}${quietNote}${roundNote}。`,
                  );
                }
              }
            }

            const activeChannel = described?.channel ?? cfg.fallbackTarget.preferredChannel;
            if (cfg.multiBubble.enabled && channelAllowed(activeChannel, cfg.multiBubble.channels)) {
              lines.push(
                `IM 分气泡发送已开启：真人聊天节奏有长有短，请随语境自然变化条数——随口接一句或简短回应时直接发 1 条（不调 im_send_bubbles）；顺口补一句或轻转折时发 2 条（im_send_bubbles 发 1 句 + 正常回复 1 句）；聊开心、撒娇或吐槽时再发 3～${cfg.multiBubble.maxBubblesPerTurn + 1} 条（严禁机械地每轮都固定发 3 条！）。只要决定发多句短话，就必须用 im_send_bubbles 拆成独立气泡，严禁用空行（\\n\\n）把多句话塞进同一个气泡里，也不要重复 im_send_bubbles 已发过的句子；im_send_bubbles 属于正常打字动作，不是干活工具。`,
              );
              if (detectMultiBubbleDrift(assembly?.agent)) {
                lines.push(
                  '【分气泡纠偏提醒】你上一条闲聊回复把多句短话用空行塞进了同一个气泡里！本轮及后续如果有多句短话要说，请务必改用 im_send_bubbles 拆成独立气泡连发，不要再在单气泡里用空行分段。',
                );
              }
              if (cfg.multiBubble.antiMonotonyEnabled !== false) {
                const monotony = detectBubbleCountMonotony(assembly?.agent);
                if (monotony.monotonous) {
                  lines.push(
                    `【节奏防固化提醒】你最近连续 ${monotony.streak} 轮都固定发了 ${monotony.repeatedCount} 条气泡，听起来像固定模板！本轮请刻意换个条数——能一句话说完就直接只发 1 条（不调 im_send_bubbles），或只发 2 条（im_send_bubbles 发 1 句 + 收尾 1 句），像真人一样长短错落。`,
                  );
                }
              }
            }

            if (cfg.sticker.enabled) {
              const stickers = scanStickers(ws, cfg.sticker.dirName);
              if (stickers.length > 0) {
                lines.push(
                  `IM 表情包已开启：情绪到位时偶尔可调用 im_list_stickers 查看「${cfg.sticker.dirName}/」里的图，选一张最贴合语境的通过 dsh_im_return_file 发送；每次最多发一张，发完照常说话，不要连着甩图。`,
                );
              }
            }

            if (cfg.qqFaceHint?.enabled !== false) {
              const faceHint = buildQqFaceHint(latestUserMessageTextOf(assembly?.agent));
              if (faceHint) {
                lines.push(faceHint);
              }
            }

            if (cfg.importantDates.enabled) {
              const idResult = scanImportantDates(ws, cfg.importantDates, nowFn());
              if (idResult.fileFound) {
                if (idResult.alertItems.length > 0) {
                  const summary = idResult.alertItems
                    .map((d) => {
                      const cal = d.calendar === 'lunar' ? `农历${d.dateRaw}` : `公历${d.dateRaw}`;
                      const when = d.daysUntil === 0 ? '就是今天！' : d.daysUntil === 1 ? '就在明天！' : `还有 ${d.daysUntil} 天（${d.nextDateIso}）`;
                      const note = [d.calendarNote, d.remark].filter(Boolean).join('；');
                      return `${d.name}（${cal} → ${when}${note ? `，${note}` : ''}）`;
                    })
                    .join('；');
                  lines.push(
                    `重要日子提醒（今天北京时间 ${idResult.todayIso}，农历${idResult.todayLunarLabel}，来源「${idResult.fileName}」）：${summary}。请在合适时机用自然亲近的口吻温柔提醒，避免同一条每轮反复刷屏；也可随时调用 im_list_important_dates 查未来 ${cfg.importantDates.windowDays} 天精确换算结果。`,
                  );
                } else {
                  lines.push(
                    `重要日子与农历助手已开启（今天北京时间 ${idResult.todayIso}，农历${idResult.todayLunarLabel}，来源「${idResult.fileName}」）：未来几天暂无进入提醒窗口的日子，需要精确换算农历或查近期生日/纪念日时请调用 im_list_important_dates，不要自己心算农历。`,
                  );
                }
              }
            }

            return lines.join('\n');
          },
        });
      };

      if (typeof ctx?.inject === 'function') {
        ctx.inject(['dshIm', 'tools', 'systemPrompt'], installAgentCapabilities);
      } else {
        installAgentCapabilities(ctx);
      }

      logger?.info?.(`[${name}] host ready: ${SETTINGS_ROUTE}`);
    },
  });
}

const defaultPlugin = createCompanionPlugin();
export const apply = defaultPlugin.apply;
export default defaultPlugin;
