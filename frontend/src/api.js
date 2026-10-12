import { io } from 'socket.io-client';
import { API_URL } from './config';

const ORIGIN = API_URL;
const KEY_STORE = 'cpms-api-key';

// The backend's API key, entered once on this device (see KeyGate)
export function getApiKey() {
  try { return localStorage.getItem(KEY_STORE) || ''; } catch { return ''; }
}
export function setApiKey(key) {
  try { key ? localStorage.setItem(KEY_STORE, key) : localStorage.removeItem(KEY_STORE); } catch {}
}

// A wrong or changed key sends the user back to the key screen
function keyRejected() {
  setApiKey('');
  window.location.reload();
}

export const socket = io(ORIGIN, { autoConnect: false, auth: cb => cb({ key: getApiKey() }) });
socket.on('connect_error', err => { if (err.message === 'API key required') keyRejected(); });

export async function checkApiKey(key) {
  const res = await fetch(`${ORIGIN}/api/chargers`, { headers: { 'X-API-Key': key } });
  if (res.status === 401) return false;
  if (!res.ok) throw new Error(`The CPMS answered ${res.status}`);
  return true;
}

async function request(path, options) {
  const res = await fetch(`${ORIGIN}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'X-API-Key': getApiKey() },
  });
  if (res.status === 401) keyRejected();
  if (!res.ok) throw new Error(`API ${path} -> ${res.status}`);
  return res.json();
}

const get = path => request(path);
const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) });

export const fetchStats = () => get('/api/stats');
export const fetchChargers = () => get('/api/chargers');
export const fetchSessions = () => get('/api/sessions');
export const fetchHourly = () => get('/api/energy/hourly');
export const fetchOcppConfig = () => get('/api/ocpp/config');
export const fetchOcppArchitecture = () => get('/api/ocpp/architecture');
export const fetchOcppChargePoints = () => get('/api/ocpp/charge-points');
export const fetchOcppMessages = () => get('/api/ocpp/messages');
export const fetchOcppCommands = () => get('/api/ocpp/commands');
export const sendOcppCommand = (chargePointId, action, payload) => (
  post(`/api/ocpp/charge-points/${encodeURIComponent(chargePointId)}/commands`, { action, payload })
);

export const forceCloseSession = (id) => post(`/api/sessions/${id}/force-close`, {});

export const fetchCarProfiles  = () => get('/api/car-profiles');
export const createCarProfile  = (p) => post('/api/car-profiles', p);
export const updateCarProfile  = (id, p) => request(`/api/car-profiles/${id}`, { method: 'PUT', body: JSON.stringify(p) });
export const deleteCarProfile  = (id) => request(`/api/car-profiles/${id}`, { method: 'DELETE' });
export const applyCarProfile   = (id, chargerId) => post(`/api/car-profiles/${id}/apply`, { chargerId });

export const fetchLogs = (lines = 80) => get(`/api/logs?lines=${lines}`);
export const fetchSolarConfig = () => get('/api/solar/config');
export const fetchSolarStatus = () => get('/api/solar/status');
export const saveSolarConfig  = (cfg) => post('/api/solar/config', cfg);
export const setSolarManual   = (kw)  => post('/api/solar/manual', { kw });
export const clearSolarLimit  = ()    => post('/api/solar/clear', {});
