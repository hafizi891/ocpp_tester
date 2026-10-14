import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';

// ------------------------------------------------------------- formatting

export const fmtKw = kw => (kw == null ? '-' : `${Number(kw).toFixed(1)}`);
export const fmtKwh = kwh => (kwh == null ? '-' : Number(kwh).toFixed(kwh >= 100 ? 0 : 2));
export const fmtRm = rm => (rm == null ? '-' : `RM ${Number(rm).toFixed(2)}`);

export function fmtDateTime(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function fmtAgo(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function fmtDuration(from, to) {
  if (!from) return '-';
  const s = Math.max(0, Math.round(((to ? new Date(to) : new Date()) - new Date(from)) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

// What a charger is doing, in words a person checks first
export function chargerState(c) {
  if (c.connectionState !== 'connected') {
    return { key: 'offline', label: 'Offline', detail: c.lastSeen ? `last seen ${fmtAgo(c.lastSeen)}` : 'has never connected' };
  }
  if (c.status === 'fault') {
    const err = Object.values(c.connectors || {}).find(x => x.status === 'Faulted');
    return { key: 'fault', label: 'Fault', detail: err?.errorCode && err.errorCode !== 'NoError' ? err.errorCode : 'charger reported a fault' };
  }
  if (c.status === 'active') return { key: 'charging', label: 'Charging', detail: `${fmtKw(c.kw)} kW` };
  const plug = c.connectors?.[1]?.status;
  if (plug === 'Preparing') return { key: 'ready', label: 'Car plugged in', detail: 'waiting to start' };
  if (plug === 'Finishing') return { key: 'ready', label: 'Finished', detail: 'unplug the car' };
  if (plug === 'Unavailable') return { key: 'idle', label: 'Out of service', detail: '' };
  return { key: 'idle', label: 'Available', detail: '' };
}

export function StateMark({ state }) {
  return <span className={`state state-${state.key}`}><span className="state-dot" aria-hidden="true" />{state.label}</span>;
}

// ------------------------------------------------------------- brand

// The sun rising over the grid; same drawing as public/icon.svg
export function LogoMark({ size = 28 }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <rect width="100" height="100" rx="24" fill="var(--brand-red)" />
      <path d="M24 60 A26 26 0 0 1 76 60 Z" fill="#fff" />
      <g stroke="#fff" strokeWidth="7" strokeLinecap="round">
        <path d="M18 70 H82" />
        <path d="M32 82 H68" />
      </g>
    </svg>
  );
}

export function Wordmark() {
  return <span className="wordmark"><span className="wordmark-sol">Sol</span>Grid</span>;
}

// Line icons on a 24px grid, drawn in the text colour
const ICONS = {
  fleet: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  pi: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 12 0v1M16 3.5a4 4 0 0 1 0 7M22 21v-1a6 6 0 0 0-4-5.7',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  setup: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M16 4v4M10 10v4M18 16v4',
};

export function Icon({ name, size = 18 }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

// ------------------------------------------------------------- feedback

const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);

export function ToastHost({ children }) {
  const [items, setItems] = useState([]);
  const push = useCallback((text, kind = 'ok') => {
    const id = Math.random();
    setItems(list => [...list.slice(-3), { id, text, kind }]);
    setTimeout(() => setItems(list => list.filter(t => t.id !== id)), kind === 'error' ? 7000 : 4000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map(t => <div key={t.id} className={`toast toast-${t.kind}`}>{t.text}</div>)}
      </div>
    </ToastContext.Provider>
  );
}

// Runs an async action with a busy flag and a toast for the result
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn, success) => {
    setBusy(true);
    try {
      const r = await fn();
      const msg = typeof success === 'function' ? success(r) : success;
      if (msg) toast(msg);
      return r;
    } catch (err) {
      toast(err.message, 'error');
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [toast]);
  return [run, busy];
}

export function Loading({ what }) {
  return <p className="quiet" role="status">Loading {what}…</p>;
}

export function ErrorBox({ error, retry }) {
  return (
    <div className="notice notice-error" role="alert">
      <p>{error.status === 403 || error.status === 404 ? 'You do not have access to this, or it no longer exists.' : error.message}</p>
      {retry && error.status !== 403 && error.status !== 404 && <button className="btn" onClick={retry}>Try again</button>}
    </div>
  );
}

export function Empty({ title, children }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
    </div>
  );
}

// ------------------------------------------------------------- dialog

// Native <dialog>: focus is trapped and Escape closes it
export function Dialog({ title, open, onClose, children, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className={`dialog${wide ? ' dialog-wide' : ''}`} onClose={onClose} onCancel={onClose} aria-label={title}>
      {open && (
        <>
          <div className="dialog-head">
            <h2>{title}</h2>
            <button className="btn btn-ghost" onClick={onClose} aria-label="Close">Close</button>
          </div>
          <div className="dialog-body">{children}</div>
        </>
      )}
    </dialog>
  );
}

export function Confirm({ open, title, children, confirmLabel, danger, onConfirm, onClose, busy }) {
  return (
    <Dialog title={title} open={open} onClose={onClose}>
      <div className="stack">{children}</div>
      <div className="actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------- form fields

export function Field({ label, hint, children }) {
  const id = useId();
  const child = typeof children === 'function' ? children(id) : children;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {child}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

// A secret shown once, with copy
export function OneTimeSecret({ label, value }) {
  const toast = useToast();
  const copy = () => navigator.clipboard?.writeText(value).then(() => toast('Copied'), () => toast('Copy failed: select the text instead', 'error'));
  return (
    <div className="secret">
      <span className="secret-label">{label}</span>
      <code className="secret-value">{value}</code>
      <button className="btn btn-small" onClick={copy}>Copy</button>
    </div>
  );
}

export function Tabs({ tabs, current, base }) {
  return (
    <nav className="tabs" aria-label="Sections">
      {tabs.map(t => (
        <a key={t.key} href={`${base}/${t.key}`} className={`tab${current === t.key ? ' tab-on' : ''}`} aria-current={current === t.key ? 'page' : undefined}>
          {t.label}
        </a>
      ))}
    </nav>
  );
}
