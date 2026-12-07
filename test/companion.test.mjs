import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyFileGuard,
  createCompanionPlugin,
  createProactiveStateTracker,
  detectBubbleCountMonotony,
  detectMultiBubbleDrift,
  installPreReplyPauseMiddleware,
  installSessionEventObserver,
  resolveDeliveryRoute,
  saveLiveConfig,
  scanStickers,
} from '../index.mjs';
import {
  beijingDateParts,
  computeNextProactiveTimestamp,
  computePreReplyPauseMs,
  computeTailPauseMs,
  computeTypingDelayMs,
  isInQuietHours,
  normalizeConfig,
} from '../config.mjs';
import { draftTargetFromConversation } from '../route.mjs';
import { buildKeepAwakeCommand, buildSleepDisplayCommand, createKeepAwakeManager } from '../keep-awake.mjs';
import { parseImportantDatesMarkdown, resolveNextLunarOccurrence, scanImportantDates } from '../lunar.mjs';
import { buildQqFaceHint, extractQqFaceNames } from '../qq-face.mjs';

function makeMockCtx({ described = null } = {}) {
  const tools = new Map();
  const prompts = [];
  const sent = [];

  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    dshIm: {
      async describeConversation(sessionId) {
        return sessionId === 'sess-1' ? described : null;
      },
      describeConversationSync(sessionId) {
        return sessionId === 'sess-1' ? described : null;
      },
      async send(botId, target, text, options) {
        sent.push({ botId, target, text, options });
        return { sent: true };
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
      },
    },
    systemPrompt: {
      context(entry) {
        prompts.push(entry);
      },
    },
  };

  return { ctx, tools, prompts, sent };
}

test('draftTargetFromConversation maps QQ c2c and group keys', () => {
  assert.deepEqual(
    draftTargetFromConversation({ channel: 'qq', conversationKey: 'c2c:OPENID_123' }),
    { kind: 'user', route: { userOpenId: 'OPENID_123' } },
  );
  assert.deepEqual(
    draftTargetFromConversation({ channel: 'qq', conversationKey: 'group:GRP_456' }),
    { kind: 'group', route: { groupOpenId: 'GRP_456' } },
  );
});

test('computeTypingDelayMs respects switch and bounds', () => {
  const cfg = normalizeConfig({
    typingDelay: { enabled: true, baseDelayMs: 400, msPerChar: 50, minDelayMs: 500, maxDelayMs: 1500, jitterRatio: 0 },
  });
  assert.equal(computeTypingDelayMs('你好', cfg.typingDelay, () => 0.5), 500);
  assert.equal(computeTypingDelayMs('一二三四五六七八九十', cfg.typingDelay, () => 0.5), 900);

  const offCfg = normalizeConfig({ typingDelay: { enabled: false, rateLimitFloorMs: 200 } });
  assert.equal(computeTypingDelayMs('一二三四五六七八九十', offCfg.typingDelay), 200);
});

test('im_send_bubbles sends leading bubbles, deduplicates repeats, and respects per-turn cap', async () => {
  const sleeps = [];
  const plugin = createCompanionPlugin({
    sleepFn: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
  });
  const { ctx, tools, sent, prompts } = makeMockCtx({
    described: { channel: 'qq', botId: 'bot_qq_1', conversationKey: 'c2c:U001' },
  });

  plugin.apply(ctx, {
    enabled: true,
    configFile: false,
    fileGuard: { enabled: false, workspaceDirs: [] },
    multiBubble: { enabled: true, maxBubblesPerTurn: 2, channels: ['qq'] },
    typingDelay: { enabled: true, baseDelayMs: 400, msPerChar: 50, minDelayMs: 500, maxDelayMs: 1500, jitterRatio: 0 },
  });

  const bubbleTool = tools.get('im_send_bubbles');
  const res = await bubbleTool.execute(
    { messages: ['第一句', '第一句', '第二句', '第三句会被截断'] },
    { agent: { session: { id: 'sess-1', events: [{ type: 'turn/start', data: { turn: 1 } }] } } },
  );

  assert.equal(res.skipped, false);
  assert.equal(res.sentCount, 2);
  assert.deepEqual(res.sentMessages, ['第一句', '第二句']);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, '第一句');
  assert.equal(sent[1].text, '第二句');
  // Full delay for bubble #1 (no 0.5x cut) + full delay for bubble #2 + tail pause before final reply
  assert.deepEqual(sleeps, [550, 550, 500]);

  // Calling again in same turn hits cap
  const res2 = await bubbleTool.execute(
    { messages: ['超额'] },
    { agent: { session: { id: 'sess-1', events: [{ type: 'turn/start', data: { turn: 1 } }] } } },
  );
  assert.equal(res2.skipped, true);

  // Guidance prompt is injected for IM session
  const guidance = prompts[0].text({ agent: { session: { id: 'sess-1' } } });
  assert.match(guidance, /im_send_bubbles/);
});

