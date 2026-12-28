window.__ModuleLoader__.load({
  id: '@local/dsh-phone-cast',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const ROUTE_STATE = 'api/dsh-phone-cast/exec-host/state';
    const ROUTE_SELECT = 'api/dsh-phone-cast/exec-host/select';
    const POLL_MS = 4000;

    async function getState(sessionId, signal) {
      const url = new URL(`${ROUTE_STATE}?sessionId=${encodeURIComponent(sessionId)}`, document.baseURI);
      const response = await fetch(url.href, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
      return data;
    }

    async function selectHost(sessionId, target) {
      const url = new URL(ROUTE_SELECT, document.baseURI);
      const response = await fetch(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, target }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
      return data;
    }

    function sameHost(a, b) {
      if (!a || !b) return false;
      if (a.kind !== b.kind) return false;
      if (a.kind === 'local') return true;
      return String(a.id || '') === String(b.id || '');
    }

    function hostLabel(host, data) {
      if (!host || host.kind === 'local') return '本地电脑';
      const found = (data?.options || []).find((item) => item.kind === 'exec-host' && String(item.handle) === String(host.id));
      const name = host.displayName || found?.displayName || host.id || '执行主机';
      const offline = host.offline === true || host.online === false || found?.offline === true || found?.online === false;
      return offline ? `${name}（已离线）` : name;
    }

    function hostOffline(host, data) {
      if (!host || host.kind === 'local') return false;
      const found = (data?.options || []).find((item) => item.kind === 'exec-host' && String(item.handle) === String(host.id));
      return host.offline === true || host.online === false || found?.offline === true || found?.online === false || found?.selectable === false;
    }

    function offlineSub(option) {
      const lastSeen = option?.lastSeenAt
        ? `（上次在线 ${new Date(option.lastSeenAt).toLocaleTimeString('zh-CN', { hour12: false })}）`
        : '';
      return `已离线${lastSeen}，请重新连接或切换本地电脑`;
    }

    function MonitorIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { flex: '0 0 auto' },
      },
      h('rect', { x: 3, y: 4, width: 18, height: 12, rx: 2 }),
      h('path', { d: 'M8 20h8M12 16v4' }));
    }

    function ChevronIcon() {
      return h('svg', {
        width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { flex: '0 0 auto', opacity: 0.75 },
      }, h('path', { d: 'm6 9 6 6 6-6' }));
    }

    function CheckIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { flex: '0 0 auto' },
      }, h('path', { d: 'm5 12 4.5 4.5L19 7' }));
    }

    function ExecHostCapsule(props) {
      const sessionId = props?.sessionId || props?.session?.id || '';
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      const [position, setPosition] = useState({ left: 8, top: 0 });
      const buttonRef = useRef(null);
      const menuRef = useRef(null);

      const refresh = useCallback(async (signal) => {
        if (!sessionId) return;
        try {
          const next = await getState(sessionId, signal);
          setData(next);
          setError('');
        } catch (err) {
          if (!signal?.aborted) setError(err?.message || String(err));
        }
      }, [sessionId]);

      useEffect(() => {
        if (!sessionId) return undefined;
        const controller = new AbortController();
        refresh(controller.signal);
        const timer = window.setInterval(() => {
          if (document.visibilityState !== 'hidden') refresh(controller.signal);
        }, POLL_MS);
        return () => {
          controller.abort();
          window.clearInterval(timer);
        };
      }, [sessionId, refresh]);

      const placeMenu = useCallback(() => {
        const rect = buttonRef.current?.getBoundingClientRect?.();
        if (!rect) return;
        const width = 248;
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
        setPosition({ left, top: rect.top - 8 });
      }, []);

      useEffect(() => {
        if (!open) return undefined;
        const onPointerDown = (event) => {
          if (menuRef.current?.contains?.(event.target)) return;
          if (buttonRef.current?.contains?.(event.target)) return;
          setOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false);
        };
        const onResize = () => placeMenu();
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', onResize);
        window.addEventListener('scroll', onResize, true);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
          window.removeEventListener('resize', onResize);
          window.removeEventListener('scroll', onResize, true);
        };
      }, [open, placeMenu]);

      const toggle = useCallback(() => {
        setOpen((value) => {
          const next = !value;
          if (next) {
            placeMenu();
            refresh();
          }
          return next;
        });
      }, [placeMenu, refresh]);

      const choose = useCallback(async (option) => {
        if (!sessionId || busy) return;
        if (option.kind !== 'local' && (option.offline === true || option.online === false || option.selectable === false)) return;
        const target = option.kind === 'local'
          ? { kind: 'local' }
          : { kind: 'exec-host', id: option.handle, cwd: option.cwd || '' };
        setBusy(true);
        try {
          const next = await selectHost(sessionId, target);
          setData(next);
          setError('');
          setOpen(false);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      }, [sessionId, busy]);

      if (!sessionId) return null;
      const current = data?.current || { kind: 'local' };
      const label = hostLabel(current, data);
      const currentOffline = hostOffline(current, data);
      const options = data?.options || [
        { kind: 'local', handle: 'local', displayName: '本地电脑' },
      ];
      const unavailable = data && data.agentAvailable === false;
      const currentName = current?.displayName
        || (data?.options || []).find((item) => item.kind === 'exec-host' && String(item.handle) === String(current?.id))?.displayName
        || current?.id
        || '同步端电脑';
      const offlineHint = current?.message || `${currentName}已离线，请重新连接或切换本地电脑`;
      const title = error
        ? `执行主机：${error}`
        : currentOffline
          ? `执行主机：${offlineHint}`
          : `切换执行主机（${data?.localAlias || 'local'} / ${label}）`;

      const capsule = h('button', {
        ref: buttonRef,
        type: 'button',
        'data-testid': 'dsh-phone-cast-exec-host-pill',
        'data-offline': currentOffline ? 'true' : 'false',
        'aria-haspopup': 'menu',
        'aria-expanded': open ? 'true' : 'false',
        title,
        onClick: toggle,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 28,
          padding: '0 9px 0 8px',
          marginLeft: 2,
          border: `1px solid ${currentOffline ? 'var(--ds-color-text-danger, #d14343)' : 'var(--ds-color-border, rgba(127,127,127,0.28))'}`,
          borderRadius: 999,
          background: 'var(--ds-color-bg-secondary, rgba(127,127,127,0.08))',
          color: currentOffline ? 'var(--ds-color-text-danger, #d14343)' : 'var(--ds-color-text-primary, inherit)',
          font: 'inherit',
          fontSize: 12,
          lineHeight: '26px',
          whiteSpace: 'nowrap',
          cursor: 'pointer',
          opacity: currentOffline ? 0.72 : (open ? 0.92 : 1),
        },
      },
      h(MonitorIcon),
      h('span', { style: { maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' } }, label),
      h(ChevronIcon));

      if (!open) return capsule;

      const menu = ReactDOM.createPortal(
        h('div', {
          ref: menuRef,
          role: 'menu',
          'data-testid': 'dsh-phone-cast-exec-host-menu',
          style: {
            position: 'fixed',
            left: position.left,
            top: position.top,
            transform: 'translateY(-100%)',
            zIndex: 100000,
            width: 248,
            padding: 6,
            border: '1px solid var(--ds-color-border, rgba(127,127,127,0.25))',
            borderRadius: 14,
            background: 'var(--ds-color-bg-elevated, var(--ds-color-bg-primary, #ffffff))',
            color: 'var(--ds-color-text-primary, #1f2328)',
            boxShadow: '0 10px 30px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.08)',
            font: 'inherit',
            fontSize: 13,
            lineHeight: 1.35,
            boxSizing: 'border-box',
          },
        },
        h('div', {
          style: {
            padding: '6px 8px 5px',
            fontSize: 11,
            color: 'var(--ds-color-text-secondary, #7a8088)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
          },
        },
        h('span', null, '执行主机'),
        currentOffline
          ? h('span', { style: { fontSize: 11, color: 'var(--ds-color-text-danger, #d14343)', opacity: 0.9 } }, '当前主机已离线')
          : (unavailable ? h('span', { style: { fontSize: 11, opacity: 0.85 } }, '打开会话后可切换') : null)),
        options.map((option) => {
          const selected = sameHost(current, option.kind === 'local'
            ? { kind: 'local' }
            : { kind: 'exec-host', id: option.handle });
          const optionOffline = option.kind !== 'local'
            && (option.offline === true || option.online === false || option.selectable === false);
          const optionDisabled = busy || unavailable || optionOffline;
          const sub = option.kind === 'local'
            ? 'Harness 所在电脑'
            : optionOffline
              ? offlineSub(option)
              : (option.description || option.cwd || '同步端电脑');
          return h('button', {
            key: `${option.kind}:${option.handle}`,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': selected ? 'true' : 'false',
            'aria-disabled': optionDisabled ? 'true' : 'false',
            disabled: optionDisabled,
            onClick: () => choose(option),
            style: {
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '8px 8px',
              border: 0,
              borderRadius: 10,
              background: selected ? 'var(--ds-color-bg-secondary, rgba(127,127,127,0.10))' : 'transparent',
              color: optionOffline ? 'var(--ds-color-text-secondary, #7a8088)' : 'inherit',
              font: 'inherit',
              textAlign: 'left',
              cursor: optionDisabled ? 'not-allowed' : 'pointer',
              opacity: optionDisabled ? 0.55 : 1,
            },
          },
          h('span', { style: { display: 'inline-flex', width: 16, justifyContent: 'center', flex: '0 0 auto' } },
            option.kind === 'local' ? h(MonitorIcon) : h('span', { 'aria-hidden': true, style: { fontSize: 14 } }, '🖥')),
          h('span', { style: { display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto' } },
            h('span', { style: { fontWeight: selected ? 600 : 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, option.displayName || (option.kind === 'local' ? '本地电脑' : option.handle)),
            h('span', { style: { fontSize: 11, color: optionOffline ? 'var(--ds-color-text-danger, #d14343)' : 'var(--ds-color-text-secondary, #7a8088)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, sub)),
          selected ? h('span', { style: { display: 'inline-flex', width: 16, justifyContent: 'center', flex: '0 0 auto' } }, h(CheckIcon)) : h('span', { style: { width: 16, flex: '0 0 auto' } }));
        }),
        error ? h('div', {
          style: { padding: '4px 8px 6px', fontSize: 11, color: 'var(--ds-color-text-danger, #d14343)', wordBreak: 'break-word' },
        }, error) : null),
        document.body,
      );

      return h(React.Fragment, null, capsule, menu);
    }

    function apply(ctx) {
      ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'dsh-phone-cast-exec-host',
        order: 15,
        label: '执行主机',
      }, ExecHostCapsule));
    }

    return { inject: ['slots'], apply };
  },
});