// Workspace-wide settings in config/workspace.json. Zero dependencies.
//   loadWorkspaceSettings()        -> full settings, defaults for missing or invalid fields
//   saveWorkspaceSettings(patch)   -> validates, merges, writes atomically, returns full settings
//   validateWorkspacePatch(patch)  -> the clean patch, or throws (err.field names the bad field)
// minScoreForDraft and maxAgeDays are per Product and live in each Product's config.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { ROOT } from './store.mjs';

export const DEFAULT_WORKSPACE_SETTINGS = Object.freeze({
  highIntentThreshold: 70,
  retentionDays: 30,
  paused: false,
  dailyTime: '09:00',
  timezone: 'Asia/Dhaka',
});

const isInt = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
function isTimeZone(v) {
  if (typeof v !== 'string' || !v || v.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

const FIELDS = {
  highIntentThreshold: isInt(0, 100),
  retentionDays: isInt(7, 90),
  paused: (v) => typeof v === 'boolean',
  dailyTime: (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v),
  timezone: isTimeZone,
};

export const workspaceSettingsPath = () => join(ROOT, 'config', 'workspace.json');

export function validateWorkspacePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw Object.assign(new Error('workspace settings must be an object'), { field: null });
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in FIELDS)) throw Object.assign(new Error(`unknown workspace setting: ${k}`), { field: k });
    if (!FIELDS[k](v)) throw Object.assign(new Error(`invalid value for ${k}`), { field: k });
    out[k] = v;
  }
  return out;
}

export function loadWorkspaceSettings() {
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(workspaceSettingsPath(), 'utf8'));
  } catch {
    /* missing or broken: defaults */
  }
  const out = { ...DEFAULT_WORKSPACE_SETTINGS };
  if (raw && typeof raw === 'object')
    for (const k of Object.keys(FIELDS)) if (k in raw && FIELDS[k](raw[k])) out[k] = raw[k];
  return out;
}

export function saveWorkspaceSettings(patch) {
  const next = { ...loadWorkspaceSettings(), ...validateWorkspacePatch(patch) };
  const path = workspaceSettingsPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  renameSync(tmp, path);
  return next;
}