test('feature switches disable multiBubble and hot-reload configFile works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-comp-'));
  try {
    const cfgPath = join(dir, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ multiBubble: { enabled: false }, fileGuard: { enabled: false, workspaceDirs: [] } }), 'utf8');

    const plugin = createCompanionPlugin({ sleepFn: async () => {} });
    const { ctx, tools, prompts } = makeMockCtx({
      described: { channel: 'qq', botId: 'bot_qq_1', conversationKey: 'c2c:U001' },
    });
    plugin.apply(ctx, { enabled: true, configFile: cfgPath, fileGuard: { enabled: false, workspaceDirs: [] } });

    const bubbleTool = tools.get('im_send_bubbles');
    const res = await bubbleTool.execute(
      { messages: ['不会发'] },
      { agent: { session: { id: 'sess-1' } } },
    );
    assert.equal(res.skipped, true);
    assert.doesNotMatch(prompts[0].text({ agent: { session: { id: 'sess-1' } } }), /im_send_bubbles/);

    // Hot-toggle back on without restarting plugin
    writeFileSync(cfgPath, JSON.stringify({ multiBubble: { enabled: true }, fileGuard: { enabled: false, workspaceDirs: [] } }), 'utf8');
    const resOn = await bubbleTool.execute(
      { messages: ['热开启成功'] },
      { agent: { session: { id: 'sess-1' } } },
    );
    assert.equal(resOn.skipped, false);
    assert.equal(resOn.sentCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanStickers ignores underscore files and non-images', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-stk-'));
  try {
    mkdirSync(join(dir, '表情'));
    writeFileSync(join(dir, '表情', '_说明.txt'), 'note');
    writeFileSync(join(dir, '表情', '气鼓鼓.png'), 'fake');
    writeFileSync(join(dir, '表情', '比心.gif'), 'fake');
    writeFileSync(join(dir, '表情', 'readme.md'), 'md');

    const items = scanStickers(dir, '表情');
    assert.equal(items.length, 2);
    assert.deepEqual(items.map((x) => x.name), ['比心', '气鼓鼓']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveLiveConfig toggles individual switches independently and persists to disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-save-'));
  try {
    const cfgPath = join(dir, 'companion-settings.json');
    const base = normalizeConfig({ configFile: cfgPath, fileGuard: { enabled: false, workspaceDirs: [] } });

    const after1 = saveLiveConfig(base, { typingDelay: { enabled: false } });
    assert.equal(after1.multiBubble.enabled, true);
    assert.equal(after1.typingDelay.enabled, false);
    assert.equal(after1.sticker.enabled, true);

    const after2 = saveLiveConfig(base, { multiBubble: { enabled: false } });
    assert.equal(after2.multiBubble.enabled, false);
    assert.equal(after2.typingDelay.enabled, false);
    assert.equal(after2.sticker.enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proactiveGuard enforces 3h cooldown, max 3 unreplied limit, and resets on user reply', () => {
  // Choose a daytime Beijing timestamp: 2026-11-22 13:00:00+08:00 (05:00 UTC)
  let now = Date.parse('2026-11-22T05:00:00Z');
  const tracker = createProactiveStateTracker({ nowFn: () => now });
  const guard = {
    enabled: true,
    maxUnreplied: 3,
    cooldownMinutes: 180,
    quietHoursEnabled: true,
    quietStart: '02:30',
    quietEnd: '11:30',
  };

  // 1st proactive outreach at 13:00 allowed
  const r1 = tracker.checkOrCommitProactive('turn-1', guard, { commit: true });
  assert.equal(r1.allowed, true);
  assert.equal(tracker.getState().unrepliedCount, 1);

  // 30 minutes later: blocked by 3h cooldown
  now += 30 * 60_000;
  const rEarly = tracker.checkOrCommitProactive('turn-2', guard, { commit: true });
  assert.equal(rEarly.allowed, false);
  assert.match(rEarly.reason, /cooldown active/);

  // 16:01 (3h later): 2nd proactive outreach allowed
  now += 151 * 60_000;
  const r2 = tracker.checkOrCommitProactive('turn-2', guard, { commit: true });
  assert.equal(r2.allowed, true);
  assert.equal(tracker.getState().unrepliedCount, 2);

  // 19:02 (3h later): 3rd proactive outreach allowed
  now += 181 * 60_000;
  const r3 = tracker.checkOrCommitProactive('turn-3', guard, { commit: true });
  assert.equal(r3.allowed, true);
  assert.equal(tracker.getState().unrepliedCount, 3);

  // 22:03 (3h later): 4th blocked because unrepliedCount === 3
  now += 181 * 60_000;
  const r4 = tracker.checkOrCommitProactive('turn-4', guard, { commit: true });
  assert.equal(r4.allowed, false);
  assert.match(r4.reason, /unreplied limit reached/);

  // User replies -> unrepliedCount resets to 0
  tracker.onUserTurn();
  assert.equal(tracker.getState().unrepliedCount, 0);
  const rAfterReply = tracker.checkOrCommitProactive('turn-5', guard, { commit: true });
  assert.equal(rAfterReply.allowed, true);
  assert.equal(tracker.getState().unrepliedCount, 1);
});

test('quietHours blocks sleeping hours and postpones +3h suggestion past 11:30', () => {
  const guard = {
    enabled: true,
    maxUnreplied: 3,
    cooldownMinutes: 180,
    jitterMinutes: 0,
    quietHoursEnabled: true,
    quietStart: '02:30',
    quietEnd: '11:30',
  };

  // 2026-11-22 04:00+08:00 is inside quiet hours (02:30~11:30)
  const sleepTs = Date.parse('2026-11-21T20:00:00Z');
  assert.equal(isInQuietHours(sleepTs, guard), true);

  const tracker = createProactiveStateTracker({ nowFn: () => sleepTs });
  const blocked = tracker.checkOrCommitProactive('sleep-turn', guard, { commit: true });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /quiet hours active/);

  // Chatting at 01:00+08:00: +3h would be 04:00 (inside quiet hours), so it must postpone past 11:30!
  const lateChatTs = Date.parse('2026-11-21T17:00:00Z'); // 01:00 Beijing
  const nextTs = computeNextProactiveTimestamp(lateChatTs, guard, () => 0);
  const parts = beijingDateParts(nextTs);
  assert.equal(isInQuietHours(nextTs, guard), false);
  assert.ok(parts.minuteOfDay >= 11 * 60 + 30, `Expected >= 11:30, got ${parts.formatted}`);
});

test('installSessionEventObserver counts single-bubble proactive turns and resets on user reply', () => {
  const now = Date.parse('2026-11-22T06:00:00Z'); // 14:00 Beijing
  const tracker = createProactiveStateTracker({ nowFn: () => now });
  let handler = null;
  const eventCtx = {
    on(eventName, fn) {
      if (eventName === 'session/event') handler = fn;
    },
  };
  const cfg = normalizeConfig({ proactiveGuard: { enabled: true, maxUnreplied: 3, cooldownMinutes: 180 } });
  installSessionEventObserver(eventCtx, tracker, () => cfg);

  const session = { id: 'sess-99' };
  // Proactive turn starts and ends without calling im_send_bubbles
  handler(session, { type: 'turn/start', data: { turn: 7 } });
  handler(session, { type: 'user/message', data: { source: { kind: 'schedule' } } });
  handler(session, { type: 'turn/end', data: { turn: 7 } });
  assert.equal(tracker.getState().unrepliedCount, 1);

  // User replies in next turn -> count resets to 0
  handler(session, { type: 'turn/start', data: { turn: 8 } });
  handler(session, { type: 'user/message', data: { source: { kind: 'user' } } });
  assert.equal(tracker.getState().unrepliedCount, 0);
});

test('applyFileGuard toggles read-only mode on protected files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-fg-'));
  try {
    const f1 = join(dir, 'AGENTS.md');
    writeFileSync(f1, '# agents', 'utf8');

    const locked = applyFileGuard({ enabled: true, workspaceDirs: [dir], protectedFiles: ['AGENTS.md'] });
    assert.ok(locked.lockedCount >= 1);

    // Unlock before cleanup
    const unlocked = applyFileGuard({ enabled: false, workspaceDirs: [dir], protectedFiles: ['AGENTS.md'] });
    assert.ok(unlocked.unlockedCount >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDeliveryRoute falls back to saved QQ target when session is unbound', async () => {
  const mockDshIm = {
    async describeConversation() { return null; },
    async listBots() {
      return {
        bots: [
          { botId: 'bot_feishu_1', channel: 'feishu' },
          { botId: 'bot_qq_99', channel: 'qq' },
        ],
      };
    },
    async listTargets(botId) {
      if (botId === 'bot_qq_99') return [{ targetId: 'daily-qq' }];
      return [{ targetId: 'other' }];
    },
  };
  const cfg = normalizeConfig({ fallbackTarget: { enabled: true, preferredChannel: 'qq' } });
  const route = await resolveDeliveryRoute(mockDshIm, 'cold-session', cfg);
  assert.deepEqual(route, {
    botId: 'bot_qq_99',
    channel: 'qq',
    targetOrDraft: 'daily-qq',
    usedFallback: true,
  });
});

