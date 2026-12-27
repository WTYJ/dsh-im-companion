import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync,
  openSync, readdirSync, readFileSync, realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  beijingDateParts,
  buildBeijingClockHint,
  computeNextProactiveTimestamp,
  computePreReplyPauseMs,
  computeTailPauseMs,
  computeTypingDelayMs,
  computeWakeUpProactiveTimestamp,
  formatBeijingClock,
  mergeConfigSections,
  normalizeConfig,
  pickPersistedConfig,
  resolveLiveConfig,
  resolveSafeWorkspaceEntry,
  writeFileAtomicSync,
} from './config.mjs';
import { draftTargetFromConversation } from './route.mjs';
import { createKeepAwakeManager } from './keep-awake.mjs';
import { scanImportantDates } from './lunar.mjs';
import { buildDiaryGuardHint, createDiaryActivityTracker } from './diary.mjs';
import { buildBareImagePlaceholderHint, buildInboundImageFormatHint } from './inbound-image.mjs';
import { buildQqFaceHint } from './qq-face.mjs';
import { countCompletedTurns, createRecentChatTracker } from './recent-chat.mjs';
import {
  createProactiveStateTracker, extractManagedScheduleIds, isManagedProactiveMessage,
  isManagedProactivePrompt, PROACTIVE_MARKER, proactiveScope, withoutManagedProactiveMessages,
} from './proactive.mjs';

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
const DEFINITE_SEND_FAILURES = new Set([
  'bad-request', 'unknown-bot', 'unknown-target', 'bot-not-connected', 'invalid-target', 'target-rejected',
]);
const IM_RPC_PREFIX_RE = /^(qq|feishu|weixin|wechat|wecom|telegram|matrix|discord|slack|dingtalk|whatsapp|imessage|email)-/i;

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

function isUserMessageSource(source) {
  return source === undefined || (source?.kind === 'user' && source.form !== 'notice');
}

function currentTurnMessages(agent, claimed) {
  const events = snapshotEventsOf(agent);
  const start = events.findLastIndex((ev) => ev?.type === 'turn/start');
  const end = events.findLastIndex((ev) => ev?.type === 'turn/end');
  const previousStart = start > end ? events.slice(end + 1, start).findLastIndex((ev) => ev?.type === 'turn/start') : -1;
  const recent = events.slice(previousStart < 0 ? end + 1 : start + 1);
  const admitted = recent.filter((ev) => ev?.type === 'user/message' && (!ev.surfaceOp || ev.surfaceOp === 'append'))
    .map((ev) => ({ source: ev.data?.source, content: ev.data?.content ?? ev.data?.message?.content }));
  if (start > end && claimed?.turn === events[start].data?.turn && claimed.messages.length > 0) {
    return [...admitted, ...claimed.messages];
  }
  if (admitted.length > 0 || agent?.inbox) return admitted;

  const nextTurn = [];
  const nextStep = [];
  for (const ev of recent) {
    const change = ev?.data;
    if (ev?.type === 'agent/inbox/spliced' && Array.isArray(change?.inserted)) {
      const queue = change.target === 'next-step' ? nextStep : nextTurn;
      queue.splice(change.start ?? queue.length, change.removedCount ?? 0, ...change.inserted);
    }
  }
  return [...nextStep, ...nextTurn.slice(0, 1)];
}

