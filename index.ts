/**
 * Extension entry point: the platonic-representation compaction path.
 *
 * The v0.2 transcript-replay adapter was removed in v0.4.1; there is now a single
 * runtime path. `golden-core.ts` remains the pi-independent shared core.
 */

import platonic from "./platonic-context.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function contextThriftExtension(pi: ExtensionAPI): void {
  platonic(pi);
}