test('buildKeepAwakeCommand generates native macOS and Windows commands', () => {
  const mac = buildKeepAwakeCommand({ platform: 'darwin', pid: 4321, preventDisplaySleep: false });
  assert.equal(mac.command, '/usr/bin/caffeinate');
  assert.deepEqual(mac.args, ['-i', '-s', '-w', '4321']);

  const macDisplay = buildKeepAwakeCommand({ platform: 'darwin', pid: 4321, preventDisplaySleep: true });
  assert.deepEqual(macDisplay.args, ['-i', '-s', '-d', '-w', '4321']);

  const win = buildKeepAwakeCommand({ platform: 'win32', pid: 100, preventDisplaySleep: false });
  assert.equal(win.command, 'powershell.exe');
  assert.ok(win.args.some((a) => a.includes('SetThreadExecutionState')));
});

test('createKeepAwakeManager starts, is idempotent, restarts on mode change, and stops cleanly', () => {
  const spawned = [];
  let nextPid = 5000;
  const fakeSpawn = (cmd, args) => {
    const proc = {
      pid: nextPid++,
      cmd,
      args,
      killed: false,
      unrefCalled: false,
      on() {},
      unref() { this.unrefCalled = true; },
      kill() { this.killed = true; },
    };
    spawned.push(proc);
    return proc;
  };

  const mgr = createKeepAwakeManager({ platform: 'darwin', pid: 999, spawnFn: fakeSpawn });
  assert.equal(mgr.getStatus().active, false);

  // Enable system keep-awake
  const s1 = mgr.apply({ enabled: true, preventDisplaySleep: false });
  assert.equal(s1.active, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].unrefCalled, true);

  // Applying identical config does not spawn duplicate process
  mgr.apply({ enabled: true, preventDisplaySleep: false });
  assert.equal(spawned.length, 1);

  // Toggling preventDisplaySleep kills old process and spawns new one with -d
  mgr.apply({ enabled: true, preventDisplaySleep: true });
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].killed, true);
  assert.ok(spawned[1].args.includes('-d'));

  // Disabling stops process cleanly
  const sOff = mgr.apply({ enabled: false });
  assert.equal(sOff.active, false);
  assert.equal(spawned[1].killed, true);
});

