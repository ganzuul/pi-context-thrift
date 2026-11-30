// Minimal pi-tui stub for offline tests (real pi provides the full module).
export function matchesKey(_data, _key) { return false; }
export function visibleWidth(s) { return String(s).length; }
export function wrapTextWithAnsi(s, _w) { return String(s).split("\n"); }