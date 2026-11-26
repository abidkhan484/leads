// "Retrieve now" button in the header: starts a Run for the selected Product (or all) and
// shows live progress, polled from /api/runs/status. Disabled while any Run is going.
import { $, api, state, toast, productName } from './core.js';

const POLL_BUSY_MS = 2000;
const POLL_IDLE_MS = 15000;
let timer = null;
let wasRunning = false;

function describe(s) {
  if (!s.running) return '';
  if (s.external) return 'A Run started elsewhere is going';
  const who = s.product ? productName(s.product) : 'starting';
  const step = s.step ? ` · ${s.step}` : '';
  const c = s.counts || {};
  const counts = c.scored || c.drafted ? ` · ${c.scored || 0} scored, ${c.drafted || 0} drafted` : '';
  return `Running: ${who}${step}${counts}`;
}

function show(s) {
  const btn = $('#retrieveBtn');
  btn.disabled = s.running;
  btn.textContent = s.running ? 'Run in progress…' : 'Retrieve now';
  btn.title = state.product ? `Start a Run for ${productName(state.product)}` : 'Start a Run for all Products';
  $('#runProgress').textContent = describe(s);
  if (wasRunning && !s.running && s.last) {
    if (s.last.status === 'ok') toast('Run finished');
    else toast(`Run ${s.last.status}${s.last.error ? `: ${s.last.error}` : ''}`, true);
    window.dispatchEvent(new CustomEvent('run-finished'));
  }
  wasRunning = s.running;
}

async function poll() {
  clearTimeout(timer);
  let s = null;
  try {
    s = await api('/api/runs/status');
    show(s);
  } catch {
    /* server away: try again later */
  }
  timer = setTimeout(poll, s?.running ? POLL_BUSY_MS : POLL_IDLE_MS);
}

async function start() {
  $('#retrieveBtn').disabled = true;
  try {
    const s = await api('/api/runs', { method: 'POST', body: state.product ? { product: state.product } : {} });
    toast(state.product ? `Run started for ${productName(state.product)}` : 'Run started for all Products');
    show(s);
  } catch (e) {
    toast(`Can't start a Run: ${e.message}`, true);
  }
  poll();
}

export function initRunBar() {
  $('#retrieveBtn').addEventListener('click', start);
  window.addEventListener('hashchange', () => setTimeout(poll, 0));
  poll();
}