test('importantDates accurately resolves lunar dates, 腊月小建 fallback, tool output, and prompt injection', async () => {
  // 2025 lunar year 腊月 has 29 days -> 2026-02-16
  const eve2025 = resolveNextLunarOccurrence({ month: 12, day: 30, isLeap: false }, '2026-02-10');
  assert.equal(eve2025.dateIso, '2026-02-16');
  assert.match(eve2025.note, /小建/);

  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-dates-'));
  try {
    writeFileSync(
      join(dir, '重要日子.md'),
      [
        '| 名称 | 历法 | 日期 | 提前提醒（天） | 备注 |',
        '| --- | --- | --- | --- | --- |',
        '| （示例）妈妈生日 | 农历 | 五月初八 | 7,3,1,0 | 示例行 |',
        '| 姐姐生日 | 农历 | 十月十八 | 7,3,1,0 | 记得买礼物 |',
        '| 主人的生日 | 公历 | 10-02 | 7,3,1,0 | 来自档案 |',
      ].join('\n'),
      'utf8',
    );

    const parsed = parseImportantDatesMarkdown(readFileSync(join(dir, '重要日子.md'), 'utf8'));
    assert.equal(parsed.length, 2);

    // 2026-11-23 is 农历十月十五 -> 十月十八 is 2026-11-26 (3 days later)
    const nowTs = Date.parse('2026-11-23T15:00:00+08:00');
    const scanned = scanImportantDates(dir, { fileName: '重要日子.md', windowDays: 30 }, nowTs);
    assert.equal(scanned.fileFound, true);
    assert.equal(scanned.todayIso, '2026-11-23');
    assert.equal(scanned.todayLunarLabel, '十月十五');
    assert.equal(scanned.upcoming.length, 1);
    assert.equal(scanned.upcoming[0].name, '姐姐生日');
    assert.equal(scanned.upcoming[0].nextDateIso, '2026-11-26');
    assert.equal(scanned.alertItems.length, 1);

    // Verify plugin tool + systemPrompt.context integration
    const toolsMap = new Map();
    const prompts = [];
    const plugin = createCompanionPlugin({ nowFn: () => nowTs });
    plugin.apply(
      {
        dshIm: {
          describeConversationSync: () => ({ botId: 'bot1', channel: 'qq', conversationKey: 'c2c:123' }),
        },
        tools: { register: (t) => toolsMap.set(t.name, t) },
        systemPrompt: { context: (c) => prompts.push(c) },
      },
      { configFile: false, keepAwake: { enabled: false }, importantDates: { enabled: true } },
    );

    const tool = toolsMap.get('im_list_important_dates');
    assert.ok(tool);
    const out = await tool.execute({}, { agent: { workspace: dir } });
    assert.equal(out.enabled, true);
    assert.equal(out.upcoming.length, 1);
    assert.equal(out.upcoming[0].nextDateIso, '2026-11-26');

    const guidance = prompts[0].text({ agent: { workspace: dir, session: { id: 's1', events: [] } } });
    assert.match(guidance, /重要日子提醒/);
    assert.match(guidance, /姐姐生日/);
    assert.match(guidance, /2026-11-26/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tailPause and preReplyPause switches work and pre-step middleware only delays IM user turns', async () => {
  const cfg = normalizeConfig({
    typingDelay: {
      enabled: true,
      baseDelayMs: 900,
      minDelayMs: 1200,
      maxDelayMs: 5500,
      jitterRatio: 0,
      tailPauseEnabled: true,
      preReplyPauseEnabled: true,
      preReplyMinMs: 1200,
      preReplyMaxMs: 2400,
    },
  });
  assert.equal(computeTailPauseMs(cfg.typingDelay, () => 0.5), 1200);
  assert.equal(computePreReplyPauseMs(cfg.typingDelay, () => 0.5), 1800);
  assert.equal(computeTailPauseMs({ ...cfg.typingDelay, tailPauseEnabled: false }), 0);
  assert.equal(computePreReplyPauseMs({ ...cfg.typingDelay, preReplyPauseEnabled: false }), 0);

  let registeredHandler = null;
  const eventCtx = {
    on(eventName, fn) {
      if (eventName === 'agent/pre-step') registeredHandler = fn;
      return () => { registeredHandler = null; };
    },
  };
  const dshIm = {
    describeConversationSync(sid) {
      return sid === 'im-sess' ? { botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' } : null;
    },
  };

  let liveCfg = cfg;
  const sleeps = [];
  installPreReplyPauseMiddleware(eventCtx, dshIm, () => liveCfg, {
    sleepFn: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
  });
  assert.ok(registeredHandler);

  // 1. Desktop (non-IM) session: skipped (0 sleep)
  await registeredHandler(
    { agent: { session: { id: 'desktop-sess' } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm1', source: { kind: 'user' } }] }),
  );
  assert.equal(sleeps.length, 0);

  // 2. Scheduled proactive turn on IM session: skipped
  await registeredHandler(
    { agent: { session: { id: 'im-sess' } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm2', source: { kind: 'schedule' } }] }),
  );
  assert.equal(sleeps.length, 0);

  // 3. Real user message on IM session: pauses once
  await registeredHandler(
    { agent: { session: { id: 'im-sess' } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm3', source: { kind: 'user' } }] }),
  );
  assert.deepEqual(sleeps, [1800]);

  // 4. Duplicate pre-step for same message batch: deduplicated (no double sleep)
  await registeredHandler(
    { agent: { session: { id: 'im-sess' } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm3', source: { kind: 'user' } }] }),
  );
  assert.deepEqual(sleeps, [1800]);

  // 5. Disabling preReplyPauseEnabled switch stops pausing immediately
  liveCfg = normalizeConfig({ typingDelay: { preReplyPauseEnabled: false } });
  await registeredHandler(
    { agent: { session: { id: 'im-sess' } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm4', source: { kind: 'user' } }] }),
  );
  assert.deepEqual(sleeps, [1800]);
});

test('sessionSwitchGuard blocks superseded session fallback, instructs schedule cleanup, and hands off pending tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-ssg-'));
  try {
    const schedPath = join(dir, 'schedule.json');
    writeFileSync(
      schedPath,
      JSON.stringify({
        tables: {
          tasks: {
            t1: {
              status: 'active',
              target: { kind: 'session', sessionId: 'old-sess' },
              record: { id: 't1', title: '提醒做终末地日常', scheduledAt: '2026-11-24T07:30:00.000Z' },
            },
            t2: {
              status: 'ended',
              target: { kind: 'session', sessionId: 'old-sess' },
              record: { id: 't2', title: '已结束任务', scheduledAt: '2026-11-23T07:30:00.000Z' },
            },
          },
        },
      }),
      'utf8',
    );

    const listeners = new Map();
    const tools = new Map();
    const prompts = [];
    const sent = [];
    let activeSessionId = 'old-sess';

    const ctx = {
      on(eventName, fn) {
        if (!listeners.has(eventName)) listeners.set(eventName, []);
        listeners.get(eventName).push(fn);
        return () => {};
      },
      dshIm: {
        async describeConversation(sid) {
          return sid === activeSessionId
            ? { channel: 'qq', botId: 'bot1', conversationKey: 'c2c:U1' }
            : null;
        },
        describeConversationSync(sid) {
          return sid === activeSessionId
            ? { channel: 'qq', botId: 'bot1', conversationKey: 'c2c:U1' }
            : null;
        },
        async listBots() {
          return [{ botId: 'bot1', channel: 'qq' }];
        },
        async listTargets() {
          return [{ targetId: 'target_1' }];
        },
        async send(botId, target, text) {
          sent.push({ botId, target, text });
          return { sent: true };
        },
      },
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: { context: (c) => prompts.push(c) },
    };

    const plugin = createCompanionPlugin({
      sleepFn: async () => {},
      scheduleFilePath: schedPath,
    });
    plugin.apply(ctx, {
      configFile: false,
      keepAwake: { enabled: false },
      fallbackTarget: { enabled: true },
      sessionSwitchGuard: { enabled: true, blockFallbackDelivery: true, handoffPendingNotice: true },
    });

    // Simulate /new switching chat from old-sess to new-sess
    activeSessionId = 'new-sess';
    for (const fn of listeners.get('dsh-im/session-unbind') || []) {
      fn({ channel: 'qq', botId: 'bot1', conversationKey: 'c2c:U1', sessionId: 'old-sess' });
    }
    for (const fn of listeners.get('dsh-im/session-pre-bind') || []) {
      fn({ channel: 'qq', botId: 'bot1', conversationKey: 'c2c:U1', sessionId: 'new-sess' });
    }

    // 1. Old session trying to send bubbles is blocked (no fallback leak!)
    const bubbleTool = tools.get('im_send_bubbles');
    const oldRes = await bubbleTool.execute(
      { messages: ['分身消息'] },
      { agent: { session: { id: 'old-sess', events: [] } } },
    );
    assert.equal(oldRes.skipped, true);
    assert.match(oldRes.reason, /superseded/);
    assert.equal(sent.length, 0);

    // 2. Old session receives explicit stop-and-cancel-schedules directive
    const oldPrompt = prompts[0].text({ agent: { session: { id: 'old-sess', events: [] } } });
    assert.match(oldPrompt, /旧会话已淘汰防分身/);
    assert.match(oldPrompt, /取消本会话名下所有剩余待触发的定时任务/);

    // 3. New session receives one-time handoff notice for active task t1 (not ended t2)
    const newPrompt1 = prompts[0].text({ agent: { session: { id: 'new-sess', events: [] } } });
    assert.match(newPrompt1, /新会话提醒交接/);
    assert.match(newPrompt1, /提醒做终末地日常/);
    assert.doesNotMatch(newPrompt1, /已结束任务/);

    // 4. Subsequent turn on new session does not repeat the handoff notice
    const newPrompt2 = prompts[0].text({ agent: { session: { id: 'new-sess', events: [] } } });
    assert.doesNotMatch(newPrompt2, /新会话提醒交接/);

    // 5. Switching back to old-sess clears superseded mark
    activeSessionId = 'old-sess';
    for (const fn of listeners.get('dsh-im/session-pre-bind') || []) {
      fn({ channel: 'qq', botId: 'bot1', conversationKey: 'c2c:U1', sessionId: 'old-sess' });
    }
    const backPrompt = prompts[0].text({ agent: { session: { id: 'old-sess', events: [] } } });
    assert.doesNotMatch(backPrompt, /旧会话已淘汰防分身/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detectMultiBubbleDrift detects casual blank-line packing and ignores code/lists', () => {
  // Casual 2-paragraph single bubble -> drift detected!
  const casualDrift = detectMultiBubbleDrift({
    session: {
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '今天天气不错呀\n\n待会一起去吃饭吧' }] } },
        },
      ],
    },
  });
  assert.equal(casualDrift, true);

  // Single short sentence -> no drift
  const singleLine = detectMultiBubbleDrift({
    session: {
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '好呀，那你先忙嘛' }] } },
        },
      ],
    },
  });
  assert.equal(singleLine, false);

  // Structured markdown list or code block -> ignored (not casual drift)
  const codeReply = detectMultiBubbleDrift({
    session: {
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '改这里：\n\n```js\nconsole.log(1)\n```' }] } },
        },
      ],
    },
  });
  assert.equal(codeReply, false);

  const listReply = detectMultiBubbleDrift({
    session: {
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '有两件事：\n\n- 写作业\n- 拿快递' }] } },
        },
      ],
    },
  });
  assert.equal(listReply, false);
});

