/**
 * Extension entry point. A/B switch between the legacy transcript-replay semantics and
 * the platonic-representation rewrite.
 *
 *   PI_GOLDEN_MODE=legacy  -> golden-context.ts  (v0.2 semantics)
 *   anything else (default) -> platonic-context.ts (v0.3 semantics)
 *
 * Both modes share the same golden store format; the platonic mode stores extra fields
 * (facts / payloads / gate) in each checkpoint line, which the legacy loader ignores.
 */

import legacy from "./golden-context.ts";
import platonic from "./platonic-context.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function contextThriftExtension(pi: ExtensionAPI): void {
  const mode = process.env.PI_GOLDEN_MODE === "legacy" ? "legacy" : "platonic";
  if (mode === "legacy") legacy(pi);
  else platonic(pi);
}
