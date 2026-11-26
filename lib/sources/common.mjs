// Shared pieces for search source adapters (see lib/discover.mjs for the adapter shape).

// Honest, generic identification. No browser impersonation, no rotation, no evasion.
export const USER_AGENT = 'reddit-leads/0.1 (personal research tool; low volume)';

// Thrown by an adapter when the source refuses us (403/429, anomaly or challenge page).
// Discovery records it in Activity and skips that source for the rest of the Run.
export class SourceBlockedError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SourceBlockedError';
    this.blocked = true;
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const safeChar = (n, fallback) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback);

export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k in ENTITIES) return ENTITIES[k];
    if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16), m);
    if (k.startsWith('#')) return safeChar(parseInt(k.slice(1), 10), m);
    return m;
  });
}

// HTML fragment -> plain text on one line.
export const stripTags = (s) =>
  decodeEntities(String(s ?? '').replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
