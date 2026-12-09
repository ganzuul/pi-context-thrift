/**
 * Pure Platonic core — thin re-export barrel over `./lib/platonic-*`.
 * Everything here is pure: no fs, no pi, no network. Tests run it with jiti.
 */
export * from "./lib/platonic-types.ts";
export * from "./lib/platonic-gate.ts";
export * from "./lib/platonic-render.ts";
export * from "./lib/platonic-eviction.ts";
export * from "./lib/platonic-tasks.ts";