export function latestUserMessageTextOf(agent, claimed) {
  return currentTurnMessages(agent, claimed)
    .filter((msg) => isUserMessageSource(msg?.source))
    .map((msg) => extractContentText(msg?.content))
    .filter(Boolean).join('\n');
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

function sessionWorkspaceOf(session) {
  for (const item of [session?.workspace, session?.cwd, session?.header?.cwd]) {
    if (typeof item === 'string' && item.trim()) return item.trim();
  }
  return null;
}

function workspaceOf(agent) {
  for (const item of [agent?.workspace, agent?.cwd]) {
    if (typeof item === 'string' && item.trim()) return item.trim();
  }
  return sessionWorkspaceOf(agent?.session);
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

function isScheduledTurn(messages) {
  const scheduled = messages.filter((msg) => msg?.source?.kind === 'schedule');
  return scheduled.length > 0 && scheduled.every(isManagedProactiveMessage)
    && !messages.some((msg) => isUserMessageSource(msg?.source));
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
export function detectBubbleCountMonotony(agent, { streakLength = 3, singleStreakLength = 6 } = {}) {
  const events = snapshotEventsOf(agent);
  if (events.length === 0) return { monotonous: false, repeatedCount: null, streak: 0 };

  const completedCounts = [];
  let inTurn = false;
  let leadingBubbles = 0;
  let hasFinalText = false;
  const bubbleCalls = new Set();

  const flushTurn = (completed = false) => {
    if (inTurn && completed && hasFinalText) {
      completedCounts.push(leadingBubbles + 1);
    }
    inTurn = false;
    leadingBubbles = 0;
    hasFinalText = false;
    bubbleCalls.clear();
  };

  for (const ev of events) {
    if (ev?.type === 'turn/start') {
      flushTurn();
      inTurn = true;
      continue;
    }
    if (!inTurn) continue;

    if (ev?.type === 'tool/call') {
      hasFinalText = false;
      if (ev.data?.name === 'im_send_bubbles' && ev.data.callId) bubbleCalls.add(ev.data.callId);
      continue;
    }
    if (ev?.type === 'tool/result' && (!ev.surfaceOp || ev.surfaceOp === 'append')) {
      const message = ev.data?.message;
      const callId = message?.toolCallId ?? message?.source?.callId;
      const count = ev.data?.meta?.sentCount;
      if (bubbleCalls.delete(callId) && !message?.isError && Number.isSafeInteger(count) && count >= 0) {
        leadingBubbles += count;
      }
      continue;
    }

    if (ev?.type === 'assistant/message' && !ev.data?.interrupted) {
      const content = ev.data?.message?.content;
      if (Array.isArray(content)) {
        const hasText = content.some((c) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim());
        if (hasText) hasFinalText = true;
      }
      continue;
    }

    if (ev?.type === 'turn/end') {
      flushTurn((ev.data?.reason?.kind ?? ev.data?.reason) === 'completed');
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
  if (
    singleStreakLength >= 2
    && completedCounts.length >= singleStreakLength
    && completedCounts.slice(-singleStreakLength).every((n) => n === 1)
  ) {
    let streak = 0;
    for (let i = completedCounts.length - 1; i >= 0 && completedCounts[i] === 1; i -= 1) streak += 1;
    return { monotonous: true, repeatedCount: 1, streak };
  }
  return { monotonous: false, repeatedCount: null, streak: 0 };
}

function siblingStateFile(baseConfig, fileName) {
  if (!baseConfig?.configFile) return null;
  return join(dirname(baseConfig.configFile), fileName);
}

export { createProactiveStateTracker };

function withProtectedFile(path, update) {
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) return false;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== named.dev || info.ino !== named.ino
      || realpathSync(path) !== path) return false;
    return update(fd, info);
  } finally {
    closeSync(fd);
  }
}

function createFileGuard() {
  const changed = new Map();

  return (cfg, boundDirs = []) => {
    const wanted = new Set();
    if (cfg?.enabled) {
      const dirs = new Set([...(cfg.workspaceDirs ?? []), join(homedir(), '.dsh', 'im'), ...boundDirs]);
      for (const dir of dirs) {
        if (!dir) continue;
        let root;
        try {
          if (!lstatSync(dir).isDirectory()) continue;
          root = realpathSync(dir);
        } catch {
          continue;
        }
        for (const name of cfg.protectedFiles ?? ['AGENTS.md', '关于他.md']) {
          if (typeof name !== 'string' || !name || isAbsolute(name)) continue;
          const path = resolve(root, name);
          const child = relative(root, path);
          if (child && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)) wanted.add(path);
        }
      }
    }

    let lockedCount = 0;
    let unlockedCount = 0;
    for (const [path, record] of changed) {
      if (wanted.has(path)) continue;
      try {
        const restored = withProtectedFile(path, (fd, info) => {
          const mode = Number(info.mode & 0o7777n);
          if (info.dev !== record.dev || info.ino !== record.ino || mode !== record.lockedMode) return false;
          fchmodSync(fd, record.mode);
          return true;
        });
        if (restored) unlockedCount += 1;
        changed.delete(path);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') changed.delete(path);
      }
    }

    for (const path of wanted) {
      try {
        const locked = withProtectedFile(path, (fd, info) => {
          const mode = Number(info.mode & 0o7777n);
          const lockedMode = mode & ~0o222;
          if (mode === lockedMode) return false;
          fchmodSync(fd, lockedMode);
          changed.set(path, { dev: info.dev, ino: info.ino, mode, lockedMode });
          return true;
        });
        if (locked) lockedCount += 1;
      } catch {
        // A missing or inaccessible file does not prevent protecting the rest.
      }
    }
    return { lockedCount, unlockedCount };
  };
}

const standaloneFileGuard = createFileGuard();

export function applyFileGuard(fileGuardConfig, extraWorkspaceDir = null) {
  return standaloneFileGuard(fileGuardConfig, extraWorkspaceDir ? [extraWorkspaceDir] : []);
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
  const safeDir = resolveSafeWorkspaceEntry(workspaceDir, dirName, { kind: 'dir' });
  if (!safeDir) return [];
  try {
    const entries = readdirSync(safeDir.fullPath, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('_')) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!STICKER_EXTENSIONS.has(ext)) continue;
      items.push({
        name: entry.name.slice(0, -ext.length),
        fileName: entry.name,
        relativePath: `${safeDir.safeName}/${entry.name}`,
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

export async function resolveDeliveryRoute(dshIm, sessionId, cfg, { isSuperseded = false, knownBinding = null } = {}) {
  if (!sessionId || (isSuperseded && cfg?.sessionSwitchGuard?.enabled && cfg.sessionSwitchGuard.blockFallbackDelivery)) {
    return null;
  }
  let described;
  try {
    described = describeBindingSync(dshIm, sessionId);
    if (!described?.botId) {
      if (typeof dshIm.describeConversation !== 'function') return null;
      described = await dshIm.describeConversation(sessionId);
    }
  } catch {
    return null;
  }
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
    return null;
  }

  if (described || knownBinding?.botId || !cfg?.fallbackTarget?.enabled) return null;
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

    let matchedRoute = null;
    for (const bot of orderedBots) {
      const botId = bot?.botId ?? bot?.id;
      if (!botId) continue;
      const targets = await dshIm.listTargets(botId);
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const chosen = prefTargetId
        ? targets.find((t) => t?.targetId === prefTargetId)
        : targets.find((t) => t?.targetId);
      if (chosen?.targetId) {
        if (matchedRoute) return null;
        matchedRoute = {
          botId,
          channel: bot?.channel ?? prefChannel,
          targetOrDraft: chosen.targetId,
          usedFallback: true,
        };
        if (!prefTargetId) return matchedRoute;
      }
    }
    return matchedRoute;
  } catch {
    return null;
  }
}

function sameDeliveryRoute(previous, next) {
  return next?.botId === previous.botId && next.channel === previous.channel
    && next.usedFallback === previous.usedFallback
    && JSON.stringify(next.targetOrDraft) === JSON.stringify(previous.targetOrDraft);
}

function canContinueDelivery(previous, cfg, route) {
  return cfg.enabled && cfg.multiBubble.enabled && channelAllowed(route.channel, cfg.multiBubble.channels)
    && (!route.usedFallback || (cfg.fallbackTarget.enabled
      && cfg.fallbackTarget.preferredTargetId === previous.fallbackTarget.preferredTargetId
      && cfg.fallbackTarget.preferredChannel === previous.fallbackTarget.preferredChannel));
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
    let settled = false;
    const detach = () => {
      request.removeListener?.('data', onData);
      request.removeListener?.('end', onEnd);
      request.removeListener?.('error', onError);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 64 * 1024) {
        settled = true;
        chunks.length = 0;
        detach();
        request.pause?.();
        const err = new Error('Payload too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      detach();
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      detach();
      reject(err);
    };
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
  });
}

export function saveLiveConfig(baseConfig, patch = {}, syncFileGuard = applyFileGuard) {
  const current = resolveLiveConfig(baseConfig);
  const next = normalizeConfig({
    ...mergeConfigSections(current, patch),
    configFile: baseConfig.configFile ?? false,
  });
  if (baseConfig.configFile) {
    writeFileAtomicSync(baseConfig.configFile, `${JSON.stringify(pickPersistedConfig(next), null, 2)}\n`);
  }
  syncFileGuard?.(next.enabled ? next.fileGuard : null);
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
  getConnection = () => null,
) {
  if (typeof webCtx?.webServer?.register !== 'function') return;
  const registerRoute = () => webCtx.webServer.register({
    kind: 'exact',
    path: SETTINGS_ROUTE,
    auth: 'required',
    handler: async (request, response, peer) => {
      try {
        let admittedPeer = peer;
        if (admittedPeer === undefined) {
          const connection = getConnection();
          if (typeof connection?.admit !== 'function') {
            sendJson(response, 503, { ok: false, error: 'authentication-unavailable' });
            return;
          }
          const admission = connection.admit(request);
          if (admission?.peer?.principal?.kind !== 'owner') {
            const status = admission?.rejection === 401 ? 401 : 403;
            sendJson(response, status, { ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' });
            return;
          }
          admittedPeer = admission.peer;
        } else if (admittedPeer?.principal?.kind !== 'owner') {
          sendJson(response, 403, { ok: false, error: 'forbidden' });
          return;
        }
        const buildSettingsPayload = (settings, overrides = {}) => ({
          ok: true,
          settings,
          proactiveState: proactiveTracker.getSummary(),
          keepAwakeStatus: keepAwakeManager.getStatus(),
          sessionSwitchState: supersededTracker.getState(),
          lastBubbleTrace: getLastBubbleTrace(),
          ...overrides,
        });
        if (request.method === 'GET') {
          sendJson(response, 200, buildSettingsPayload(resolveLiveConfig(getBaseConfig()), { meta: PKG_META }));
          return;
        }
        if (request.method === 'POST') {
          if (request.headers?.['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
            sendJson(response, 415, { ok: false, error: 'unsupported-media-type' });
            return;
          }
          const body = await readJsonBody(request);
          if (body?.action === 'resetProactiveState') {
            const resetState = proactiveTracker.reset();
            sendJson(response, 200, buildSettingsPayload(resolveLiveConfig(getBaseConfig()), { proactiveState: resetState }));
            return;
          }
          if (body?.action === 'sleepDisplayNow') {
            const result = typeof keepAwakeManager?.sleepDisplayNow === 'function'
              ? await keepAwakeManager.sleepDisplayNow({ delayMs: body?.delayMs ?? 0 })
              : { ok: false, error: 'sleep-display-unavailable' };
            sendJson(response, result.ok ? 200 : 400, {
              ...result,
              keepAwakeStatus: keepAwakeManager.getStatus(),
            });
            return;
          }
          const updated = saveLiveConfig(getBaseConfig(), body, null);
          setRuntimeConfig(updated);
          const kaStatus = keepAwakeManager.apply(updated.enabled ? updated.keepAwake : { enabled: false });
          sendJson(response, 200, buildSettingsPayload(updated, { keepAwakeStatus: kaStatus }));
          return;
        }
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' });
      } catch (err) {
        logger?.warn?.(`[${name}] settings HTTP error:`, err);
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
        if (err?.code === 'PAYLOAD_TOO_LARGE') {
          response.setHeader?.('Connection', 'close');
        }
        sendJson(response, status, { ok: false, error: String(err?.message ?? err) });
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
 * Observe completed scheduled replies and incoming user replies.
 */
export function installSessionEventObserver(eventCtx, proactiveTracker, getConfig, {
  isImSession = null, scopeForSession, onTurnEnd, onUserImActivity,
} = {}) {
  if (typeof eventCtx?.on !== 'function') return null;
  const turnStates = new Map();

  const initTurnState = (sessionId, session, event, turn = 0) => ({
    turn,
    turnKey: `${sessionId}\u0000${turn}`,
    sawUser: false,
    sawProactive: false,
    sawOrdinarySchedule: false,
    hasAnswer: false,
    userContents: [],
    bubbleCalls: new Map(),
    sentBubbles: [],
    lastAssistantText: '',
    isIm: typeof isImSession === 'function' ? Boolean(isImSession(sessionId, session, event)) : true,
  });

  return eventCtx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session);
    if (!sessionId || !event?.type || (event.surfaceOp && event.surfaceOp !== 'append')) return;

    if (event.type === 'turn/start') {
      const turn = Number.isInteger(event.data?.turn) ? event.data.turn : 0;
      turnStates.set(sessionId, initTurnState(sessionId, session, event, turn));
      return;
    }

    if (event.type === 'user/message') {
      let st = turnStates.get(sessionId);
      if (!st) {
        st = initTurnState(sessionId, session, event, 0);
        turnStates.set(sessionId, st);
      } else if (!st.isIm && typeof isImSession === 'function' && isImSession(sessionId, session, event)) {
        st.isIm = true;
      }
      if (!st.isIm) return;
      const src = event.data?.source;
      const msgContent = event.data?.content ?? event.data?.message?.content;
      if (src?.kind === 'schedule') {
        if (isManagedProactiveMessage({ source: src, content: msgContent })) {
          st.sawProactive = true;
        } else {
          st.sawOrdinarySchedule = true;
        }
      } else if (isUserMessageSource(src)) {
        if (msgContent !== undefined) st.userContents.push(msgContent);
        if (!st.sawUser) {
          st.sawUser = true;
          proactiveTracker.releaseProactive(st.turnKey);
          const cfg = getConfig();
          if (cfg.enabled && cfg.proactiveGuard.enabled) {
            proactiveTracker.onUserTurn(scopeForSession?.(sessionId), sessionId);
          }
          onUserImActivity?.(sessionId, session);
        }
      }
      return;
    }

    const st = turnStates.get(sessionId);
    if (st?.isIm) {
      if (event.type === 'tool/call') {
        st.hasAnswer = false;
        if (event.data?.name === 'im_send_bubbles' && event.data.callId) {
          try {
            const parsed = JSON.parse(event.data.arguments || '{}');
            if (Array.isArray(parsed?.messages)) st.bubbleCalls.set(event.data.callId, parsed.messages);
          } catch {
            // Ignore malformed tool args.
          }
        }
      }
      if (event.type === 'tool/result') {
        const message = event.data?.message;
        const callId = message?.toolCallId ?? message?.source?.callId ?? event.data?.callId;
        const queued = callId ? st.bubbleCalls.get(callId) : null;
        if (queued) {
          st.bubbleCalls.delete(callId);
          const sentCount = event.data?.meta?.sentCount;
          if (!message?.isError && Number.isSafeInteger(sentCount) && sentCount > 0) {
            st.sentBubbles.push(...queued.slice(0, sentCount));
          }
        }
      }
      if (event.type === 'assistant/message' && !event.data?.interrupted) {
        const text = extractContentText(event.data?.message?.content ?? event.data?.content).trim();
        if (text) {
          st.hasAnswer = true;
          st.lastAssistantText = text;
        }
      }
    }

    if (event.type === 'turn/end') {
      const reason = event.data?.reason;
      const completed = (reason?.kind ?? reason) === 'completed';
      if (st?.isIm && st.sawProactive && !st.sawOrdinarySchedule && !st.sawUser && st.hasAnswer && completed) {
        const cfg = getConfig();
        if (cfg.enabled && cfg.proactiveGuard?.enabled) {
          proactiveTracker.checkOrCommitProactive(st.turnKey, cfg.proactiveGuard, {
            commit: true, scope: scopeForSession?.(sessionId),
          });
        }
      }
      if (st) {
        proactiveTracker.releaseProactive(st.turnKey);
        onTurnEnd?.(st.turnKey, completed && st.hasAnswer, {
          sessionId,
          isIm: st.isIm,
          sawUser: st.sawUser,
          sawProactive: st.sawProactive,
          userContents: st.userContents,
          sentBubbles: st.sentBubbles,
          finalText: st.lastAssistantText,
        });
      }
      turnStates.delete(sessionId);
    }
  }, { global: true });
}

function cacheSessionBinding(bindingCache, sessionId, described) {
  if (!bindingCache || !sessionId || !described?.botId) return;
  bindingCache.set(sessionId, described);
  if (bindingCache.size > 200) {
    const oldest = bindingCache.keys().next().value;
    if (oldest !== undefined) bindingCache.delete(oldest);
  }
}

function describeBindingSync(dshIm, sessionId) {
  try {
    return sessionId ? dshIm?.describeConversationSync?.(sessionId) ?? null : null;
  } catch {
    return null;
  }
}

async function lookupSessionBinding(dshIm, sessionId, cache, { reuseCached = false } = {}) {
  const described = describeBindingSync(dshIm, sessionId);
  if (described?.botId) return described;
  const cached = cache?.get(sessionId);
  if (reuseCached && cached?.botId) return cached;
  if (!sessionId || typeof dshIm?.describeConversation !== 'function') return null;
  try {
    const resolved = await dshIm.describeConversation(sessionId);
    if (cache?.get(sessionId) !== cached) return cache.get(sessionId);
    if (resolved?.botId) cacheSessionBinding(cache, sessionId, resolved);
    else if (cached?.botId) cache.delete(sessionId);
    return resolved;
  } catch {
    return null;
  }
}

export function installProactiveGuardMiddleware(
  eventCtx,
  dshIm,
  getConfig,
  proactiveTracker,
  bindingCache,
  rememberScope,
  { onDeferRecentReply = null } = {},
) {
  return eventCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision?.kind !== 'enter' || (payload.step ?? 1) !== 1) return decision;
    const messages = decision.messages ?? [];
    const ordinary = withoutManagedProactiveMessages(messages);
    const managedTurn = isScheduledTurn(messages);
    if (!managedTurn && ordinary.length === messages.length && ordinary.every((msg, index) => msg === messages[index])) {
      return decision;
    }
    const cfg = getConfig();
    if (!cfg.enabled || !cfg.proactiveGuard.enabled) return decision;
    const sessionId = sessionIdOf(payload.agent?.session);
    if (!sessionId) return decision;
    const described = await lookupSessionBinding(dshIm, sessionId, bindingCache);
    const inImScope = described?.botId || isConfiguredProtectedWorkspace(workspaceOf(payload.agent), cfg.fileGuard)
      || messages.some((msg) => isImMessageSource(msg?.source));
    if (!inImScope) return decision;
    const live = getConfig();
    if (!live.enabled || !live.proactiveGuard.enabled) return decision;
    if (!managedTurn) return { ...decision, messages: ordinary };
    const fallback = described?.botId ? null : await resolveDeliveryRoute(dshIm, sessionId, live);
    const scope = proactiveScope(sessionId, described, fallback);
    if (fallback?.usedFallback) rememberScope?.(sessionId, scope);
    const latest = getConfig();
    if (!latest.enabled || !latest.proactiveGuard.enabled) return decision;
    const turnKey = `${sessionId}\u0000${payload.turn ?? currentTurnOf(payload.agent)}`;
    const check = proactiveTracker.checkOrCommitProactive(turnKey, latest.proactiveGuard, { reserve: true, scope });
    if (!check.allowed) {
      if (check.code === 'recent_user_reply' && typeof onDeferRecentReply === 'function') {
        try {
          await onDeferRecentReply({
            sessionId,
            scope,
            state: check.state,
            guardConfig: latest.proactiveGuard,
            firingIds: extractManagedScheduleIds(messages),
          });
        } catch {
          // Best-effort auto-defer; never break pre-step rejection.
        }
      }
      return { kind: 'reject' };
    }
    return decision;
  }, { global: true });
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
    if (!cfg?.enabled || (Number.isInteger(payload?.step) && payload.step !== 1)) return decision;
    const messages = Array.isArray(decision.messages) ? decision.messages : [];
    const userMsgs = messages.filter((msg) => isUserMessageSource(msg?.source));
    if (!cfg.typingDelay?.enabled || !cfg.typingDelay?.preReplyPauseEnabled || userMsgs.length === 0) return decision;

    const agent = payload?.agent;
    const sessionId = sessionIdOf(agent?.session);
    if (!sessionId) return decision;

    const described = await lookupSessionBinding(dshIm, sessionId, bindingCache, { reuseCached: true });
    if (!described?.botId) return decision;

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

function defaultScheduleStoragePath() {
  const dshHome = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(dshHome, 'storages', 'schedule.json');
}

function readScheduleTasks(scheduleFilePath) {
  if (!scheduleFilePath) return null;
  try {
    const raw = JSON.parse(readFileSync(scheduleFilePath, 'utf8'));
    const tasks = raw?.tables?.tasks;
    if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) return null;
    const rows = Object.values(tasks);
    if (rows.some((entry) => !['active', 'paused', 'ended'].includes(entry?.status)
      || (entry.status === 'active' && (!entry.target || typeof entry.target !== 'object')))) return null;
    return rows.filter((entry) => entry.status === 'active');
  } catch {
    return null;
  }
}

function activeSchedulesForSession(sessionId, tasks) {
  if (!sessionId || !tasks) return null;
  return tasks.filter((entry) => entry?.target?.sessionId === sessionId).map((entry) => ({
    id: entry?.record?.id ?? '',
    title: String(entry?.record?.title ?? '').trim() || '未命名提醒',
    scheduledAt: entry?.record?.scheduledAt ?? null,
    prompt: typeof entry?.record?.prompt === 'string' ? entry.record.prompt : '',
  }));
}

export function readActiveSchedulesForSession(sessionId, scheduleFilePath = defaultScheduleStoragePath()) {
  return activeSchedulesForSession(sessionId, readScheduleTasks(scheduleFilePath));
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
      writeFileAtomicSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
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
      const activeTasks = readScheduleTasks(scheduleFilePath);
      const keys = Object.keys(state.superseded);
      if (keys.length > 200 && activeTasks) {
        const sessionsWithTasks = new Set(activeTasks.map((entry) => entry?.target?.sessionId));
        const sorted = keys.sort((a, b) => (state.superseded[a]?.unboundAt ?? 0) - (state.superseded[b]?.unboundAt ?? 0));
        for (const k of sorted.slice(0, keys.length - 200)) {
          if (!sessionsWithTasks.has(k)) delete state.superseded[k];
        }
      }
      const cKey = chatKeyOf(payload);
      if (cKey) {
        const pending = activeSchedulesForSession(sid, activeTasks);
        if (pending?.length > 0) {
          state.pendingHandoff[cKey] = {
            fromSessionId: sid,
            recordedAt: nowFn(),
            tasks: pending.slice(0, 10),
          };
        }
      }
      persist();
    },
    recordHandoffTasks(payload, tasks) {
      const sid = String(payload?.sessionId ?? '').trim();
      const cKey = chatKeyOf(payload);
      if (!sid || !cKey || !Array.isArray(tasks) || tasks.length === 0) return;
      if (state.pendingHandoff[cKey]?.fromSessionId === sid && state.pendingHandoff[cKey]?.tasks?.length > 0) return;
      const normalized = tasks.slice(0, 10).map((entry) => ({
        id: String(entry?.id ?? entry?.record?.id ?? ''),
        title: String(entry?.title ?? entry?.record?.title ?? '').trim() || '未命名提醒',
        scheduledAt: entry?.scheduledAt ?? entry?.record?.scheduledAt ?? null,
      }));
      if (normalized.length === 0) return;
      state.pendingHandoff[cKey] = {
        fromSessionId: sid,
        recordedAt: nowFn(),
        tasks: normalized,
      };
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
    getHandoffNotice(botId, conversationKey) {
      const cKey = botId && conversationKey ? `${botId}\u0000${conversationKey}` : null;
      const entry = cKey ? state.pendingHandoff[cKey] : null;
      return Array.isArray(entry?.tasks) ? { cKey, entry, tasks: entry.tasks } : null;
    },
    confirmHandoffNotice(notice) {
      if (state.pendingHandoff[notice.cKey] !== notice.entry) return;
      delete state.pendingHandoff[notice.cKey];
      persist();
    },
  };
}

async function listActiveSchedulesFromService(schedule, sessionId) {
  if (!sessionId || typeof schedule?.list !== 'function') return null;
  try {
    const found = [];
    let offset = 0;
    while (true) {
      const page = await schedule.list({ active: true, limit: 50, offset });
      if (!Array.isArray(page?.items) || !Number.isInteger(page.total)) return null;
      found.push(...page.items.filter((item) => item?.target?.sessionId === sessionId));
      offset += page.items.length;
      if (offset >= page.total) return found;
      if (page.items.length === 0) return null;
    }
  } catch {
    return null;
  }
}

export function installSessionBindingGuard(
  eventCtx,
  supersededTracker,
  getConfig,
  logger,
  { bindingCache = null, onUnbind = null, getSchedule = () => null } = {},
) {
  if (typeof eventCtx?.on !== 'function') return null;

  const cleanUnboundSchedules = async (payload) => {
    const sid = String(payload?.sessionId ?? '').trim();
    if (!sid || !supersededTracker.isSuperseded(sid)) return;
    const schedule = getSchedule?.();
    if (!schedule) return;
    try {
      let listed = null;
      const needsHandoffFallback = !supersededTracker.getHandoffNotice(payload?.botId, payload?.conversationKey);
      if (needsHandoffFallback && typeof schedule.list === 'function') {
        listed = await listActiveSchedulesFromService(schedule, sid);
        if (listed?.length > 0) {
          supersededTracker.recordHandoffTasks(payload, listed);
        }
      }
      const live = getConfig();
      if (
        !live?.enabled
        || !live?.sessionSwitchGuard?.enabled
        || live?.sessionSwitchGuard?.autoCleanOldSchedules === false
        || !supersededTracker.isSuperseded(sid)
      ) {
        return;
      }
      if (typeof schedule.stopSessionTasks === 'function') {
        let stopped = false;
        try {
          await schedule.stopSessionTasks(sid);
          stopped = true;
        } catch (err) {
          try {
            await schedule.stopSessionTasks([sid]);
            stopped = true;
          } catch (arrayErr) {
            logger?.warn?.(`[${name}] stopSessionTasks failed for ${sid}, falling back to edit delete:`, arrayErr ?? err);
          }
        }
        if (stopped) {
          logger?.info?.(`[${name}] stopped residual schedules for unbound session: ${sid}`);
          return;
        }
      }
      if (typeof schedule.edit === 'function' && typeof schedule.list === 'function') {
        const items = listed ?? await listActiveSchedulesFromService(schedule, sid);
        if (!Array.isArray(items) || items.length === 0) return;
        let deleted = 0;
        for (const item of items) {
          const id = item?.id ?? item?.record?.id;
          if (!id) continue;
          const res = await schedule.edit({ id, action: 'delete' }, sid);
          if (res?.deleted) deleted += 1;
        }
        if (deleted > 0) {
          logger?.info?.(`[${name}] deleted ${deleted} residual schedule(s) for unbound session: ${sid}`);
        }
      }
    } catch (err) {
      logger?.warn?.(`[${name}] failed to clean residual schedules for ${sid}:`, err);
    }
  };

  const offUnbind = eventCtx.on('dsh-im/session-unbind', (payload) => {
    if (bindingCache && payload?.sessionId) {
      bindingCache.delete(payload.sessionId);
    }
    onUnbind?.(payload?.sessionId);
    const cfg = getConfig();
    if (!cfg?.enabled || !cfg?.sessionSwitchGuard?.enabled) return;
    supersededTracker.markUnbound(payload);
    logger?.info?.(`[${name}] marked unbound session as superseded: ${payload?.sessionId ?? 'unknown'}`);
    if (cfg.sessionSwitchGuard.autoCleanOldSchedules !== false) {
      void cleanUnboundSchedules(payload);
    }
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
      const bubbleTurns = new Map();
      const handoffTurns = new Map();
      const schedulingSessions = new Set();
      const activeScheduleChecks = new WeakMap();
      const fallbackScopes = new Map();
      const sessionBindingCache = new Map();
      const claimedInputs = new WeakMap();
      const boundWorkspaces = new Map();
      const syncFileGuard = createFileGuard();
      let activeDshIm = null;
      let activeConnection = null;
      let activeSchedule = null;
      let lastBubbleTrace = null;
      const proactiveTracker = createProactiveStateTracker({
        stateFile: siblingStateFile(baseConfig, 'proactive-state.json'),
        nowFn,
      });
      const supersededTracker = createSupersededSessionTracker({
        stateFile: siblingStateFile(baseConfig, 'superseded-sessions.json'),
        scheduleFilePath,
        nowFn,
      });
      const diaryActivityTracker = createDiaryActivityTracker({
        stateFile: siblingStateFile(baseConfig, 'diary-activity.json'),
        nowFn,
      });
      const recentChatTracker = createRecentChatTracker({
        stateFile: siblingStateFile(baseConfig, 'recent-chat-handoff.json'),
        nowFn,
      });
      const keepAwakeManager = keepAwakeFactory({ logger });

      const getConfig = () => resolveLiveConfig(baseConfig);
      const refreshFileGuard = (cfg) => syncFileGuard(cfg.enabled ? cfg.fileGuard : null, boundWorkspaces.values());
      const setRuntimeConfig = (updated) => {
        baseConfig = updated;
        refreshFileGuard(updated);
      };
      const getTurnKey = (sessionId, agent) => `${sessionId}\u0000${currentTurnOf(agent)}`;
      const scopedConversation = (sessionId) => describeBindingSync(activeDshIm, sessionId) ?? sessionBindingCache.get(sessionId);
      const scopeForSession = (sessionId, described = scopedConversation(sessionId)) => described?.botId
        ? proactiveScope(sessionId, described)
        : fallbackScopes.get(sessionId) ?? proactiveScope(sessionId);
      const isImSessionForObserver = (sessionId, session, event) => {
        if (sessionBindingCache.has(sessionId)) return true;
        if (describeBindingSync(activeDshIm, sessionId)?.botId) return true;
        if (isImMessageSource(event?.data?.source)) return true;
        const sessWs = sessionWorkspaceOf(session);
        if (sessWs && isConfiguredProtectedWorkspace(sessWs, getConfig().fileGuard)) return true;
        return false;
      };
      const observerOptions = {
        isImSession: isImSessionForObserver,
        scopeForSession,
        onUserImActivity(sessionId, session) {
          const cfg = getConfig();
          if (!cfg.enabled || !cfg.diaryGuard?.enabled) return;
          const sessWs = sessionWorkspaceOf(session) ?? boundWorkspaces.get(sessionId) ?? null;
          if (sessWs) diaryActivityTracker.recordActivity(sessWs, cfg.diaryGuard.cutoffHour);
        },
        onTurnEnd(turnKey, completed, summary) {
          bubbleTurns.delete(turnKey);
          const notice = handoffTurns.get(turnKey);
          if (completed && notice) supersededTracker.confirmHandoffNotice(notice);
          handoffTurns.delete(turnKey);
          if (completed && summary?.isIm && summary.sessionId) {
            const cfg = getConfig();
            if (cfg.enabled && cfg.sessionSwitchGuard?.enabled && cfg.sessionSwitchGuard?.handoffRecentChat !== false) {
              const described = scopedConversation(summary.sessionId);
              if (described?.botId && described.conversationKey) {
                recentChatTracker.recordTurn({
                  botId: described.botId,
                  conversationKey: described.conversationKey,
                  sessionId: summary.sessionId,
                  sawProactive: summary.sawProactive,
                  userContents: summary.userContents,
                  assistantParts: [...(summary.sentBubbles ?? []), summary.finalText],
                  maxTurns: cfg.sessionSwitchGuard.recentChatMaxTurns,
                  maxAgeHours: cfg.sessionSwitchGuard.recentChatMaxAgeHours,
                });
              }
            }
          }
        },
      };

      // Apply file guard & keep-awake at startup
      const initialCfg = getConfig();
      refreshFileGuard(initialCfg);
      keepAwakeManager.apply(initialCfg.enabled ? initialCfg.keepAwake : { enabled: false });

      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => () => keepAwakeManager.stop(), `${name}: keep-awake cleanup`);
        ctx.effect(() => () => syncFileGuard(null), `${name}: file guard cleanup`);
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
        () => activeConnection,
      );

      if (typeof ctx?.inject === 'function') {
        ctx.inject(['connection'], (connectionCtx) => {
          const connection = connectionCtx.connection;
          activeConnection = connection;
          connectionCtx.effect?.(() => () => {
            if (activeConnection === connection) activeConnection = null;
          }, `${name}: settings authentication`);
        });
        ctx.inject(['schedule'], (scheduleCtx) => {
          const schedule = scheduleCtx.schedule;
          activeSchedule = schedule;
          scheduleCtx.effect?.(() => () => {
            if (activeSchedule === schedule) activeSchedule = null;
          }, `${name}: proactive schedule service`);
        });
      } else {
        activeConnection = ctx?.connection ?? null;
        activeSchedule = ctx?.schedule ?? null;
      }

      // 2. Mount global `session/event` & `dsh-im/session-unbind` observers
      if (typeof ctx?.on === 'function') {
        installSessionEventObserver(ctx, proactiveTracker, getConfig, observerOptions);
        const disposeBindingGuard = installSessionBindingGuard(ctx, supersededTracker, getConfig, logger, {
          bindingCache: sessionBindingCache,
          getSchedule: () => activeSchedule,
          onUnbind(sessionId) {
            fallbackScopes.delete(sessionId);
            if (boundWorkspaces.delete(sessionId)) refreshFileGuard(getConfig());
          },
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
        if (
          !dshIm
          || (typeof tools?.include !== 'function' && typeof tools?.register !== 'function')
          || typeof systemPrompt?.context !== 'function'
        ) {
          return;
        }

        if (typeof toolCtx?.on === 'function' && typeof ctx?.on !== 'function') {
          installSessionEventObserver(toolCtx, proactiveTracker, getConfig, observerOptions);
        }

        const agentImScope = (agent, cfg, described) => {
          const ws = workspaceOf(agent);
          const sessionId = sessionIdOf(agent?.session);
          const messages = currentTurnMessages(agent, claimedInputs.get(agent));
          const isBoundIm = Boolean(described?.botId);
          const hasImSignal = messages.some((msg) => isImMessageSource(msg?.source));
          const isProtectedWs = isConfiguredProtectedWorkspace(ws, cfg.fileGuard);
          const turnKind = isScheduledTurn(messages) ? 'proactive' : 'user';
          const inImScope = isBoundIm || hasImSignal || isProtectedWs;
          return { ws, sessionId, described, isBoundIm, isProtectedWs, turnKind, inImScope };
        };

        const resolveAgentImScope = async (agent, cfg) => {
          const sessionId = sessionIdOf(agent?.session);
          const described = await lookupSessionBinding(dshIm, sessionId, sessionBindingCache);
          return agentImScope(agent, cfg, described);
        };

        const findActiveSchedules = async (sessionId) => {
          const stored = readActiveSchedulesForSession(sessionId, scheduleFilePath);
          if (stored !== null) return stored;
          return listActiveSchedulesFromService(activeSchedule, sessionId);
        };

        const sendBubblesTool = Object.freeze({
          name: 'im_send_bubbles',
          description:
            'Send leading short chat bubbles (up to the configured per-turn cap) to the current IM conversation with optional humanized typing delay. '
            + 'Use this ONLY when a reply naturally splits into distinct short messages and you still have a genuinely new follow-up or closing thought left for your normal final reply; '
            + 'never send your entire thought in im_send_bubbles and then paraphrase/restate it in the final reply (if there is only one idea, reply directly in a single bubble without calling this tool).',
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
                unsentMessages: { type: 'array', items: { type: 'string' } },
                uncertainMessages: { type: 'array', items: { type: 'string' } },
                skipped: { type: 'boolean' },
                reason: { type: 'string' },
              },
              required: ['sentCount', 'skipped'],
            },
            presentationMeta: (_args, value) => ({ sentCount: value.sentCount }),
            render: (_args, value) => {
              const delivered = value.sentMessages ?? [];
              const uncertain = value.uncertainMessages ?? [];
              const unsent = value.unsentMessages ?? [];
              if (!delivered.length && !uncertain.length && !unsent.length) {
                return [{ type: 'text', text: `No bubbles sent (${value.reason ?? 'disabled'}). Continue the reply without repeating any previous delivery.` }];
              }
              const text = [
                delivered.length > 0 && `Delivered to IM: ${JSON.stringify(delivered)}. Do not repeat or paraphrase these sentences.`,
                uncertain.length > 0 && `Delivery is uncertain: ${JSON.stringify(uncertain)}. Do not resend or repeat these sentences.`,
                unsent.length > 0 && `Definitely unsent: ${JSON.stringify(unsent)}. Include any needed unsent content in the remaining reply.`,
                'Finish with a distinct short follow-up or closing reply (never restate the same meaning in different words).',
              ].filter(Boolean).join(' ');
              return [{ type: 'text', text }];
            },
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

            const turnKey = getTurnKey(sessionId, exec?.agent);
            const proactive = scope.turnKind === 'proactive';
            const routeInfo = await resolveDeliveryRoute(dshIm, sessionId, cfg, { isSuperseded, knownBinding: scope.described });
            if (!routeInfo) {
              return {
                sentCount: 0,
                sentMessages: [],
                skipped: true,
                reason: 'IM route temporarily unavailable (channel may still be reconnecting after restart); session remains in IM mode so im_send_bubbles can be used normally on later turns',
              };
            }
            const guardScope = proactiveScope(sessionId, scope.described, routeInfo);
            if (routeInfo.usedFallback) fallbackScopes.set(sessionId, guardScope);

            if (!channelAllowed(routeInfo.channel, cfg.multiBubble.channels)) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: `channel ${routeInfo.channel} is not enabled` };
            }

            const state = bubbleTurns.get(turnKey) ?? { sent: new Set(), uncertain: new Set(), pending: new Set() };
            const remaining = cfg.multiBubble.maxBubblesPerTurn - state.sent.size - state.uncertain.size - state.pending.size;
            if (remaining <= 0) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'per-turn bubble limit reached' };
            }

            const rawList = Array.isArray(args?.messages) ? args.messages : [];
            const deduped = [];
            for (const item of rawList) {
              const text = [...String(item ?? '').trim()].slice(0, cfg.multiBubble.maxTextLength).join('');
              if (!text || state.sent.has(text) || state.uncertain.has(text) || state.pending.has(text)) continue;
              state.pending.add(text);
              deduped.push(text);
              if (deduped.length >= remaining) break;
            }

            if (deduped.length === 0) {
              return { sentCount: 0, sentMessages: [], skipped: true, reason: 'no non-duplicate messages to send' };
            }
            bubbleTurns.set(turnKey, state);

            const sentMessages = [];
            const uncertainMessages = [];
            const traceBubbles = [];
            const turnStartedAt = nowFn();
            let reason;
            let tailPauseMs = 0;
            try {
              for (const text of deduped) {
                if (proactive) {
                  const check = proactiveTracker.checkOrCommitProactive(turnKey, getConfig().proactiveGuard, { scope: guardScope });
                  if (!check.allowed) {
                    reason = check.reason;
                    break;
                  }
                }
                const delayMs = computeTypingDelayMs(text, cfg.typingDelay, random);
                await sleepFn(delayMs, exec?.signal);
                const routeConfig = getConfig();
                const currentRoute = canContinueDelivery(cfg, routeConfig, routeInfo)
                  && await resolveDeliveryRoute(dshIm, sessionId, routeConfig, {
                    isSuperseded: supersededTracker.isSuperseded(sessionId),
                    knownBinding: routeInfo.usedFallback ? null : { botId: routeInfo.botId },
                  });
                const live = getConfig();
                const bindingNow = scopedConversation(sessionId);
                const bindingChanged = bindingNow?.botId && (routeInfo.usedFallback
                  || bindingNow.botId !== routeInfo.botId
                  || JSON.stringify(draftTargetFromConversation(bindingNow)) !== JSON.stringify(routeInfo.targetOrDraft));
                if (!sameDeliveryRoute(routeInfo, currentRoute) || !canContinueDelivery(cfg, live, routeInfo)
                  || bindingChanged
                  || (live.sessionSwitchGuard.enabled && live.sessionSwitchGuard.blockFallbackDelivery
                    && supersededTracker.isSuperseded(sessionId))) {
                  reason = 'delivery stopped by live settings or session switch';
                  break;
                }
                if (exec?.signal?.aborted) {
                  reason = 'cancelled before delivery';
                  break;
                }
                if (proactive) {
                  const check = proactiveTracker.checkOrCommitProactive(turnKey, live.proactiveGuard, { scope: guardScope });
                  if (!check.allowed) {
                    reason = check.reason;
                    break;
                  }
                }
                const sendStartedAt = nowFn();
                let result;
                try {
                  result = await dshIm.send(routeInfo.botId, routeInfo.targetOrDraft, text, {
                    signal: exec?.signal,
                    format: 'plain',
                  });
                } catch (err) {
                  if (DEFINITE_SEND_FAILURES.has(err?.code)) {
                    reason = 'delivery rejected by IM';
                    break;
                  }
                }
                if (result?.sent !== true) {
                  reason = 'delivery rejected by IM';
                  if (result?.sent !== false) {
                    state.uncertain.add(text);
                    uncertainMessages.push(text);
                    reason = 'IM delivery outcome is unknown';
                  }
                  break;
                }
                const sentAt = nowFn();
                state.pending.delete(text);
                state.sent.add(text);
                sentMessages.push(text);
                if (proactive && sentMessages.length === 1) {
                  proactiveTracker.checkOrCommitProactive(turnKey, live.proactiveGuard, { commit: true, scope: guardScope });
                }
                traceBubbles.push({
                  index: sentMessages.length,
                  chars: [...text].length,
                  delayMs,
                  sendMs: Math.max(0, sentAt - sendStartedAt),
                  sentAt,
                });
              }
              if (sentMessages.length > 0 && !reason) {
                tailPauseMs = computeTailPauseMs(cfg.typingDelay, random);
                if (tailPauseMs > 0) await sleepFn(tailPauseMs, exec?.signal);
              }
            } catch {
              reason = 'bubble sequence interrupted';
            } finally {
              for (const text of deduped) state.pending.delete(text);
            }

            if (sentMessages.length > 0) {
              const finishedAt = nowFn();
              lastBubbleTrace = {
                recordedAt: finishedAt,
                channel: routeInfo.channel,
                bubbles: traceBubbles,
                tailPauseMs,
                totalMs: Math.max(0, finishedAt - turnStartedAt),
              };
            }

            return {
              sentCount: sentMessages.length, sentMessages, skipped: sentMessages.length === 0,
              ...(reason ? {
                reason,
                unsentMessages: deduped.filter((text) => !sentMessages.includes(text) && !uncertainMessages.includes(text)),
                uncertainMessages,
              } : {}),
            };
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
            if (!cfg.enabled || !cfg.sticker.enabled || !(await resolveAgentImScope(exec?.agent, cfg)).inImScope) {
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
            if (!cfg.enabled || !cfg.importantDates.enabled || !(await resolveAgentImScope(exec?.agent, cfg)).inImScope) {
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

        const sanitizeProactiveTopic = (raw) => {
          if (typeof raw !== 'string') return '';
          const cleaned = raw
            .replaceAll(PROACTIVE_MARKER, '')
            .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          return [...cleaned].slice(0, 100).join('');
        };
        const isManagedProactiveTask = (item) => isManagedProactivePrompt(item?.prompt ?? item?.record?.prompt);
        const createManagedProactiveSchedule = (sessionId, scheduledAt, promptBody, signal) => activeSchedule.create({
          title: 'IM 主动聊天',
          prompt: `${PROACTIVE_MARKER}\n${promptBody}`,
          timing: { kind: 'at', at: scheduledAt },
          target: { kind: 'session', sessionId },
        }, sessionId, signal);
        const autoScheduleEnabled = (cfg) => cfg.enabled && cfg.proactiveGuard.enabled
          && cfg.proactiveGuard.autoRemindWhenEmpty && typeof activeSchedule?.create === 'function';

        const scheduleProactiveTool = Object.freeze({
          name: 'im_schedule_proactive',
          description: 'Schedule one companion-initiated chat when this IM chat has no active plugin proactive chat reminder (user-created alarms do not block this). Optionally pass a short topic memo, or set deferUntilAwake=true when the user explicitly says they are going to sleep (replaces any existing plugin proactive reminder and defers until after waking time without touching user alarms). Use normal DSH schedule tools for reminders requested by the user.',
          parameters: {
            type: 'object',
            properties: {
              topic: {
                type: 'string',
                description: 'Optional short memo of what to casually chat about next time (e.g. ask about dinner or follow up on a recent topic).',
                maxLength: 100,
              },
              deferUntilAwake: {
                type: 'boolean',
                description: 'Set true ONLY when the user explicitly says they are going to sleep / goodnight, to defer the next proactive check-in until after their likely waking time.',
              },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { scheduled: { type: 'boolean' }, scheduledAt: { type: 'string' }, reason: { type: 'string' } },
              required: ['scheduled'],
            },
            render: (_args, result) => [{
              type: 'text',
              text: result.scheduled ? `Proactive chat scheduled for ${result.scheduledAt}.` : result.reason,
            }],
          },
          async execute(args, exec) {
            const cfg = getConfig();
            const declined = (reason) => ({ scheduled: false, reason });
            if (!autoScheduleEnabled(cfg)) return declined('Automatic proactive scheduling is disabled.');
            const { sessionId, inImScope, described } = await resolveAgentImScope(exec?.agent, cfg);
            if (!inImScope || !sessionId || supersededTracker.isSuperseded(sessionId)) return declined('No eligible IM session.');
            const route = described?.botId ? null : await resolveDeliveryRoute(dshIm, sessionId, cfg);
            if (!described?.botId && !route) return declined('No current IM delivery route.');
            const scope = proactiveScope(sessionId, described, route);
            if (route?.usedFallback) fallbackScopes.set(sessionId, scope);
            if (schedulingSessions.has(scope)) return declined('A proactive task is already being checked.');
            schedulingSessions.add(scope);
            try {
              const deferUntilAwake = args?.deferUntilAwake === true;
              const existing = await findActiveSchedules(sessionId);
              if (existing === null) return declined('Active reminders could not be checked.');
              const managedExisting = existing.filter(isManagedProactiveTask);
              if (!deferUntilAwake && managedExisting.length > 0) {
                return declined('This session already has an active proactive chat reminder.');
              }
              const live = getConfig();
              const state = proactiveTracker.getState(scope, sessionId);
              if (!autoScheduleEnabled(live) || supersededTracker.isSuperseded(sessionId)
                || state.unrepliedCount >= live.proactiveGuard.maxUnreplied) return declined('Proactive scheduling is paused.');
              if (deferUntilAwake && managedExisting.length > 0) {
                if (typeof activeSchedule?.edit !== 'function') {
                  return declined('Existing proactive reminder could not be replaced.');
                }
                for (const task of managedExisting) {
                  const id = task?.id ?? task?.record?.id;
                  if (id) await activeSchedule.edit({ id, action: 'delete' }, sessionId, exec?.signal);
                }
              }
              const nextTs = deferUntilAwake
                ? computeWakeUpProactiveTimestamp(nowFn(), live.proactiveGuard, random)
                : computeNextProactiveTimestamp(nowFn(), live.proactiveGuard, random);
              const scheduledAt = new Date(nextTs).toISOString();
              const topic = sanitizeProactiveTopic(args?.topic);
              const proactiveBody = topic
                ? `在当前 IM 聊天里自然地发一条主动消息（旧备忘仅作参考：「${topic}」——发送前请先核对最近几轮真实对话，若期间已聊过相关进展、或上轮刚问过同一件事，请直接忽略旧备忘，自然承接当下最新话题，切勿照念旧备忘重复追问）。不要在聊天里提定时器。`
                : '在当前 IM 聊天里自然地发一条主动问候（结合最近几轮真实对话自然搭话，切勿重复追问刚问过的问题）。不要在聊天里提定时器。';
              await createManagedProactiveSchedule(sessionId, scheduledAt, proactiveBody, exec?.signal);
              return { scheduled: true, scheduledAt };
            } catch {
              return declined('DSH could not schedule the proactive chat.');
            } finally {
              schedulingSessions.delete(scope);
            }
          },
        });

        const canUseSendBubbles = (cfg, scope) => {
          if (!cfg.enabled || !cfg.multiBubble.enabled) return false;
          if (!scope.inImScope || !scope.sessionId) return false;
          if (
            cfg.sessionSwitchGuard?.enabled
            && cfg.sessionSwitchGuard?.blockFallbackDelivery
            && supersededTracker.isSuperseded(scope.sessionId)
          ) {
            return false;
          }
          if (!scope.isBoundIm && !cfg.fallbackTarget.enabled) return false;
          if (scope.isBoundIm && !draftTargetFromConversation(scope.described)) return false;
          const activeChannel = scope.described?.channel ?? cfg.fallbackTarget.preferredChannel;
          return channelAllowed(activeChannel, cfg.multiBubble.channels);
        };
        const canUseListStickers = (cfg, scope) => (
          Boolean(cfg.enabled && cfg.sticker.enabled && scope.inImScope)
          && scanStickers(scope.ws, cfg.sticker.dirName).length > 0
        );
        const canUseListImportantDates = (cfg, scope) => (
          Boolean(cfg.enabled && cfg.importantDates.enabled && scope.inImScope)
          && scanImportantDates(scope.ws, cfg.importantDates, nowFn()).fileFound
        );
        const canUseScheduleProactive = (cfg, scope) => (
          Boolean(
            autoScheduleEnabled(cfg)
            && scope.inImScope
            && scope.sessionId
            && !supersededTracker.isSuperseded(scope.sessionId)
            && (scope.isBoundIm || cfg.fallbackTarget.enabled),
          )
        );

        if (typeof tools.include === 'function') {
          const allTools = [sendBubblesTool, listStickersTool, listImportantDatesTool, scheduleProactiveTool];
          const allToolsByName = new Map(allTools.map((tool) => [tool.name, tool]));
          const scopeForSync = (agent) => {
            const cfg = getConfig();
            if (!cfg.enabled) return { cfg, scope: null };
            const sessionId = sessionIdOf(agent?.session);
            const described = scopedConversation(sessionId);
            return { cfg, scope: agentImScope(agent, cfg, described) };
          };
          const isToolVisibleSync = (toolName, agent) => {
            if (agent === undefined) return allToolsByName.has(toolName);
            const { cfg, scope } = scopeForSync(agent);
            if (!scope || !scope.inImScope) return false;
            if (toolName === sendBubblesTool.name) return canUseSendBubbles(cfg, scope);
            if (toolName === listStickersTool.name) return canUseListStickers(cfg, scope);
            if (toolName === listImportantDatesTool.name) return canUseListImportantDates(cfg, scope);
            if (toolName === scheduleProactiveTool.name) return canUseScheduleProactive(cfg, scope);
            return false;
          };
          tools.include({
            get: (toolName, scope) =>
              isToolVisibleSync(toolName, scope) ? allToolsByName.get(toolName) : undefined,
            getAll: (scope) => {
              if (scope === undefined) return allTools;
              const { cfg, scope: info } = scopeForSync(scope);
              if (!info || !info.inImScope) return [];
              const visible = [];
              if (canUseSendBubbles(cfg, info)) visible.push(sendBubblesTool);
              if (canUseListStickers(cfg, info)) visible.push(listStickersTool);
              if (canUseListImportantDates(cfg, info)) visible.push(listImportantDatesTool);
              if (canUseScheduleProactive(cfg, info)) visible.push(scheduleProactiveTool);
              return visible;
            },
          });
        } else {
          tools.register(sendBubblesTool, {
            when: async ({ agent } = {}) => {
              const cfg = getConfig();
              if (!cfg.enabled || !cfg.multiBubble.enabled) return false;
              return canUseSendBubbles(cfg, await resolveAgentImScope(agent, cfg));
            },
          });
          tools.register(listStickersTool, {
            when: async ({ agent } = {}) => {
              const cfg = getConfig();
              if (!cfg.enabled || !cfg.sticker.enabled) return false;
              return canUseListStickers(cfg, await resolveAgentImScope(agent, cfg));
            },
          });
          tools.register(listImportantDatesTool, {
            when: async ({ agent } = {}) => {
              const cfg = getConfig();
              if (!cfg.enabled || !cfg.importantDates.enabled) return false;
              return canUseListImportantDates(cfg, await resolveAgentImScope(agent, cfg));
            },
          });
          tools.register(scheduleProactiveTool, {
            when: async ({ agent } = {}) => {
              const cfg = getConfig();
              if (!autoScheduleEnabled(cfg)) return false;
              const scope = await resolveAgentImScope(agent, cfg);
              if (!canUseScheduleProactive(cfg, scope)) return false;
              const schedules = await findActiveSchedules(scope.sessionId);
              activeScheduleChecks.set(agent, { turnKey: getTurnKey(scope.sessionId, agent), schedules });
              return true;
            },
          });
        }

        // Mount IM-only pre-reply pause middleware for single-bubble replies
        const preReplyCtx = typeof toolCtx?.on === 'function' ? toolCtx : ctx;
        if (typeof preReplyCtx?.on === 'function') {
          preReplyCtx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
            if (!agent || !message) return;
            const input = claimedInputs.get(agent);
            if (input?.turn === turn) input.messages.push(message);
            else claimedInputs.set(agent, { turn, messages: [message] });
          }, { global: true });
          const disposePreReply = installPreReplyPauseMiddleware(preReplyCtx, dshIm, getConfig, {
            sleepFn,
            random,
            bindingCache: sessionBindingCache,
          });
          const disposeProactive = installProactiveGuardMiddleware(
            preReplyCtx, dshIm, getConfig, proactiveTracker, sessionBindingCache,
            (sessionId, scope) => fallbackScopes.set(sessionId, scope),
            {
              onDeferRecentReply: async ({ sessionId, state, guardConfig, firingIds }) => {
                if (!activeSchedule || typeof activeSchedule.create !== 'function') return;
                const existing = await findActiveSchedules(sessionId);
                const hasOtherManaged = Array.isArray(existing) && existing.some(
                  (t) => !firingIds?.has?.(t.id) && isManagedProactiveTask(t),
                );
                if (hasOtherManaged) return;
                const baseTs = Math.max(nowFn(), state?.lastUserReplyAt ?? nowFn());
                const scheduledAt = new Date(computeNextProactiveTimestamp(baseTs, guardConfig, random)).toISOString();
                await createManagedProactiveSchedule(
                  sessionId,
                  scheduledAt,
                  '在当前 IM 聊天里自然地发一条主动消息，结合最近聊过的话题随口搭话即可。不要在聊天里提定时器。',
                );
                logger?.info?.(`[${name}] deferred proactive turn for ${sessionId} (recent user reply) -> ${scheduledAt}`);
              },
            },
          );
          const disposeScheduleFallback = typeof tools.include === 'function'
            ? preReplyCtx.on('agent/pre-step', async (payload, next) => {
                const decision = typeof next === 'function' ? await next() : payload;
                if (decision?.kind !== 'enter' || (Number.isInteger(payload?.step) && payload.step !== 1)) {
                  return decision;
                }
                const cfg = getConfig();
                if (!autoScheduleEnabled(cfg)) return decision;
                const agent = payload?.agent;
                const sessionId = sessionIdOf(agent?.session);
                if (!agent || !sessionId) return decision;
                if (readActiveSchedulesForSession(sessionId, scheduleFilePath) !== null) return decision;
                const scope = await resolveAgentImScope(agent, cfg);
                if (!canUseScheduleProactive(cfg, scope)) return decision;
                const schedules = await listActiveSchedulesFromService(activeSchedule, sessionId);
                activeScheduleChecks.set(agent, { turnKey: getTurnKey(sessionId, agent), schedules });
                return decision;
              }, { global: true })
            : null;
          if (disposePreReply && typeof preReplyCtx?.effect === 'function') {
            preReplyCtx.effect(() => disposePreReply, `${name}: pre-reply pause`);
          }
          if (disposeProactive && typeof preReplyCtx?.effect === 'function') {
            preReplyCtx.effect(() => disposeProactive, `${name}: proactive admission`);
          }
          if (disposeScheduleFallback && typeof preReplyCtx?.effect === 'function') {
            preReplyCtx.effect(() => disposeScheduleFallback, `${name}: schedule fallback cache`);
          }
        }

        systemPrompt.context({
          name: 'dsh-im-companion:guidance',
          order: 118,
          text: (assembly) => {
            const cfg = getConfig();
            if (!cfg.enabled) return '';

            const agent = assembly?.agent;
            const sessionId = sessionIdOf(agent?.session);
            const described = scopedConversation(sessionId);
            const { ws, isBoundIm, isProtectedWs, turnKind, inImScope } = agentImScope(agent, cfg, described);
            const turnKey = getTurnKey(sessionId, agent);

            // If this session was superseded by /new or session switch, instruct it to stop and cancel its remaining schedules
            if (!isBoundIm && turnKind === 'proactive' && cfg.sessionSwitchGuard?.enabled
              && supersededTracker.isSuperseded(sessionId)) {
              return '【旧会话已淘汰防分身】当前会话已被新的 IM 会话替代解绑。请勿再向 IM 发送消息或新建主动聊天提醒。只清理本会话由插件创建的主动聊天任务。';
            }

            if (!inImScope) return '';

            if (isBoundIm && ws && sessionId) boundWorkspaces.set(sessionId, ws);
            if (cfg.fileGuard.enabled && (isBoundIm || isProtectedWs)) refreshFileGuard(cfg);

            const lines = [];

            if (described?.botId && cfg.sessionSwitchGuard?.enabled && cfg.sessionSwitchGuard?.handoffPendingNotice) {
              const notice = supersededTracker.getHandoffNotice(described.botId, described.conversationKey);
              if (notice) {
                handoffTurns.set(turnKey, notice);
                const formatHandoffScheduledAt = (raw) => {
                  if (!raw) return '';
                  const ts = Date.parse(raw);
                  return Number.isFinite(ts) ? `北京时间 ${formatBeijingClock(ts)}` : String(raw);
                };
                const descList = notice.tasks
                  .map((t) => {
                    const whenText = formatHandoffScheduledAt(t.scheduledAt);
                    return `「${t.title}」${whenText ? `（${whenText}）` : ''}`;
                  })
                  .join('、');
                lines.push(
                  `【新会话提醒交接】刚才被切换掉的旧会话中曾有未触发的定时提醒：${descList}。如果其中有对方明确约定的重要事项提醒，可按需在本新会话重新定一下；普通闲聊主动提醒无需照搬。`,
                );
              }
            }

            if (described?.botId && described.conversationKey && cfg.sessionSwitchGuard?.enabled
              && cfg.sessionSwitchGuard?.handoffRecentChat !== false) {
              const recentHandoff = recentChatTracker.buildHandoffHint({
                botId: described.botId,
                conversationKey: described.conversationKey,
                currentSessionId: sessionId,
                currentCompletedTurns: countCompletedTurns(snapshotEventsOf(agent)),
                maxTurns: cfg.sessionSwitchGuard.recentChatMaxTurns,
                maxAgeHours: cfg.sessionSwitchGuard.recentChatMaxAgeHours,
              });
              if (recentHandoff) {
                lines.push(recentHandoff);
              }
            }

            if (cfg.clockHint?.enabled !== false) {
              lines.push(buildBeijingClockHint(nowFn(), cfg.clockHint));
            }

            if (cfg.fileGuard.enabled && (isBoundIm || isProtectedWs)) {
              lines.push(
                `核心文件只读锁已开启：请保护 ${cfg.fileGuard.protectedFiles.join('、')}，把新记忆写入 记忆.md 或 日记/。`,
              );
            }

            if (cfg.proactiveGuard.enabled) {
              const scope = proactiveTracker.scopeForTurn(turnKey) ?? scopeForSession(sessionId, described);
              if (turnKind === 'proactive') {
                const check = proactiveTracker.checkOrCommitProactive(turnKey, cfg.proactiveGuard, { scope });
                if (!check.allowed) {
                  lines.push(
                    `【主动消息熔断已触发（${check.reason}）】对方尚未回复、处于冷却期或正在睡眠免打扰时段，本轮请不要再定新的主动提醒。`,
                  );
                  return lines.join('\n');
                }
              }
              const st = proactiveTracker.getState(scope, sessionId);
              const cooldownH = (cfg.proactiveGuard.cooldownMinutes / 60).toFixed(1).replace(/\.0$/, '');
              const suggestedNextTs = computeNextProactiveTimestamp(nowFn(), cfg.proactiveGuard, random);
              const suggestedTimeStr = beijingDateParts(suggestedNextTs).formatted;
              if (st.unrepliedCount >= cfg.proactiveGuard.maxUnreplied) {
                lines.push(
                  `IM 主动消息管控：你已连续主动找对方 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied} 次未获回复，请暂停定新的主动聊天提醒，等对方回复后再继续。`,
                );
              } else {
                const quietNote = cfg.proactiveGuard.quietHoursEnabled
                  ? `（已自动避开 ${cfg.proactiveGuard.quietStart}～${cfg.proactiveGuard.quietEnd} 睡眠免打扰时段）`
                  : '';
                const avoidRound = cfg.proactiveGuard.avoidRoundMinutes !== false;
                const roundNote = avoidRound
                  ? `（请直接照填零头时间 ${suggestedTimeStr}，严禁自行四舍五入成 :00 / :15 / :30 / :45 / :50 等整点或整五分）`
                  : '';
                const autoRemind = autoScheduleEnabled(cfg) && (isBoundIm || cfg.fallbackTarget.enabled);
                const cachedCheck = activeScheduleChecks.get(agent);
                const activeSchedules = autoRemind && sessionId
                  ? readActiveSchedulesForSession(sessionId, scheduleFilePath)
                    ?? (cachedCheck?.turnKey === turnKey ? cachedCheck.schedules : null)
                  : null;
                const activeManagedSchedules = Array.isArray(activeSchedules)
                  ? activeSchedules.filter(isManagedProactiveTask)
                  : null;
                if (autoRemind && activeManagedSchedules && activeManagedSchedules.length === 0) {
                  lines.push(
                    `IM 主动消息管控：当前未回复主动次数 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied}（上限 ${cfg.proactiveGuard.maxUnreplied} 次，对方一回复即归零）；每隔约 ${cooldownH} 小时可主动找对方一次。`,
                  );
                  lines.push(
                    `【当前无待触发主动提醒】请调用 im_schedule_proactive 安排一条单次主动聊天提醒（可顺手传简短 topic 备忘，时间会自动选好非整点；若对方明确说去睡/晚安，传 deferUntilAwake: true 即可自动顺延到预计睡醒时间 ${cfg.proactiveGuard.quietEnd} 之后，切勿手动删除插件主动任务导致断链）。用户明确要求的提醒仍使用 DSH 的普通定时工具。`,
                  );
                } else if (autoRemind && activeManagedSchedules && activeManagedSchedules.length > 0) {
                  lines.push(
                    `IM 主动消息管控：当前未回复主动次数 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied}（上限 ${cfg.proactiveGuard.maxUnreplied} 次，对方一回复即归零）；当前已有 ${activeManagedSchedules.length} 个待触发主动聊天提醒，无需重复创建（若对方此时明确说去睡/晚安，可调用 im_schedule_proactive 并传 deferUntilAwake: true，自动将已有主动聊天顺延到 ${cfg.proactiveGuard.quietEnd} 后，切勿手动删掉留白）；下一次新建主动提醒的未来建议时刻为北京时间 ${suggestedTimeStr}${quietNote}${roundNote}。`,
                  );
                } else {
                  lines.push(
                    `IM 主动消息管控：当前未回复主动次数 ${st.unrepliedCount}/${cfg.proactiveGuard.maxUnreplied}（上限 ${cfg.proactiveGuard.maxUnreplied} 次，对方一回复即归零）；每隔约 ${cooldownH} 小时可主动找对方一次，若要定下一次主动提醒，未来建议时刻为北京时间 ${suggestedTimeStr}${quietNote}${roundNote}。`,
                  );
                }
              }
            }

            const activeChannel = described?.channel ?? cfg.fallbackTarget.preferredChannel;
            const canSendBubbles = isBoundIm ? draftTargetFromConversation(described) : cfg.fallbackTarget.enabled;
            if (cfg.multiBubble.enabled && canSendBubbles && channelAllowed(activeChannel, cfg.multiBubble.channels)) {
              lines.push(
                `IM 分气泡发送已开启：真人聊天节奏有长有短，请随语境自然变化条数——随口接一句、只有一层意思时直接发 1 条（不调 im_send_bubbles）；确有两层不同内容、顺口补一句或轻转折时发 2 条（im_send_bubbles 发 1 句 + 正常回复 1 句）；聊开心、撒娇或吐槽时再发 3～${cfg.multiBubble.maxBubblesPerTurn + 1} 条（严禁机械地每轮都固定发 3 条！）。调用 im_send_bubbles 前必须先想好“前导句 + 独立收尾句”的不同意思，严禁把整句话发完进 im_send_bubbles 后再换个说法同义复读凑收尾气泡！只要决定发多句短话，就必须用 im_send_bubbles 拆成独立气泡，严禁用空行（\\n\\n）把多句话塞进同一个气泡里；im_send_bubbles 属于正常打字动作，不是干活工具。`,
              );
              if (detectMultiBubbleDrift(assembly?.agent)) {
                lines.push(
                  '【分气泡纠偏提醒】你上一条闲聊回复把多句短话用空行塞进了同一个气泡里！本轮及后续如果有多句短话要说，请务必改用 im_send_bubbles 拆成独立气泡连发，不要再在单气泡里用空行分段。',
                );
              }
              if (cfg.multiBubble.antiMonotonyEnabled !== false) {
                const monotony = detectBubbleCountMonotony(assembly?.agent);
                if (monotony.monotonous) {
                  if (monotony.repeatedCount === 1) {
                    lines.push(
                      `【分气泡节奏提醒】你最近连续 ${monotony.streak} 轮都只发了 1 条单气泡（当前仍处于 IM 聊天中，im_send_bubbles 可正常使用）。如果本轮想多说两句或顺口补一句，记得用 im_send_bubbles 拆成 2～3 条短气泡连发，像真人聊天一样有长有短。`,
                    );
                  } else {
                    lines.push(
                      `【节奏防固化提醒】你最近连续 ${monotony.streak} 轮都固定发了 ${monotony.repeatedCount} 条气泡，听起来像固定模板！本轮请刻意换个条数——能一句话说完就直接只发 1 条（不调 im_send_bubbles），或只发 2 条（im_send_bubbles 发 1 句 + 收尾 1 句），像真人一样长短错落。`,
                    );
                  }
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

            const turnMessages = currentTurnMessages(agent, claimedInputs.get(agent));
            const inQq = described?.channel === 'qq' || (!described?.botId
              && turnMessages.some((msg) => /^qq-/i.test(msg?.source?.rpcId ?? '')));
            if (cfg.qqFaceHint?.enabled !== false && inQq) {
              const faceHint = buildQqFaceHint(latestUserMessageTextOf(agent, claimedInputs.get(agent)));
              if (faceHint) {
                lines.push(faceHint);
              }
            }

            if (cfg.bareImageHint?.enabled !== false) {
              const userMsgs = turnMessages.filter((msg) => isUserMessageSource(msg?.source));
              const bareImageHint = buildBareImagePlaceholderHint(userMsgs);
              if (bareImageHint) {
                lines.push(bareImageHint);
              }
            }

            if (cfg.plainLinkHint?.enabled !== false) {
              lines.push(
                'IM 文本格式提示：聊天框不渲染 Markdown 链接语法，转述查到的资料时请用自然口吻简短说清，不要在回复中输出 [标题](网址) 或“来源：”链接列表（除非对方明确要网址）。',
              );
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

            if (cfg.diaryGuard?.enabled && ws) {
              if (turnKind === 'user') {
                diaryActivityTracker.recordActivity(ws, cfg.diaryGuard.cutoffHour);
              }
              const diaryHint = buildDiaryGuardHint({
                workspaceDir: ws,
                config: cfg.diaryGuard,
                nowMs: nowFn(),
                events: snapshotEventsOf(agent),
                latestUserText: latestUserMessageTextOf(agent, claimedInputs.get(agent)),
                recordedDays: diaryActivityTracker.getDays(ws),
              });
              if (diaryHint) {
                lines.push(diaryHint);
              }
            }

            if (cfg.toolErrorGuard?.enabled) {
              if (cfg.toolErrorGuard.inboundImageFormatGuard !== false && ws) {
                const imgHint = buildInboundImageFormatHint(ws, latestUserMessageTextOf(agent, claimedInputs.get(agent)));
                if (imgHint) {
                  lines.push(imgHint);
                }
              }
              if (cfg.toolErrorGuard.readBeforeEditHint !== false) {
                lines.push(
                  '文件编辑防错提示：修改或追加工作区已有文件前，请务必先用 read 确认目标位置原文再调用 edit（切勿凭记忆盲填 old_string），以免触发工具报错。',
                );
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
