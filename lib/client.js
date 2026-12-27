/**
 * dsh-im-companion — Client (browser) UI panel with grouped independent switches.
 *
 * Mounts:
 * 1. `settings.section` (order: 22, right below "IM机器人"): "IM 增强开关"
 * 2. `sidebar.footer.action` (order: 30): "立即息屏"
 * 3. `main` panel + `plugins.detail.actions` button: "独立开关设置" in Plugins page
 */
window.__ModuleLoader__.load({
  id: 'dsh-im-companion',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;

    const React = require('react');
    const h = React.createElement;

    const SETTINGS_ROUTE = '/dsh-im-companion/settings';
    const PANEL_ID = 'dsh-im-companion-panel';
    const PACKAGE_NAME = 'dsh-im-companion';
    const SETTINGS_CHANGED_EVENT = 'dsh-im-companion:settings-changed';

    function notifySettingsChanged(detail) {
      try {
        window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail }));
      } catch {
        // ignore in non-browser environments
      }
    }

    const CSS = `
.dic-wrap{box-sizing:border-box;max-width:740px;padding:18px 22px 28px;color:var(--dsw-alias-label-primary,#0f1115);font-size:13px;line-height:1.45}
.dic-header{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
.dic-title{margin:0;font-size:17px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}
.dic-sub{margin:3px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dic-header-right{display:flex;align-items:center;gap:10px;flex:none}
.dic-badge{padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:500;background:rgba(16,185,129,.14);color:#10b981;white-space:nowrap}
.dic-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;flex-wrap:wrap}
.dic-tabs{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:9px;background:var(--dsw-alias-bg-layer-2,#f1f5f9);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.07))}
.dic-tab{height:26px;padding:0 11px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px;font-weight:500;cursor:pointer;transition:background .15s ease,color .15s ease;white-space:nowrap}
.dic-tab:hover{color:var(--dsw-alias-label-primary,#0f1115)}
.dic-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.dic-link-btn{padding:2px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px;cursor:pointer;white-space:nowrap}
.dic-link-btn:hover{color:var(--dsw-alias-label-primary,#0f1115);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.dic-group{margin-bottom:16px}
.dic-group-disabled{opacity:.52}
.dic-group-title{margin:0 0 6px 2px;font-size:11.5px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-secondary,#6b7280)}
.dic-card{box-sizing:border-box;padding:12px 15px;margin-bottom:8px;border-radius:11px;background:var(--dsw-alias-bg-layer-2,#f8fafc);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
.dic-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dic-card-main{flex:1;min-width:0}
.dic-card-main.dic-clickable{cursor:pointer}
.dic-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dic-card-title{margin:0;font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}
.dic-chip{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:500;background:rgba(59,130,246,.1);color:#3b82f6;white-space:nowrap}
.dic-card-desc{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dic-card-actions{display:flex;align-items:center;gap:8px;flex:none}
.dic-expand-btn{height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11.5px;cursor:pointer;white-space:nowrap}
.dic-expand-btn:hover{color:var(--dsw-alias-label-primary,#0f1115);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.dic-switch{position:relative;display:inline-flex;align-items:center;width:38px;height:21px;padding:2px;border-radius:999px;border:0;cursor:pointer;transition:background .18s ease;background:rgba(120,120,128,.32);flex:none}
.dic-switch[data-checked="true"]{background:#3b82f6}
.dic-switch:disabled{opacity:.5;cursor:default}
.dic-knob{width:17px;height:17px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .18s ease;transform:translateX(0)}
.dic-switch[data-checked="true"] .dic-knob{transform:translateX(17px)}
.dic-section{margin-top:10px;padding-top:10px;border-top:1px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.09));display:flex;flex-direction:column;gap:8px}
.dic-params{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px}
.dic-subrow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 11px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.07))}
.dic-subrow-title{font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-primary,#0f1115)}
.dic-subrow-desc{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b7280);margin-top:1px}
.dic-field{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dic-input{width:76px;height:26px;padding:0 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);font-size:12px;box-sizing:border-box}
.dic-input-text{width:140px}
.dic-input-time{width:64px;text-align:center}
.dic-open-btn{height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:transparent;color:var(--dsw-alias-label-primary,#0f1115);font-size:12px;cursor:pointer;white-space:nowrap}
.dic-open-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.dic-open-btn:disabled{opacity:.5;cursor:default}
.dic-open-btn.dic-btn-countdown{border-color:#3b82f6;color:#3b82f6;background:rgba(59,130,246,.1)}
.dic-stat-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:6px;background:rgba(59,130,246,.11);color:#3b82f6;font-size:11.5px;font-weight:500}
.dic-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08));font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dic-footer a{color:#3b82f6;text-decoration:none}
.dic-footer a:hover{text-decoration:underline}
.dic-sidebar-sleep-wrap{display:flex;align-items:center;flex:1;min-width:0}
.dic-sidebar-sleep-wrap.dic-rail{flex:none;width:36px;height:36px;justify-content:center}
.dic-sidebar-sleep{box-sizing:border-box;display:inline-flex;align-items:center;gap:8px;width:100%;height:36px;padding:0 10px;margin:0;border:none;border-inline:var(--dsh-sidebar-paint-inset,8px) solid transparent;border-radius:var(--dsw-radius-md,10px);background:transparent;background-clip:padding-box;color:var(--dsw-alias-label-primary,#0f1115);font-family:inherit;font-size:14px;line-height:22px;cursor:pointer;overflow:hidden;white-space:nowrap;transition:background-color .15s ease,color .15s ease}
.dic-sidebar-sleep:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.dic-sidebar-sleep:disabled{opacity:.55;cursor:default}
.dic-sidebar-sleep[data-countdown="true"]{color:#3b82f6;background-color:rgba(59,130,246,.12)}
.dic-sidebar-sleep.dic-rail{width:36px;height:36px;padding:0;border-inline:0;justify-content:center;gap:0;border-radius:50%}
.dic-sidebar-sleep-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dic-sidebar-sleep-count{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1}
body[data-ds-dark-theme] .dic-wrap{color:var(--dsw-alias-label-primary,#f3f4f6)}
body[data-ds-dark-theme] .dic-header,body[data-ds-dark-theme] .dic-footer{border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.1))}
body[data-ds-dark-theme] .dic-title,body[data-ds-dark-theme] .dic-card-title,body[data-ds-dark-theme] .dic-subrow-title{color:var(--dsw-alias-label-primary,#f3f4f6)}
body[data-ds-dark-theme] .dic-sub,body[data-ds-dark-theme] .dic-card-desc,body[data-ds-dark-theme] .dic-group-title,body[data-ds-dark-theme] .dic-subrow-desc,body[data-ds-dark-theme] .dic-field,body[data-ds-dark-theme] .dic-tab,body[data-ds-dark-theme] .dic-link-btn,body[data-ds-dark-theme] .dic-expand-btn,body[data-ds-dark-theme] .dic-footer{color:var(--dsw-alias-label-secondary,#9ca3af)}
body[data-ds-dark-theme] .dic-tabs{background:var(--dsw-alias-bg-layer-2,#262629);border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.1))}
body[data-ds-dark-theme] .dic-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-1,#1c1c1e);color:var(--dsw-alias-label-primary,#f3f4f6)}
body[data-ds-dark-theme] .dic-card{background:var(--dsw-alias-bg-layer-2,#262629);border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.1))}
body[data-ds-dark-theme] .dic-section{border-top-color:var(--dsw-alias-border-l2,rgba(255,255,255,.1))}
body[data-ds-dark-theme] .dic-subrow{background:var(--dsw-alias-bg-layer-1,#1c1c1e);border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.08))}
body[data-ds-dark-theme] .dic-input{background:var(--dsw-alias-bg-layer-1,#1c1c1e);color:var(--dsw-alias-label-primary,#f3f4f6);border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.16))}
body[data-ds-dark-theme] .dic-open-btn,body[data-ds-dark-theme] .dic-expand-btn{color:var(--dsw-alias-label-primary,#f3f4f6);border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.16))}
body[data-ds-dark-theme] .dic-open-btn.dic-btn-countdown{border-color:#60a5fa;color:#60a5fa;background:rgba(59,130,246,.16)}
body[data-ds-dark-theme] .dic-chip{background:rgba(96,165,250,.15);color:#60a5fa}
body[data-ds-dark-theme] .dic-sidebar-sleep{color:var(--dsw-alias-label-primary,#f3f4f6)}
body[data-ds-dark-theme] .dic-sidebar-sleep[data-countdown="true"]{color:#60a5fa;background-color:rgba(59,130,246,.18)}
`;

    const EXPANDABLE_CARD_IDS = [
      'multiBubble',
      'typingDelay',
      'sticker',
      'clockHint',
      'proactiveGuard',
      'importantDates',
      'diaryGuard',
      'keepAwake',
      'sessionSwitchGuard',
      'toolErrorGuard',
      'fallbackTarget',
    ];

    function Switch({ checked, disabled, onChange, label }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': Boolean(checked),
          'aria-label': label,
          'data-checked': Boolean(checked) ? 'true' : 'false',
          className: 'dic-switch',
          disabled: Boolean(disabled),
          onClick: (e) => {
            e.stopPropagation();
            onChange(!checked);
          },
        },
        h('span', { className: 'dic-knob' }),
      );
    }

    function CommitInput({ value, onCommit, type = 'text', className = 'dic-input', disabled, ...rest }) {
      const [draft, setDraft] = React.useState(String(value ?? ''));
      const [syncGen, setSyncGen] = React.useState(0);

      React.useEffect(() => {
        setDraft(String(value ?? ''));
      }, [value, syncGen]);

      const commit = () => {
        if (String(value ?? '') === draft) return;
        Promise.resolve(onCommit(draft)).then(() => setSyncGen((g) => g + 1));
      };

      return h('input', {
        ...rest,
        type,
        className,
        disabled: Boolean(disabled),
        value: draft,
        onChange: (e) => setDraft(e.target.value),
        onBlur: commit,
        onKeyDown: (e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur();
          }
        },
      });
    }

    function FeatureCard({
      title,
      desc,
      checked,
      disabled,
      onToggle,
      summary,
      extraAction,
      expanded,
      onToggleExpand,
      alwaysShowDetails = false,
      children,
    }) {
      const hasDetails = Boolean(children);
      const canExpand = hasDetails && (checked || alwaysShowDetails);
      return h(
        'div',
        { className: 'dic-card' },
        h(
          'div',
          { className: 'dic-row' },
          h(
            'div',
            {
              className: canExpand ? 'dic-card-main dic-clickable' : 'dic-card-main',
              onClick: canExpand ? onToggleExpand : undefined,
            },
            h(
              'div',
              { className: 'dic-card-head' },
              h('h3', { className: 'dic-card-title' }, title),
              checked && summary ? h('span', { className: 'dic-chip' }, summary) : null,
            ),
            h('p', { className: 'dic-card-desc' }, desc),
          ),
          h(
            'div',
            { className: 'dic-card-actions' },
            extraAction || null,
            canExpand
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dic-expand-btn',
                    onClick: onToggleExpand,
                  },
                  expanded ? '收起 ▴' : '详细 ▾',
                )
              : null,
            h(Switch, {
              checked,
              disabled,
              label: `${title}开关`,
              onChange: onToggle,
            }),
          ),
        ),
        canExpand && expanded ? h('div', { className: 'dic-section' }, children) : null,
      );
    }

    function SubToggle({ title, desc, checked, disabled, onChange, children }) {
      return h(
        'div',
        { className: 'dic-subrow', style: children ? { flexDirection: 'column', alignItems: 'stretch' } : undefined },
        h(
          'div',
          { className: 'dic-row' },
          h(
            'div',
            null,
            h('div', { className: 'dic-subrow-title' }, title),
            desc ? h('div', { className: 'dic-subrow-desc' }, desc) : null,
          ),
          h(Switch, { checked, disabled, label: `${title}开关`, onChange }),
        ),
        children || null,
      );
    }

    function SleepDisplayIcon({ size = 16 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.8',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { flex: 'none' },
          'aria-hidden': 'true',
        },
        h('path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }),
      );
    }

    async function parseJsonResponse(response) {
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      if (!response.ok) {
        return {
          ...(data && typeof data === 'object' ? data : {}),
          ok: false,
          error: (data && typeof data.error === 'string' && data.error) || `HTTP ${response.status}`,
        };
      }
      return data && typeof data === 'object' ? data : { ok: false, error: 'invalid-json-response' };
    }

    function fetchSettings() {
      return fetch(SETTINGS_ROUTE, { method: 'GET', credentials: 'same-origin' }).then(parseJsonResponse);
    }

    function postSettings(body) {
      return fetch(SETTINGS_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(parseJsonResponse);
    }

    function useSleepDisplayAction(onStatusText) {
      const [countdown, setCountdown] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [feedback, setFeedback] = React.useState(null);
      const timersRef = React.useRef([]);

      const clearTimers = React.useCallback(() => {
        for (const id of timersRef.current) clearTimeout(id);
        timersRef.current = [];
      }, []);

      React.useEffect(() => () => clearTimers(), [clearTimers]);

      const flashFeedback = React.useCallback((text) => {
        setFeedback(text);
        if (onStatusText) onStatusText(text);
        const tid = setTimeout(() => setFeedback(null), 2400);
        timersRef.current.push(tid);
      }, [onStatusText]);

      const triggerOrCancel = React.useCallback(() => {
        if (busy) return;
        if (countdown !== null) {
          clearTimers();
          setCountdown(null);
          flashFeedback('已取消息屏');
          return;
        }
        const SLEEP_COUNTDOWN_SECONDS = 5;
        clearTimers();
        setFeedback(null);
        setCountdown(SLEEP_COUNTDOWN_SECONDS);
        if (onStatusText) onStatusText(`${SLEEP_COUNTDOWN_SECONDS} 秒后息屏，请松开鼠标`);

        for (let elapsed = 1; elapsed < SLEEP_COUNTDOWN_SECONDS; elapsed += 1) {
          const remaining = SLEEP_COUNTDOWN_SECONDS - elapsed;
          const tid = setTimeout(() => {
            setCountdown(remaining);
            if (onStatusText) onStatusText(`${remaining} 秒后息屏，请松开鼠标`);
          }, elapsed * 1000);
          timersRef.current.push(tid);
        }

        const fireTimer = setTimeout(() => {
          setCountdown(null);
          setBusy(true);
          postSettings({ action: 'sleepDisplayNow', delayMs: 0 })
            .then((data) => {
              setBusy(false);
              if (data?.ok) {
                flashFeedback('已触发息屏');
              } else {
                flashFeedback(data?.error ? `息屏失败：${data.error}` : '息屏失败');
              }
            })
            .catch(() => {
              setBusy(false);
              flashFeedback('息屏请求失败');
            });
        }, SLEEP_COUNTDOWN_SECONDS * 1000);

        timersRef.current.push(fireTimer);
      }, [busy, countdown, clearTimers, flashFeedback, onStatusText]);

      return { countdown, busy, feedback, triggerOrCancel };
    }

    function formatMinutesLabel(mins) {
      const m = Number(mins) || 180;
      if (m % 60 === 0) return `${m / 60} 小时`;
      if (m > 60) return `${(m / 60).toFixed(1)} 小时`;
      return `${m} 分钟`;
    }

    function CompanionSettingsPanel() {
      const [meta, setMeta] = React.useState({
        name: PACKAGE_NAME,
        version: '',
        license: 'MIT',
        homepage: 'https://github.com/WTYJ/dsh-im-companion',
      });
      const [settings, setSettings] = React.useState(null);
      const [proactiveState, setProactiveState] = React.useState({ unrepliedCount: 0 });
      const [keepAwakeStatus, setKeepAwakeStatus] = React.useState(null);
      const [sessionSwitchState, setSessionSwitchState] = React.useState({ supersededCount: 0 });
      const [lastBubbleTrace, setLastBubbleTrace] = React.useState(null);
      const [status, setStatus] = React.useState('加载中…');
      const [saving, setSaving] = React.useState(false);
      const [activeTab, setActiveTab] = React.useState('all');
      const [expandedMap, setExpandedMap] = React.useState({});
      const sleepDisplay = useSleepDisplayAction(setStatus);

      const applyServerSnapshot = (data) => {
        if (data.meta) setMeta(data.meta);
        setSettings(data.settings);
        if (data.proactiveState) setProactiveState(data.proactiveState);
        if (data.keepAwakeStatus) setKeepAwakeStatus(data.keepAwakeStatus);
        if (data.sessionSwitchState) setSessionSwitchState(data.sessionSwitchState);
        if (data.lastBubbleTrace !== undefined) setLastBubbleTrace(data.lastBubbleTrace);
      };

      React.useEffect(() => {
        let cancelled = false;
        fetchSettings()
          .then((data) => {
            if (cancelled) return;
            if (data?.ok && data.settings) {
              applyServerSnapshot(data);
              setStatus('实时生效');
            } else {
              setStatus(data?.error ? `读取配置失败（${data.error}）` : '读取配置失败');
            }
          })
          .catch(() => {
            if (!cancelled) setStatus('无法连接插件后台');
          });
        return () => { cancelled = true; };
      }, []);

      const saveQueueRef = React.useRef(Promise.resolve());
      const pendingSavesRef = React.useRef(0);

      const updatePatch = (patch) => {
        if (!settings) return Promise.resolve(false);
        pendingSavesRef.current += 1;
        setSaving(true);
        setStatus('保存中…');
        const run = saveQueueRef.current.then(() =>
          postSettings(patch)
            .then((data) => {
              if (data?.ok && data.settings) {
                applyServerSnapshot(data);
                notifySettingsChanged({
                  settings: data.settings,
                  keepAwakeStatus: data.keepAwakeStatus || keepAwakeStatus,
                });
                setStatus('已保存');
                return true;
              }
              setStatus(data?.error ? `保存失败：${data.error}` : '保存失败');
              return false;
            })
            .catch(() => {
              setStatus('保存请求失败');
              return false;
            })
            .finally(() => {
              pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
              if (pendingSavesRef.current === 0) setSaving(false);
            }),
        );
        saveQueueRef.current = run.catch(() => {});
        return run;
      };

      const resetProactiveCounter = () => {
        pendingSavesRef.current += 1;
        setSaving(true);
        const run = saveQueueRef.current.then(() =>
          postSettings({ action: 'resetProactiveState' })
            .then((data) => {
              if (data?.ok && data.proactiveState) {
                setProactiveState(data.proactiveState);
                setStatus('计数已清零');
              } else {
                setStatus(data?.error ? `清零失败：${data.error}` : '清零失败');
              }
            })
            .catch(() => {
              setStatus('清零请求失败');
            })
            .finally(() => {
              pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
              if (pendingSavesRef.current === 0) setSaving(false);
            }),
        );
        saveQueueRef.current = run.catch(() => {});
        return run;
      };

      if (!settings) {
        return h('div', { className: 'dic-wrap' }, h('p', null, status));
      }

      const masterOn = Boolean(settings.enabled);
      const locked = !masterOn;
      const mb = settings.multiBubble || {};
      const td = settings.typingDelay || {};
      const st = settings.sticker || {};
      const qfh = settings.qqFaceHint || {};
      const bih = settings.bareImageHint || {};
      const plh = settings.plainLinkHint || {};
      const ch = settings.clockHint || {};
      const pg = settings.proactiveGuard || {};
      const ft = settings.fallbackTarget || {};
      const fg = settings.fileGuard || {};
      const ka = settings.keepAwake || {};
      const idates = settings.importantDates || {};
      const dg = settings.diaryGuard || {};
      const ssg = settings.sessionSwitchGuard || {};
      const teg = settings.toolErrorGuard || {};

      const toNum = (raw, fallback) => {
        const n = Number(raw);
        return Number.isFinite(n) ? n : fallback;
      };

      const toggleExpand = (id) => {
        setExpandedMap((prev) => ({ ...prev, [id]: !prev[id] }));
      };
      const anyExpanded = EXPANDABLE_CARD_IDS.some((id) => expandedMap[id]);
      const toggleAllExpanded = () => {
        if (anyExpanded) {
          setExpandedMap({});
        } else {
          const next = {};
          for (const id of EXPANDABLE_CARD_IDS) next[id] = true;
          setExpandedMap(next);
        }
      };

      const showChat = activeTab === 'all' || activeTab === 'chat';
      const showCompanion = activeTab === 'all' || activeTab === 'companion';
      const showSystem = activeTab === 'all' || activeTab === 'system';

      const tegCount = (teg.inboundImageFormatGuard !== false ? 1 : 0) + (teg.readBeforeEditHint !== false ? 1 : 0);

      const sleepButton = h(
        'button',
        {
          type: 'button',
          className: sleepDisplay.countdown !== null ? 'dic-open-btn dic-btn-countdown' : 'dic-open-btn',
          disabled: keepAwakeStatus?.sleepDisplaySupported === false || sleepDisplay.busy,
          title: '倒计时 5 秒关闭屏幕，同时保持电脑在线',
          onClick: (e) => {
            e.stopPropagation();
            sleepDisplay.triggerOrCancel();
          },
        },
        sleepDisplay.busy
          ? '息屏中…'
          : (sleepDisplay.countdown !== null ? `${sleepDisplay.countdown}s 取消` : '立即息屏'),
      );

      const traceText = (() => {
        if (!lastBubbleTrace?.bubbles?.length) return null;
        const fmtClock = (ts) => {
          try {
            const d = new Date(ts);
            const pad = (n) => String(n).padStart(2, '0');
            return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          } catch {
            return '';
          }
        };
        const parts = lastBubbleTrace.bubbles.map(
          (b) => `第${b.index}条 ${(b.delayMs / 1000).toFixed(1)}s（${fmtClock(b.sentAt)}）`,
        );
        if (lastBubbleTrace.tailPauseMs > 0) {
          parts.push(`收尾 ${(lastBubbleTrace.tailPauseMs / 1000).toFixed(1)}s`);
        }
        return `最近连发：${parts.join(' → ')}`;
      })();

      return h(
        'div',
        { className: 'dic-wrap' },

        // 顶部标题与总开关
        h(
          'div',
          { className: 'dic-header' },
          h(
            'div',
            null,
            h('h2', { className: 'dic-title' }, 'IM 伴生增强'),
            h('p', { className: 'dic-sub' }, '各项独立开关，点「详细」可调参，修改即时生效'),
          ),
          h(
            'div',
            { className: 'dic-header-right' },
            h('span', { className: 'dic-badge' }, status),
            h(Switch, {
              checked: masterOn,
              disabled: saving,
              label: '插件总开关',
              onChange: (val) => updatePatch({ enabled: val }),
            }),
          ),
        ),

        // 分类筛选条
        h(
          'div',
          { className: 'dic-toolbar' },
          h(
            'div',
            { className: 'dic-tabs', role: 'tablist' },
            [
              { key: 'all', label: '全部' },
              { key: 'chat', label: '聊天表达' },
              { key: 'companion', label: '陪伴与记忆' },
              { key: 'system', label: '运行与守护' },
            ].map((tab) =>
              h(
                'button',
                {
                  key: tab.key,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': activeTab === tab.key,
                  'data-active': activeTab === tab.key ? 'true' : 'false',
                  className: 'dic-tab',
                  onClick: () => setActiveTab(tab.key),
                },
                tab.label,
              ),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dic-link-btn',
              onClick: toggleAllExpanded,
            },
            anyExpanded ? '全部收起' : '全部展开',
          ),
        ),

        // 分组一：聊天表达
        showChat
          ? h(
              'section',
              { className: masterOn ? 'dic-group' : 'dic-group dic-group-disabled' },
              h('h4', { className: 'dic-group-title' }, '聊天表达'),

              h(
                FeatureCard,
                {
                  title: '分气泡连发',
                  desc: '把多句短话拆成独立气泡依次发出，自动去重',
                  checked: Boolean(mb.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ multiBubble: { enabled: val } }),
                  summary: `最多 ${(mb.maxBubblesPerTurn ?? 3) + 1} 条`,
                  expanded: Boolean(expandedMap.multiBubble),
                  onToggleExpand: () => toggleExpand('multiBubble'),
                },
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '前导气泡上限（另含 1 条收尾）',
                    h(CommitInput, {
                      type: 'number',
                      min: 1,
                      max: 10,
                      disabled: locked,
                      value: mb.maxBubblesPerTurn ?? 3,
                      onCommit: (v) => updatePatch({ multiBubble: { maxBubblesPerTurn: toNum(v, 3) } }),
                    }),
                  ),
                ),
                h(SubToggle, {
                  title: '避免固定条数模板',
                  desc: '连续 3 轮固定多条或连续 6 轮全单条时提醒换节奏',
                  checked: mb.antiMonotonyEnabled !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ multiBubble: { antiMonotonyEnabled: val } }),
                }),
              ),

              h(
                FeatureCard,
                {
                  title: '打字停顿',
                  desc: '按字数模拟敲字间隔，减少秒回的机器感',
                  checked: Boolean(td.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ typingDelay: { enabled: val } }),
                  summary: `${((td.minDelayMs ?? 1200) / 1000).toFixed(1)}–${((td.maxDelayMs ?? 5500) / 1000).toFixed(1)}s`,
                  expanded: Boolean(expandedMap.typingDelay),
                  onToggleExpand: () => toggleExpand('typingDelay'),
                },
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '每字 (ms)',
                    h(CommitInput, {
                      type: 'number',
                      min: 10,
                      max: 600,
                      step: 10,
                      disabled: locked,
                      value: td.msPerChar ?? 180,
                      onCommit: (v) => updatePatch({ typingDelay: { msPerChar: toNum(v, 180) } }),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'dic-field' },
                    '最短 (ms)',
                    h(CommitInput, {
                      type: 'number',
                      min: 100,
                      max: 8000,
                      step: 100,
                      disabled: locked,
                      value: td.minDelayMs ?? 1200,
                      onCommit: (v) => updatePatch({ typingDelay: { minDelayMs: toNum(v, 1200) } }),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'dic-field' },
                    '最长 (ms)',
                    h(CommitInput, {
                      type: 'number',
                      min: 300,
                      max: 15000,
                      step: 100,
                      disabled: locked,
                      value: td.maxDelayMs ?? 5500,
                      onCommit: (v) => updatePatch({ typingDelay: { maxDelayMs: toNum(v, 5500) } }),
                    }),
                  ),
                ),
                h(SubToggle, {
                  title: '收尾句前停顿',
                  desc: '连发最后一条前补一段间隔',
                  checked: td.tailPauseEnabled !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ typingDelay: { tailPauseEnabled: val } }),
                }),
                h(
                  SubToggle,
                  {
                    title: '单句回复首步停顿',
                    desc: '仅对 IM 生效，不影响桌面端对话',
                    checked: td.preReplyPauseEnabled !== false,
                    disabled: locked,
                    onChange: (val) => updatePatch({ typingDelay: { preReplyPauseEnabled: val } }),
                  },
                  td.preReplyPauseEnabled !== false
                    ? h(
                        'div',
                        { className: 'dic-params', style: { marginTop: '4px' } },
                        h(
                          'label',
                          { className: 'dic-field' },
                          '最短 (ms)',
                          h(CommitInput, {
                            type: 'number',
                            min: 0,
                            max: 10000,
                            step: 100,
                            disabled: locked,
                            value: td.preReplyMinMs ?? 1200,
                            onCommit: (v) => updatePatch({ typingDelay: { preReplyMinMs: toNum(v, 1200) } }),
                          }),
                        ),
                        h(
                          'label',
                          { className: 'dic-field' },
                          '最长 (ms)',
                          h(CommitInput, {
                            type: 'number',
                            min: 0,
                            max: 15000,
                            step: 100,
                            disabled: locked,
                            value: td.preReplyMaxMs ?? 2400,
                            onCommit: (v) => updatePatch({ typingDelay: { preReplyMaxMs: toNum(v, 2400) } }),
                          }),
                        ),
                      )
                    : null,
                ),
                traceText ? h('div', { className: 'dic-subrow-desc' }, traceText) : null,
              ),

              h(
                FeatureCard,
                {
                  title: '表情包发送',
                  desc: '合适时从工作区表情目录选图发出，空目录自动静默',
                  checked: Boolean(st.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ sticker: { enabled: val } }),
                  summary: st.dirName || '表情',
                  expanded: Boolean(expandedMap.sticker),
                  onToggleExpand: () => toggleExpand('sticker'),
                },
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '表情目录名',
                    h(CommitInput, {
                      type: 'text',
                      className: 'dic-input dic-input-text',
                      disabled: locked,
                      value: st.dirName ?? '表情',
                      onCommit: (v) => updatePatch({ sticker: { dirName: v.trim() || '表情' } }),
                    }),
                  ),
                ),
              ),

              h(FeatureCard, {
                title: 'QQ 表情语义理解',
                desc: '识别 QQ 小黄脸的情绪含义，避免按字面误解',
                checked: qfh.enabled !== false,
                disabled: locked,
                onToggle: (val) => updatePatch({ qqFaceHint: { enabled: val } }),
              }),

              h(FeatureCard, {
                title: '纯图默认占位词纠正',
                desc: '单独发图时忽略桥接自动补上的默认分析指令，按正常聊图回应',
                checked: bih.enabled !== false,
                disabled: locked,
                onToggle: (val) => updatePatch({ bareImageHint: { enabled: val } }),
              }),

              h(FeatureCard, {
                title: '避免原始 Markdown 链接',
                desc: '转述查到的资料时用自然口吻说明，避免聊天框露出 [标题](网址)',
                checked: plh.enabled !== false,
                disabled: locked,
                onToggle: (val) => updatePatch({ plainLinkHint: { enabled: val } }),
              }),
            )
          : null,

        // 分组二：陪伴与记忆
        showCompanion
          ? h(
              'section',
              { className: masterOn ? 'dic-group' : 'dic-group dic-group-disabled' },
              h('h4', { className: 'dic-group-title' }, '陪伴与记忆'),

              h(
                FeatureCard,
                {
                  title: '精确当前时间提示',
                  desc: '每轮同步精确到分钟的北京时间与星期，防止长聊或定时触发时算错时刻',
                  checked: ch.enabled !== false,
                  disabled: locked,
                  onToggle: (val) => updatePatch({ clockHint: { enabled: val } }),
                  summary: ch.lateNightDateGuardEnabled !== false
                    ? `防错日 ${ch.lateNightStart ?? '00:00'}–${ch.lateNightEnd ?? '05:00'}`
                    : '仅同步时钟',
                  expanded: Boolean(expandedMap.clockHint),
                  onToggleExpand: () => toggleExpand('clockHint'),
                },
                h(
                  'div',
                  { className: 'dic-subrow' },
                  h(
                    'div',
                    null,
                    h(
                      'div',
                      { className: 'dic-params' },
                      h('span', { className: 'dic-subrow-title' }, '凌晨定闹钟防错日提醒'),
                      h(CommitInput, {
                        type: 'text',
                        className: 'dic-input dic-input-time',
                        disabled: locked || ch.lateNightDateGuardEnabled === false,
                        value: ch.lateNightStart ?? '00:00',
                        onCommit: (v) => updatePatch({ clockHint: { lateNightStart: v.trim() } }),
                      }),
                      h('span', { className: 'dic-field' }, '至'),
                      h(CommitInput, {
                        type: 'text',
                        className: 'dic-input dic-input-time',
                        disabled: locked || ch.lateNightDateGuardEnabled === false,
                        value: ch.lateNightEnd ?? '05:00',
                        onCommit: (v) => updatePatch({ clockHint: { lateNightEnd: v.trim() } }),
                      }),
                    ),
                    h(
                      'div',
                      { className: 'dic-subrow-desc' },
                      '在该凌晨时段内额外提示“今晚 X 点”对应当天日期，防止跨零点误定到明天',
                    ),
                  ),
                  h(Switch, {
                    checked: ch.lateNightDateGuardEnabled !== false,
                    disabled: locked,
                    label: '凌晨定闹钟防错日提醒开关',
                    onChange: (val) => updatePatch({ clockHint: { lateNightDateGuardEnabled: val } }),
                  }),
                ),
              ),

              h(
                FeatureCard,
                {
                  title: '主动聊天管控',
                  desc: '控制主动问候的冷却间隔、未回复熔断与免打扰时段',
                  checked: Boolean(pg.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ proactiveGuard: { enabled: val } }),
                  summary: `每 ${formatMinutesLabel(pg.cooldownMinutes ?? 180)} · ${pg.quietHoursEnabled ? `免打扰 ${pg.quietStart ?? '02:30'}–${pg.quietEnd ?? '11:30'}` : '全天可发'}`,
                  expanded: Boolean(expandedMap.proactiveGuard),
                  onToggleExpand: () => toggleExpand('proactiveGuard'),
                },
                h(
                  'div',
                  { className: 'dic-row' },
                  h(
                    'span',
                    { className: 'dic-stat-pill' },
                    `未回复最高 ${proactiveState.unrepliedCount ?? 0} / ${pg.maxUnreplied ?? 3} 次（按聊天独立计数）`,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dic-open-btn',
                      disabled: locked,
                      onClick: resetProactiveCounter,
                    },
                    '清零计数',
                  ),
                ),
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '未回复上限（次）',
                    h(CommitInput, {
                      type: 'number',
                      min: 1,
                      max: 10,
                      disabled: locked,
                      value: pg.maxUnreplied ?? 3,
                      onCommit: (v) => updatePatch({ proactiveGuard: { maxUnreplied: toNum(v, 3) } }),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'dic-field' },
                    '冷却间隔（分钟）',
                    h(CommitInput, {
                      type: 'number',
                      min: 15,
                      max: 1440,
                      step: 15,
                      disabled: locked,
                      value: pg.cooldownMinutes ?? 180,
                      onCommit: (v) => updatePatch({ proactiveGuard: { cooldownMinutes: toNum(v, 180) } }),
                    }),
                  ),
                ),
                h(
                  'div',
                  { className: 'dic-subrow' },
                  h(
                    'div',
                    null,
                    h(
                      'div',
                      { className: 'dic-params' },
                      h('span', { className: 'dic-subrow-title' }, '睡眠免打扰与顺延'),
                      h(CommitInput, {
                        type: 'text',
                        className: 'dic-input dic-input-time',
                        disabled: locked || !(pg.quietHoursEnabled ?? true),
                        value: pg.quietStart ?? '02:30',
                        onCommit: (v) => updatePatch({ proactiveGuard: { quietStart: v.trim() } }),
                      }),
                      h('span', { className: 'dic-field' }, '至'),
                      h(CommitInput, {
                        type: 'text',
                        className: 'dic-input dic-input-time',
                        disabled: locked,
                        value: pg.quietEnd ?? '11:30',
                        onCommit: (v) => updatePatch({ proactiveGuard: { quietEnd: v.trim() } }),
                      }),
                    ),
                    h(
                      'div',
                      { className: 'dic-subrow-desc' },
                      '开启后该时段不发且自动顺延至结束时间后；关闭时不拦截，结束时间仍作参考醒来时间',
                    ),
                  ),
                  h(Switch, {
                    checked: Boolean(pg.quietHoursEnabled ?? true),
                    disabled: locked,
                    label: '睡眠免打扰开关',
                    onChange: (val) => updatePatch({ proactiveGuard: { quietHoursEnabled: val } }),
                  }),
                ),
                h(SubToggle, {
                  title: '避开整点时间',
                  desc: '自动选零头分钟，不凑整点或半点',
                  checked: pg.avoidRoundMinutes !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ proactiveGuard: { avoidRoundMinutes: val } }),
                }),
                h(SubToggle, {
                  title: '无提醒时自动续定',
                  desc: '待触发主动提醒为 0 且未熔断时自动促续定',
                  checked: pg.autoRemindWhenEmpty !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ proactiveGuard: { autoRemindWhenEmpty: val } }),
                }),
                h(
                  SubToggle,
                  {
                    title: '刚聊过不打扰顺延',
                    desc: '距你最后一次发言不足阈值时，跳过旧定时并自动顺延',
                    checked: pg.recentReplyGuardEnabled !== false,
                    disabled: locked,
                    onChange: (val) => updatePatch({ proactiveGuard: { recentReplyGuardEnabled: val } }),
                  },
                  pg.recentReplyGuardEnabled !== false
                    ? h(
                        'div',
                        { className: 'dic-params', style: { marginTop: '4px' } },
                        h(
                          'label',
                          { className: 'dic-field' },
                          '间隔阈值（分钟）',
                          h(CommitInput, {
                            type: 'number',
                            min: 5,
                            max: 240,
                            step: 5,
                            disabled: locked,
                            value: pg.recentReplyCooldownMinutes ?? 45,
                            onCommit: (v) => updatePatch({ proactiveGuard: { recentReplyCooldownMinutes: toNum(v, 45) } }),
                          }),
                        ),
                      )
                    : null,
                ),
              ),

              h(
                FeatureCard,
                {
                  title: '重要日子与农历',
                  desc: '精确换算公历与农历纪念日并提前提醒',
                  checked: Boolean(idates.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ importantDates: { enabled: val } }),
                  summary: `提前 ${idates.windowDays ?? 30} 天`,
                  expanded: Boolean(expandedMap.importantDates),
                  onToggleExpand: () => toggleExpand('importantDates'),
                },
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '清单文件',
                    h(CommitInput, {
                      type: 'text',
                      className: 'dic-input dic-input-text',
                      disabled: locked,
                      value: idates.fileName ?? '重要日子.md',
                      onCommit: (v) => updatePatch({ importantDates: { fileName: v.trim() || '重要日子.md' } }),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'dic-field' },
                    '查询窗口（天）',
                    h(CommitInput, {
                      type: 'number',
                      min: 1,
                      max: 120,
                      disabled: locked,
                      value: idates.windowDays ?? 30,
                      onCommit: (v) => updatePatch({ importantDates: { windowDays: toNum(v, 30) } }),
                    }),
                  ),
                ),
              ),

              h(
                FeatureCard,
                {
                  title: '日记防漏提醒',
                  desc: '聊过天但缺日记时按需提醒补齐，不缺不打扰',
                  checked: dg.enabled !== false,
                  disabled: locked,
                  onToggle: (val) => updatePatch({ diaryGuard: { enabled: val } }),
                  summary: `${dg.dirName ?? '日记'} · ${dg.cutoffHour ?? 4}:00 换日`,
                  expanded: Boolean(expandedMap.diaryGuard),
                  onToggleExpand: () => toggleExpand('diaryGuard'),
                },
                h(SubToggle, {
                  title: '睡前 / 晚安即时提醒',
                  desc: '道别去睡且当天未记时顺手提醒落盘',
                  checked: dg.remindOnGoodnight !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ diaryGuard: { remindOnGoodnight: val } }),
                }),
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '日记目录',
                    h(CommitInput, {
                      type: 'text',
                      className: 'dic-input dic-input-text',
                      disabled: locked,
                      value: dg.dirName ?? '日记',
                      onCommit: (v) => updatePatch({ diaryGuard: { dirName: v.trim() || '日记' } }),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'dic-field' },
                    '熬夜换日（时）',
                    h(CommitInput, {
                      type: 'number',
                      min: 0,
                      max: 8,
                      disabled: locked,
                      value: dg.cutoffHour ?? 4,
                      onCommit: (v) => updatePatch({ diaryGuard: { cutoffHour: toNum(v, 4) } }),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'dic-field' },
                    '回溯天数',
                    h(CommitInput, {
                      type: 'number',
                      min: 1,
                      max: 7,
                      disabled: locked,
                      value: dg.lookbackDays ?? 3,
                      onCommit: (v) => updatePatch({ diaryGuard: { lookbackDays: toNum(v, 3) } }),
                    }),
                  ),
                ),
              ),
            )
          : null,

        // 分组三：运行与守护
        showSystem
          ? h(
              'section',
              { className: masterOn ? 'dic-group' : 'dic-group dic-group-disabled' },
              h('h4', { className: 'dic-group-title' }, '运行与守护'),

              h(
                FeatureCard,
                {
                  title: '防休眠保活与息屏',
                  desc: '防止电脑空闲休眠掉线，退出应用自动释放',
                  checked: Boolean(ka.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ keepAwake: { enabled: val } }),
                  summary: keepAwakeStatus?.active ? '保活中' : (keepAwakeStatus?.error ? '启动失败' : '未运行'),
                  extraAction: sleepButton,
                  expanded: Boolean(expandedMap.keepAwake),
                  onToggleExpand: () => toggleExpand('keepAwake'),
                  alwaysShowDetails: Boolean(keepAwakeStatus?.error),
                },
                h(
                  'span',
                  { className: 'dic-stat-pill' },
                  keepAwakeStatus?.active
                    ? `运行中 · ${keepAwakeStatus.method || keepAwakeStatus.platform}${keepAwakeStatus.pid ? ` (PID ${keepAwakeStatus.pid})` : ''}`
                    : (keepAwakeStatus?.error ? `启动失败：${keepAwakeStatus.error}` : '未开启保活'),
                ),
                ka.enabled
                  ? h(
                      React.Fragment,
                      null,
                      h(SubToggle, {
                        title: '同时阻止熄屏',
                        desc: '默认关闭以省电，仅阻止整机睡眠',
                        checked: Boolean(ka.preventDisplaySleep),
                        disabled: locked,
                        onChange: (val) => updatePatch({ keepAwake: { preventDisplaySleep: val } }),
                      }),
                      h(SubToggle, {
                        title: '侧边栏显示息屏按钮',
                        desc: '在左侧栏底部添加 5 秒倒计时息屏入口',
                        checked: ka.sidebarSleepDisplayButton !== false,
                        disabled: locked,
                        onChange: (val) => updatePatch({ keepAwake: { sidebarSleepDisplayButton: val } }),
                      }),
                    )
                  : null,
              ),

              h(
                FeatureCard,
                {
                  title: '换会话防分身',
                  desc: '新建或切换会话后，阻止旧会话定时继续干扰',
                  checked: ssg.enabled !== false,
                  disabled: locked,
                  onToggle: (val) => updatePatch({ sessionSwitchGuard: { enabled: val } }),
                  summary: `已隔离 ${sessionSwitchState.supersededCount ?? 0} 个`,
                  expanded: Boolean(expandedMap.sessionSwitchGuard),
                  onToggleExpand: () => toggleExpand('sessionSwitchGuard'),
                },
                h(SubToggle, {
                  title: '新会话交接提醒',
                  desc: '旧会话未触发的重要闹钟在新会话首轮提示一次',
                  checked: ssg.handoffPendingNotice !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ sessionSwitchGuard: { handoffPendingNotice: val } }),
                }),
                h(
                  SubToggle,
                  {
                    title: '新会话交接近期对话',
                    desc: '切会话后前几轮同步旧会话近期聊天摘要，避免重复追问刚聊过的事',
                    checked: ssg.handoffRecentChat !== false,
                    disabled: locked,
                    onChange: (val) => updatePatch({ sessionSwitchGuard: { handoffRecentChat: val } }),
                  },
                  ssg.handoffRecentChat !== false
                    ? h(
                        'div',
                        { className: 'dic-params', style: { marginTop: '4px' } },
                        h(
                          'label',
                          { className: 'dic-field' },
                          '保留轮数',
                          h(CommitInput, {
                            type: 'number',
                            min: 2,
                            max: 20,
                            disabled: locked,
                            value: ssg.recentChatMaxTurns ?? 8,
                            onCommit: (v) => updatePatch({ sessionSwitchGuard: { recentChatMaxTurns: toNum(v, 8) } }),
                          }),
                        ),
                        h(
                          'label',
                          { className: 'dic-field' },
                          '有效时长（小时）',
                          h(CommitInput, {
                            type: 'number',
                            min: 1,
                            max: 48,
                            disabled: locked,
                            value: ssg.recentChatMaxAgeHours ?? 18,
                            onCommit: (v) => updatePatch({ sessionSwitchGuard: { recentChatMaxAgeHours: toNum(v, 18) } }),
                          }),
                        ),
                      )
                    : null,
                ),
                h(SubToggle, {
                  title: '自动清理旧定时',
                  desc: '先交接再删除旧会话全部残留定时任务',
                  checked: ssg.autoCleanOldSchedules !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ sessionSwitchGuard: { autoCleanOldSchedules: val } }),
                }),
              ),

              h(FeatureCard, {
                title: '核心文件只读锁',
                desc: '锁定工作区核心设定文件防误改，关闭即恢复原权限',
                checked: Boolean(fg.enabled ?? true),
                disabled: locked,
                onToggle: (val) => updatePatch({ fileGuard: { enabled: val } }),
              }),

              h(
                FeatureCard,
                {
                  title: '减少工具报错提示',
                  desc: '源头规避常见图片格式与文件编辑报错',
                  checked: teg.enabled !== false,
                  disabled: locked,
                  onToggle: (val) => updatePatch({ toolErrorGuard: { enabled: val } }),
                  summary: `${tegCount}/2 项开启`,
                  expanded: Boolean(expandedMap.toolErrorGuard),
                  onToggleExpand: () => toggleExpand('toolErrorGuard'),
                },
                h(SubToggle, {
                  title: '入站图片格式防错',
                  desc: '检测后缀与实际字节不符的图片，避免读图报错',
                  checked: teg.inboundImageFormatGuard !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ toolErrorGuard: { inboundImageFormatGuard: val } }),
                }),
                h(SubToggle, {
                  title: '编辑前先核对原文',
                  desc: '修改已有文件前先读取，减少匹配失败',
                  checked: teg.readBeforeEditHint !== false,
                  disabled: locked,
                  onChange: (val) => updatePatch({ toolErrorGuard: { readBeforeEditHint: val } }),
                }),
              ),

              h(
                FeatureCard,
                {
                  title: '无绑定会话兜底',
                  desc: '冷会话尚未绑定聊天时，按已保存目标兜底投递',
                  checked: Boolean(ft.enabled),
                  disabled: locked,
                  onToggle: (val) => updatePatch({ fallbackTarget: { enabled: val } }),
                  summary: ft.preferredTargetId ? '指定目标' : '自动匹配',
                  expanded: Boolean(expandedMap.fallbackTarget),
                  onToggleExpand: () => toggleExpand('fallbackTarget'),
                },
                h(
                  'div',
                  { className: 'dic-params' },
                  h(
                    'label',
                    { className: 'dic-field' },
                    '目标编号（留空自动）',
                    h(CommitInput, {
                      type: 'text',
                      placeholder: '留空自动选择',
                      className: 'dic-input dic-input-text',
                      disabled: locked,
                      value: ft.preferredTargetId ?? '',
                      onCommit: (v) => updatePatch({ fallbackTarget: { preferredTargetId: v.trim() } }),
                    }),
                  ),
                ),
              ),
            )
          : null,

        // 底部紧凑关于栏
        h(
          'footer',
          { className: 'dic-footer' },
          h(
            'span',
            null,
            `${meta.name || PACKAGE_NAME}${meta.version ? ` v${meta.version}` : ''} · ${meta.license || 'MIT'}`,
          ),
          h(
            'a',
            {
              href: meta.homepage || 'https://github.com/WTYJ/dsh-im-companion',
              target: '_blank',
              rel: 'noopener noreferrer',
            },
            'github.com/WTYJ/dsh-im-companion',
          ),
        ),
      );
    }

    function SidebarSleepDisplayButton({ wide }) {
      const [settings, setSettings] = React.useState(null);
      const [keepAwakeStatus, setKeepAwakeStatus] = React.useState(null);
      const sleepDisplay = useSleepDisplayAction();

      React.useEffect(() => {
        let cancelled = false;
        fetchSettings()
          .then((data) => {
            if (cancelled) return;
            if (data?.ok) {
              if (data.settings) setSettings(data.settings);
              if (data.keepAwakeStatus) setKeepAwakeStatus(data.keepAwakeStatus);
            }
          })
          .catch(() => {});

        const onChanged = (e) => {
          const detail = e?.detail;
          if (!detail) return;
          if (detail.settings) setSettings(detail.settings);
          if (detail.keepAwakeStatus) setKeepAwakeStatus(detail.keepAwakeStatus);
        };
        window.addEventListener(SETTINGS_CHANGED_EVENT, onChanged);
        return () => {
          cancelled = true;
          window.removeEventListener(SETTINGS_CHANGED_EVENT, onChanged);
        };
      }, []);

      const visible = Boolean(
        settings?.enabled
        && settings?.keepAwake?.enabled
        && settings?.keepAwake?.sidebarSleepDisplayButton !== false
        && keepAwakeStatus?.sleepDisplaySupported !== false,
      );
      if (!visible) return null;

      const isCounting = sleepDisplay.countdown !== null;
      const isWide = wide !== false;
      const title = isCounting
        ? '点击取消息屏'
        : '立即息屏（延迟 5 秒关闭屏幕，同时保持电脑防休眠与后台在线）';
      const labelText = sleepDisplay.busy
        ? '息屏中…'
        : (isCounting
          ? `${sleepDisplay.countdown} 秒后息屏（点此取消）`
          : (sleepDisplay.feedback || '立即息屏'));

      return h(
        'div',
        { className: isWide ? 'dic-sidebar-sleep-wrap' : 'dic-sidebar-sleep-wrap dic-rail' },
        h(
          'button',
          {
            type: 'button',
            className: isWide ? 'dic-sidebar-sleep' : 'dic-sidebar-sleep dic-rail',
            'data-countdown': isCounting ? 'true' : 'false',
            'aria-label': title,
            title,
            disabled: sleepDisplay.busy,
            onClick: sleepDisplay.triggerOrCancel,
          },
          isCounting && !isWide
            ? h('span', { className: 'dic-sidebar-sleep-count' }, `${sleepDisplay.countdown}s`)
            : h(SleepDisplayIcon, { size: isWide ? 16 : 18 }),
          isWide ? h('span', { className: 'dic-sidebar-sleep-label' }, labelText) : null,
        ),
      );
    }

    function OpenCompanionButton({ subject, onOpen }) {
      if (subject?.kind !== 'bundle' && subject?.kind !== 'row') return null;
      if (subject.pkg?.name !== PACKAGE_NAME) return null;
      if (subject.kind === 'row' && subject.row?.moduleName !== PACKAGE_NAME) return null;
      return h(
        'button',
        {
          type: 'button',
          className: 'dic-open-btn',
          onClick: onOpen,
        },
        '独立开关设置',
      );
    }

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.setAttribute('data-plugin', PACKAGE_NAME);
        style.textContent = CSS;
        document.head.append(style);
        return () => style.remove();
      }, `${PACKAGE_NAME}: stylesheet`);

      // 1. Register inside Settings -> "IM 增强开关" & Sidebar quick sleep-display action
      if (ctx?.slots?.inject) {
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'dsh-im-companion-settings',
                  order: 22,
                  label: () => 'IM 增强开关',
                },
                CompanionSettingsPanel,
              ),
            ),
          `${PACKAGE_NAME}: settings.section`,
        );

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.footer.action', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.footer.action',
                  id: 'dsh-im-companion-sleep-display',
                  order: 30,
                  label: () => '立即息屏',
                },
                SidebarSleepDisplayButton,
              ),
            ),
          `${PACKAGE_NAME}: sidebar.footer.action`,
        );
      }

      // 2. Also register a dedicated page & "独立开关设置" button on the Plugins card
      if (typeof ctx?.inject === 'function') {
        ctx.inject(['layout'], (pageCtx) => {
          pageCtx.slots.inject('main', () => {
            const unregMain = pageCtx.slots.register(
              {
                name: 'main',
                key: PANEL_ID,
              },
              CompanionSettingsPanel,
            );
            const stopAction = pageCtx.slots.inject('plugins.detail.actions', () =>
              pageCtx.slots.register(
                {
                  name: 'plugins.detail.actions',
                  id: 'dsh-im-companion-open',
                  order: 20,
                  inject: () => ({
                    onOpen: () => pageCtx.layout.selectPanel(PANEL_ID),
                  }),
                },
                OpenCompanionButton,
              ),
            );
            return () => {
              stopAction();
              unregMain();
            };
          });
        });
      }
    }

    exports.name = 'dsh-im-companion-client';
    exports.inject = ['slots', 'locale'];
    exports.apply = apply;
    return module.exports;
  },
});