test('buildSleepDisplayCommand and sleepDisplayNow trigger display sleep without interrupting keep-awake', async () => {
  const mac = buildSleepDisplayCommand({ platform: 'darwin' });
  assert.equal(mac.command, '/usr/bin/pmset');
  assert.deepEqual(mac.args, ['displaysleepnow']);

  const win = buildSleepDisplayCommand({ platform: 'win32' });
  assert.equal(win.command, 'powershell.exe');
  assert.ok(win.args.some((a) => a.includes('SendMessage')));

  const linux = buildSleepDisplayCommand({ platform: 'linux' });
  assert.equal(linux.command, 'xset');
  assert.deepEqual(linux.args, ['dpms', 'force', 'off']);

  assert.equal(buildSleepDisplayCommand({ platform: 'freebsd' }), null);

  const spawned = [];
  const fakeSpawn = (cmd, args) => {
    const proc = { cmd, args, pid: 7000 + spawned.length, killed: false, on() {}, unref() {}, kill() { this.killed = true; } };
    spawned.push(proc);
    return proc;
  };

  let scheduledCb = null;
  let clearedCount = 0;
  const mgr = createKeepAwakeManager({
    platform: 'darwin',
    pid: 1234,
    spawnFn: fakeSpawn,
    setTimeoutFn: (fn, ms) => {
      scheduledCb = { fn, ms };
      return { id: 42, unref() {} };
    },
    clearTimeoutFn: () => {
      clearedCount += 1;
      scheduledCb = null;
    },
  });

  // Start keep-awake first
  mgr.apply({ enabled: true, preventDisplaySleep: false });
  assert.equal(mgr.getStatus().active, true);
  assert.equal(mgr.getStatus().sleepDisplaySupported, true);
  assert.equal(spawned.length, 1);

  // Trigger immediate display sleep: keep-awake stays alive, pmset runs once
  const r1 = mgr.sleepDisplayNow({ delayMs: 0 });
  assert.equal(r1.ok, true);
  assert.equal(r1.scheduled, false);
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].cmd, '/usr/bin/pmset');
  assert.deepEqual(spawned[1].args, ['displaysleepnow']);
  assert.equal(spawned[0].killed, false);

  // Trigger delayed display sleep & verify stop() cancels pending timer
  const r2 = mgr.sleepDisplayNow({ delayMs: 1500 });
  assert.equal(r2.ok, true);
  assert.equal(r2.scheduled, true);
  assert.equal(r2.delayMs, 1500);
  assert.equal(scheduledCb?.ms, 1500);
  mgr.stop();
  assert.equal(clearedCount, 1);
  assert.equal(scheduledCb, null);

  // Verify config default + HTTP route action
  const cfgDefault = normalizeConfig({});
  assert.equal(cfgDefault.keepAwake.sidebarSleepDisplayButton, true);
  const cfgHidden = normalizeConfig({ keepAwake: { sidebarSleepDisplayButton: false } });
  assert.equal(cfgHidden.keepAwake.sidebarSleepDisplayButton, false);

  let registeredHandler = null;
  let sleepCalledWith = null;
  const mockCtx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    webServer: {
      register(entry) {
        registeredHandler = entry.handler;
        return () => {};
      },
    },
  };
  const plugin = createCompanionPlugin({
    keepAwakeFactory: () => ({
      apply: () => ({ supported: true, sleepDisplaySupported: true, active: true, platform: 'darwin' }),
      stop: () => {},
      getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: true, platform: 'darwin' }),
      sleepDisplayNow: (opts) => {
        sleepCalledWith = opts;
        return { ok: true, scheduled: false, delayMs: opts.delayMs, method: 'macOS pmset displaysleepnow', error: null };
      },
    }),
  });
  plugin.apply(mockCtx, { configFile: false });
  assert.ok(registeredHandler);

  const req = {
    method: 'POST',
    on(event, cb) {
      if (event === 'data') cb(Buffer.from(JSON.stringify({ action: 'sleepDisplayNow', delayMs: 0 })));
      if (event === 'end') cb();
    },
  };
  let statusCode = 0;
  let bodyText = '';
  const res = {
    set statusCode(v) { statusCode = v; },
    get statusCode() { return statusCode; },
    setHeader() {},
    end(txt) { bodyText = txt; },
  };
  await registeredHandler(req, res);
  assert.equal(statusCode, 200);
  assert.deepEqual(sleepCalledWith, { delayMs: 0 });
  const parsed = JSON.parse(bodyText);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.method, 'macOS pmset displaysleepnow');
});

