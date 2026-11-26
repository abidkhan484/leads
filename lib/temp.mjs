// Raspberry Pi CPU temperature guard. Keeps long loops under the user's 80 °C limit.
import { readFileSync } from 'node:fs';

const ZONE = '/sys/class/thermal/thermal_zone0/temp';
export const SOFT_LIMIT_C = Number(process.env.LEADS_TEMP_SOFT || 75);

export function cpuTempC() {
  try {
    return Number(readFileSync(ZONE, 'utf8')) / 1000;
  } catch {
    return null;
  } // non-Pi hosts: unknown
}

// Resolves once the CPU is below the soft limit; polls every 15 s. No-op where temp is unreadable.
// `read` and `sleep` are injectable for tests (fake temperature reader and clock).
export async function waitForCool({
  limit = SOFT_LIMIT_C,
  log = console.error,
  read = cpuTempC,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollMs = 15000,
} = {}) {
  let t = read();
  while (t != null && t >= limit) {
    log(`[temp] CPU ${t.toFixed(1)}°C ≥ ${limit}°C, pausing ${Math.round(pollMs / 1000)}s…`);
    await sleep(pollMs);
    t = read();
  }
  return t;
}
