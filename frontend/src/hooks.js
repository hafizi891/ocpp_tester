import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { getSession } from './api';

// live updates

export const LiveContext = createContext(null);

// One socket per signed-in tab. Components subscribe with useLiveEvent.
export function useLiveSocket(session) {
  const [socket, setSocket] = useState(null);
  const [state, setState] = useState('connecting');
  useEffect(() => {
    if (!session) return undefined;
    const s = io({ auth: cb => cb({ token: getSession()?.token || '' }), transports: ['websocket', 'polling'] });
    s.on('connect', () => setState('connected'));
    s.on('disconnect', () => setState('reconnecting'));
    s.on('connect_error', () => setState('reconnecting'));
    setSocket(s);
    return () => { s.close(); setSocket(null); };
  }, [session?.token]);
  return { socket, state };
}

export function useLiveEvent(event, handler) {
  const live = useContext(LiveContext);
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const socket = live?.socket;
    if (!socket) return undefined;
    const on = payload => ref.current(payload);
    socket.on(event, on);
    return () => socket.off(event, on);
  }, [live?.socket, event]);
}

// data loading

// { data, error, loading, reload, setData } for an async loader
export function useResource(load, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const seq = useRef(0);
  // keep = true keeps the shown data while refreshing; a new resource (deps changed) starts empty,
  // so a failed load never leaves the previous item's data on screen
  const fetchData = useCallback(keep => {
    const n = ++seq.current;
    setState(s => ({ data: keep ? s.data : null, error: null, loading: true }));
    load().then(
      data => n === seq.current && setState({ data, error: null, loading: false }),
      error => n === seq.current && setState(s => ({ data: s.data, error, loading: false })),
    );
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => fetchData(false), [fetchData]);
  const reload = useCallback(() => fetchData(true), [fetchData]);
  const setData = useCallback(fn => setState(s => ({ ...s, data: typeof fn === 'function' ? fn(s.data) : fn })), []);
  return { ...state, reload, setData };
}

// hash routing

export function useRoute() {
  const [hash, setHash] = useState(() => window.location.hash || '#/');
  useEffect(() => {
    const on = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const [path, query = ''] = hash.slice(1).split('?');
  return { parts: path.split('/').filter(Boolean), query: new URLSearchParams(query) };
}

export const go = path => { window.location.hash = path; };

// Width of an SVG chart's box, so it is drawn in real pixels; pass the setter as the svg's ref
export function usePlotWidth() {
  const [node, setNode] = useState(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    if (!node) return;
    const observer = new ResizeObserver(entries => setWidth(Math.max(240, entries[0].contentRect.width)));
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, width];
}

// Re-render every interval so relative times ("3 min ago") stay current
export function useTick(ms = 30_000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set(n => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}