test('QQ async describeConversation fallback enables preReplyPause, handoff notice, and records lastBubbleTrace', async () => {
  // 1. Pre-reply pause works when describeConversationSync returns null (QQ adapter behavior)
  let preStepHandler = null;
  const slept = [];
  const bindingCache = new Map();
  const mockEventCtx = {
    on(eventName, fn) {
      if (eventName === 'agent/pre-step') preStepHandler = fn;
      return () => {};
    },
  };
  let asyncDescribeCalls = 0;
  const mockQqDshIm = {
    describeConversationSync() { return null; }, // QQ adapter leaves stateForSync = null!
    async describeConversation(sessionId) {
      asyncDescribeCalls += 1;
      if (sessionId === 'qq-sess-1') {
        return { channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:U1', targetType: 'c2c', targetId: 'U1' };
      }
      return null;
    },
  };
  const cfg = normalizeConfig({
    typingDelay: { enabled: true, preReplyPauseEnabled: true, preReplyMinMs: 1400, preReplyMaxMs: 2200 },
  });
  installPreReplyPauseMiddleware(mockEventCtx, mockQqDshIm, () => cfg, {
    sleepFn: async (ms) => { slept.push(ms); },
    random: () => 0.5,
    bindingCache,
  });

  // QQ user turn -> pauses 1800ms and caches binding
  await preStepHandler(
    { agent: { session: { id: 'qq-sess-1', events: [] } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm1', source: { kind: 'user' } }] }),
  );
  assert.deepEqual(slept, [1800]);
  assert.equal(asyncDescribeCalls, 1);
  assert.equal(bindingCache.get('qq-sess-1')?.botId, 'bot_qq');

  // Second QQ user turn uses cache without redundant async lookup
  await preStepHandler(
    { agent: { session: { id: 'qq-sess-1', events: [] } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm2', source: { kind: 'user' } }] }),
  );
  assert.deepEqual(slept, [1800, 1800]);
  assert.equal(asyncDescribeCalls, 1);

  // Desktop session (describeConversation returns null) -> skipped, 0 pause
  await preStepHandler(
    { agent: { session: { id: 'desktop-sess', events: [] } } },
    async () => ({ kind: 'enter', messages: [{ id: 'm3', source: { kind: 'user' } }] }),
  );
  assert.deepEqual(slept, [1800, 1800]);

  // 2. End-to-end plugin: handoff notice via pre-bind cache & lastBubbleTrace via HTTP GET
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-qq-trace-'));
  try {
    const schedFile = join(dir, 'schedule.json');
    writeFileSync(schedFile, JSON.stringify({
      tables: {
        tasks: {
          s1: {
            status: 'active',
            target: { kind: 'session', sessionId: 'old-qq' },
            record: { id: 's1', title: '起床闹钟', scheduledAt: '2026-11-25T00:00:00.000Z' },
          },
        },
      },
    }), 'utf8');

    const listeners = new Map();
    const tools = new Map();
    const prompts = [];
    let httpHandler = null;
    let clock = 1_795_510_000_000;

    const fullCtx = {
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
        return () => {};
      },
      webServer: {
        register(entry) { httpHandler = entry.handler; return () => {}; },
      },
      dshIm: {
        describeConversationSync() { return null; }, // Simulate QQ
        async describeConversation(sid) {
          if (sid === 'new-qq') {
            return { channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:U1', targetType: 'c2c', targetId: 'U1' };
          }
          return null;
        },
        async send() { clock += 120; return { sent: true }; },
      },
      tools: { register(t) { tools.set(t.name, t); } },
      systemPrompt: { context(p) { prompts.push(p); } },
    };

    const plugin = createCompanionPlugin({
      nowFn: () => clock,
      random: () => 0.5,
      sleepFn: async (ms) => { clock += ms; },
      scheduleFilePath: schedFile,
      keepAwakeFactory: () => ({
        apply: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
        stop: () => {},
        getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
      }),
    });
    plugin.apply(fullCtx, { configFile: join(dir, 'settings.json'), fileGuard: { enabled: false } });

    // Unbind old-qq and bind new-qq
    for (const fn of listeners.get('dsh-im/session-unbind') || []) {
      fn({ channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:U1', sessionId: 'old-qq' });
    }
    for (const fn of listeners.get('dsh-im/session-pre-bind') || []) {
      fn({ channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:U1', sessionId: 'new-qq' });
    }

    // Even with describeConversationSync() === null, new-qq receives handoff notice!
    const newPrompt = prompts[0].text({ agent: { session: { id: 'new-qq', events: [] } } });
    assert.match(newPrompt, /起床闹钟/);

    // Send 2 bubbles and inspect GET /dsh-im-companion/settings lastBubbleTrace
    await tools.get('im_send_bubbles').execute(
      { messages: ['第一句测试', '第二句测试啦'] },
      { agent: { session: { id: 'new-qq', events: [] } } },
    );

    let body = '';
    await httpHandler(
      { method: 'GET' },
      { statusCode: 0, setHeader() {}, end(t) { body = t; } },
    );
    const data = JSON.parse(body);
    assert.equal(data.ok, true);
    assert.equal(data.lastBubbleTrace?.channel, 'qq');
    assert.equal(data.lastBubbleTrace?.bubbles?.length, 2);
    assert.equal(data.lastBubbleTrace.bubbles[0].sendMs, 120);
    assert.ok(data.lastBubbleTrace.bubbles[0].delayMs >= 1200);
    assert.ok(data.lastBubbleTrace.tailPauseMs >= 1200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-IM desktop sessions are completely isolated from fileGuard, prompt injection, tools, and proactive counter', async () => {
  const desktopDir = mkdtempSync(join(tmpdir(), 'dsh-im-desktop-proj-'));
  const botDir = mkdtempSync(join(tmpdir(), 'dsh-im-bot-ws-'));
  try {
    const desktopAgents = join(desktopDir, 'AGENTS.md');
    const botAgents = join(botDir, 'AGENTS.md');
    writeFileSync(desktopAgents, '# normal coding project', 'utf8');
    writeFileSync(botAgents, '# bot persona', 'utf8');
    chmodSync(desktopAgents, 0o644);
    chmodSync(botAgents, 0o644);

    const listeners = new Map();
    const prompts = [];
    const registeredTools = new Map();
    const sent = [];
    let httpHandler = null;
    const ctx = {
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
        return () => {};
      },
      webServer: {
        register(entry) { httpHandler = entry.handler; return () => {}; },
      },
      dshIm: {
        describeConversationSync: (sid) => (sid === 'im-sess' ? { botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' } : null),
        async describeConversation(sid) {
          return sid === 'im-sess' ? { botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' } : null;
        },
        async listBots() { return [{ botId: 'bot1', channel: 'qq' }]; },
        async listTargets() { return [{ targetId: 'daily-qq' }]; },
        async send(botId, target, text) { sent.push({ botId, target, text }); return { sent: true }; },
      },
      tools: { register(tool, opts) { registeredTools.set(tool.name, { tool, opts }); } },
      systemPrompt: { context(p) { prompts.push(p); } },
    };

    const plugin = createCompanionPlugin({
      nowFn: () => Date.parse('2026-11-24T06:00:00Z'), // 14:00 Beijing
      sleepFn: async () => {},
      keepAwakeFactory: () => ({
        apply: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
        stop: () => {},
        getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
      }),
    });
    plugin.apply(ctx, {
      configFile: false,
      fallbackTarget: { enabled: true },
      fileGuard: { enabled: true, workspaceDirs: [botDir], protectedFiles: ['AGENTS.md'] },
      proactiveGuard: { enabled: true, maxUnreplied: 3, cooldownMinutes: 180 },
      multiBubble: { enabled: true },
    });

    const desktopAgent = { workspace: desktopDir, session: { id: 'desktop-sess-1', events: [] } };
    const imAgent = { workspace: botDir, session: { id: 'im-sess', events: [] } };

    // 1. Desktop session in unrelated coding workspace -> ZERO prompt injection, AGENTS.md stays writable!
    const desktopPrompt = prompts[0].text({ agent: desktopAgent });
    assert.equal(desktopPrompt, '');
    assert.notEqual(statSync(desktopAgents).mode & 0o200, 0, 'Desktop AGENTS.md must remain writable');

    // All 3 IM tools are hidden from non-IM desktop sessions via `when()`
    assert.equal(await registeredTools.get('im_send_bubbles').opts.when({ agent: desktopAgent }), false);
    assert.equal(await registeredTools.get('im_list_stickers').opts.when({ agent: desktopAgent }), false);
    assert.equal(await registeredTools.get('im_list_important_dates').opts.when({ agent: desktopAgent }), false);

    // Defense-in-depth: direct invocation of im_send_bubbles from desktop session refuses fallback delivery
    const directRes = await registeredTools.get('im_send_bubbles').tool.execute(
      { messages: ['不应泄漏到QQ'] },
      { agent: desktopAgent },
    );
    assert.equal(directRes.skipped, true);
    assert.equal(sent.length, 0);

    // IM session still sees im_send_bubbles
    assert.equal(await registeredTools.get('im_send_bubbles').opts.when({ agent: imAgent }), true);

    // Bot workspace AGENTS.md is properly protected
    assert.equal(statSync(botAgents).mode & 0o200, 0, 'Configured bot AGENTS.md must be read-only');

    // 2. IM proactive turn increments counter; desktop user message must NOT reset it!
    const emitEvent = (session, event) => {
      for (const fn of listeners.get('session/event') || []) fn(session, event);
    };
    emitEvent({ id: 'im-sess', workspace: botDir }, { type: 'turn/start', data: { turn: 1 } });
    emitEvent({ id: 'im-sess', workspace: botDir }, { type: 'user/message', data: { source: { kind: 'schedule' } } });
    emitEvent({ id: 'im-sess', workspace: botDir }, { type: 'turn/end', data: { turn: 1 } });

    // Desktop user chats in unrelated project -> must NOT reset IM unrepliedCount
    emitEvent({ id: 'desktop-sess-1', workspace: desktopDir }, { type: 'turn/start', data: { turn: 1 } });
    emitEvent({ id: 'desktop-sess-1', workspace: desktopDir }, { type: 'user/message', data: { source: { kind: 'user' } } });
    emitEvent({ id: 'desktop-sess-1', workspace: desktopDir }, { type: 'turn/end', data: { turn: 1 } });

    // Verify IM session still sees 1/3 unreplied (via GET settings and proactive turn prompt)
    let stateBody = '';
    httpHandler(
      { method: 'GET' },
      { statusCode: 0, setHeader() {}, end(t) { stateBody = t; } },
    );
    assert.equal(JSON.parse(stateBody).proactiveState?.unrepliedCount, 1);

    const imPrompt = prompts[0].text({
      agent: {
        workspace: botDir,
        session: {
          id: 'im-sess',
          events: [{ type: 'user/message', data: { source: { kind: 'schedule' } } }],
        },
      },
    });
    assert.match(imPrompt, /核心文件只读锁已开启/);
    assert.match(imPrompt, /1\/3/);

    // 3. Cold QQ session (sync returns null, but event carries qq- rpcId) still gets IM guidance!
    const coldQqPrompt = prompts[0].text({
      agent: {
        workspace: botDir,
        session: {
          id: 'cold-qq-sess',
          events: [{ type: 'user/message', data: { source: { kind: 'user', rpcId: 'qq-12345' } } }],
        },
      },
    });
    assert.match(coldQqPrompt, /IM 分气泡发送已开启/);
  } finally {
    try { chmodSync(join(botDir, 'AGENTS.md'), 0o644); } catch {}
    rmSync(desktopDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  }
});

test('plugin apply() never reads uninjected Cordis properties on root ctx before ctx.inject', () => {
  const injectedCallbacks = [];
  const rawRoot = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    webServer: { register: () => () => {} },
    on: () => () => {},
    effect: () => () => {},
    inject(deps, cb) {
      injectedCallbacks.push({ deps, cb });
    },
  };
  const strictRootCtx = new Proxy(rawRoot, {
    get(target, prop) {
      if (['dshIm', 'tools', 'systemPrompt'].includes(String(prop))) {
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      }
      return target[prop];
    },
  });

  const plugin = createCompanionPlugin({
    keepAwakeFactory: () => ({
      apply: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
      stop: () => {},
      getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
    }),
  });

  assert.doesNotThrow(() => {
    plugin.apply(strictRootCtx, { configFile: false, fileGuard: { enabled: false } });
  });
  assert.equal(injectedCallbacks.length, 1);
  assert.deepEqual(injectedCallbacks[0].deps, ['dshIm', 'tools', 'systemPrompt']);
});

test('non-round proactive timestamps, zero-schedule chain guard, and bubble monotony detector work together', () => {
  // 1. computeNextProactiveTimestamp avoids multiples of 5 minutes (no :00/:15/:30/:45/:50)
  const guard = {
    enabled: true,
    cooldownMinutes: 90,
    jitterMinutes: 0,
    quietHoursEnabled: true,
    quietStart: '02:30',
    quietEnd: '11:30',
  };
  // 13:00 Beijing + 90min = 14:30 (round!) -> must be nudged off multiple of 5
  const baseTs = Date.parse('2026-12-02T05:00:00Z'); // 13:00 Beijing
  for (const r of [0, 0.25, 0.5, 0.75, 0.99]) {
    const nextTs = computeNextProactiveTimestamp(baseTs, guard, () => r);
    const { minutes } = beijingDateParts(nextTs);
    assert.notEqual(minutes % 5, 0, `Expected non-multiple-of-5 minute, got :${minutes}`);
  }

  // 2. detectBubbleCountMonotony triggers after 3 consecutive 3-bubble turns and clears when rhythm varies
  const makeTurnEvents = (turnNum, leadingCount) => [
    { type: 'turn/start', data: { turn: turnNum } },
    ...(leadingCount > 0
      ? [{
          type: 'tool/call',
          data: {
            name: 'im_send_bubbles',
            arguments: JSON.stringify({ messages: Array.from({ length: leadingCount }, (_, i) => `msg${i}`) }),
          },
        }]
      : []),
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final' }] } } },
    { type: 'turn/end', data: { turn: turnNum } },
  ];

  const monotonousAgent = {
    session: {
      events: [
        ...makeTurnEvents(1, 2), // 3 bubbles
        ...makeTurnEvents(2, 2), // 3 bubbles
        ...makeTurnEvents(3, 2), // 3 bubbles
      ],
    },
  };
  assert.deepEqual(detectBubbleCountMonotony(monotonousAgent), {
    monotonous: true,
    repeatedCount: 3,
    streak: 3,
  });

  const variedAgent = {
    session: {
      events: [
        ...makeTurnEvents(1, 2), // 3 bubbles
        ...makeTurnEvents(2, 0), // 1 bubble
        ...makeTurnEvents(3, 1), // 2 bubbles
      ],
    },
  };
  assert.equal(detectBubbleCountMonotony(variedAgent).monotonous, false);

  // 3. Zero active schedules injects chain-guard prompt; having an active schedule suppresses it
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-chain-'));
  try {
    const schedPath = join(dir, 'schedule.json');
    writeFileSync(schedPath, JSON.stringify({ tables: { tasks: {} } }), 'utf8');

    const prompts = [];
    const plugin = createCompanionPlugin({
      nowFn: () => baseTs,
      random: () => 0.5,
      scheduleFilePath: schedPath,
      keepAwakeFactory: () => ({
        apply: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
        stop: () => {},
        getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
      }),
    });
    plugin.apply(
      {
        dshIm: {
          describeConversationSync: () => ({ botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' }),
        },
        tools: { register() {} },
        systemPrompt: { context(p) { prompts.push(p); } },
      },
      { configFile: false, proactiveGuard: { enabled: true, cooldownMinutes: 90, jitterMinutes: 0 } },
    );

    const pZero = prompts[0].text({ agent: { session: { id: 'sess-chain', events: monotonousAgent.session.events } } });
    assert.match(pZero, /当前无待触发主动提醒/);
    assert.match(pZero, /节奏防固化提醒/);
    assert.match(pZero, /严禁自行四舍五入/);

    // Now add an active schedule for sess-chain -> chain-guard disappears
    writeFileSync(
      schedPath,
      JSON.stringify({
        tables: {
          tasks: {
            t1: { status: 'active', target: { sessionId: 'sess-chain' }, record: { id: 't1', title: '主动聊天' } },
          },
        },
      }),
      'utf8',
    );
    const pHas = prompts[0].text({ agent: { session: { id: 'sess-chain', events: variedAgent.session.events } } });
    assert.doesNotMatch(pHas, /当前无待触发主动提醒/);
    assert.match(pHas, /当前已有 1 个待触发定时提醒/);
    assert.doesNotMatch(pHas, /节奏防固化提醒/);

    // 4. Verify all 3 new switches can be independently disabled
    const noRoundTs = computeNextProactiveTimestamp(baseTs, { ...guard, avoidRoundMinutes: false }, () => 0.5);
    assert.equal(beijingDateParts(noRoundTs).formatted, '14:30');

    const promptsOff = [];
    const pluginOff = createCompanionPlugin({
      nowFn: () => baseTs,
      random: () => 0.5,
      scheduleFilePath: join(dir, 'empty-sched.json'),
      keepAwakeFactory: () => ({
        apply: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
        stop: () => {},
        getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
      }),
    });
    pluginOff.apply(
      {
        dshIm: {
          describeConversationSync: () => ({ botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' }),
        },
        tools: { register() {} },
        systemPrompt: { context(p) { promptsOff.push(p); } },
      },
      {
        configFile: false,
        multiBubble: { enabled: true, antiMonotonyEnabled: false },
        proactiveGuard: { enabled: true, cooldownMinutes: 120, jitterMinutes: 0, avoidRoundMinutes: false, autoRemindWhenEmpty: false },
      },
    );
    const pOff = promptsOff[0].text({ agent: { session: { id: 'sess-off', events: monotonousAgent.session.events } } });
    assert.doesNotMatch(pOff, /当前无待触发主动提醒/);
    assert.doesNotMatch(pOff, /节奏防固化提醒/);
    assert.doesNotMatch(pOff, /严禁自行四舍五入/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('qqFaceHint injects on-demand semantic context for QQ faces, respects switch, and stays silent on desktop', () => {
  // 1. Unit tests for extraction & glossary
  assert.deepEqual(extractQqFaceNames('哈哈【表情: 吃糖】【表情: 狗头】【表情: 吃糖】'), ['吃糖', '狗头']);
  assert.equal(buildQqFaceHint('今天天气真不错'), null);

  const hint = buildQqFaceHint('没事呀【表情: 吃糖】【表情: 未知冷门表情】');
  assert.match(hint, /QQ 表情语境提示/);
  assert.match(hint, /不是真的在吃糖/);
  assert.match(hint, /未知冷门表情/);

  // 2. End-to-end prompt injection (including Step-1 inbox spliced message before user/message is logged)
  const prompts = [];
  const plugin = createCompanionPlugin({
    keepAwakeFactory: () => ({
      apply: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
      stop: () => {},
      getStatus: () => ({ supported: true, sleepDisplaySupported: true, active: false }),
    }),
  });
  plugin.apply(
    {
      dshIm: {
        describeConversationSync: (sid) => (sid === 'qq-s1' ? { botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' } : null),
      },
      tools: { register() {} },
      systemPrompt: { context(p) { prompts.push(p); } },
    },
    { configFile: false, qqFaceHint: { enabled: true } },
  );

  // Step 1 in DSH: previous turn ended, new user message with face is in agent/inbox/spliced
  const step1Events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '【表情: 呲牙】' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1 } },
    {
      type: 'agent/inbox/spliced',
      data: {
        inserted: [{ content: [{ type: 'text', text: '好呀【表情: 吃糖】' }], source: { kind: 'user', rpcId: 'qq-99' } }],
      },
    },
    { type: 'turn/start', data: { turn: 2 } },
  ];
  const imWithFace = prompts[0].text({ agent: { session: { id: 'qq-s1', events: step1Events } } });
  assert.match(imWithFace, /QQ 表情语境提示/);
  assert.match(imWithFace, /吃糖/);
  assert.doesNotMatch(imWithFace, /呲牙/); // Previous turn's face must NOT leak!

  // Normal IM turn without any face tag -> 0 face hint lines
  const plainTurnEvents = [
    ...step1Events,
    { type: 'turn/end', data: { turn: 2 } },
    {
      type: 'agent/inbox/spliced',
      data: { inserted: [{ content: [{ type: 'text', text: '今晚吃什么' }], source: { kind: 'user', rpcId: 'qq-100' } }] },
    },
  ];
  const imPlain = prompts[0].text({ agent: { session: { id: 'qq-s1', events: plainTurnEvents } } });
  assert.doesNotMatch(imPlain, /QQ 表情语境提示/);

  // Non-IM desktop session even with face text -> strictly silent!
  const desktopOut = prompts[0].text({
    agent: {
      workspace: '/tmp/normal-coding-project',
      session: {
        id: 'desktop-1',
        events: [{ type: 'user/message', data: { content: [{ type: 'text', text: '测试【表情: 吃糖】' }], source: { kind: 'user' } } }],
      },
    },
  });
  assert.equal(desktopOut, '');

  // Disabled switch suppresses hint even on IM turn
  const promptsOff = [];
  plugin.apply(
    {
      dshIm: { describeConversationSync: () => ({ botId: 'bot1', channel: 'qq', conversationKey: 'c2c:U1' }) },
      tools: { register() {} },
      systemPrompt: { context(p) { promptsOff.push(p); } },
    },
    { configFile: false, qqFaceHint: { enabled: false } },
  );
  const imOff = promptsOff[0].text({ agent: { session: { id: 'qq-s1', events: step1Events } } });
  assert.doesNotMatch(imOff, /QQ 表情语境提示/);
});
