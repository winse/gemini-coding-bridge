export interface StreamingFilterResult {
  /** Clean natural-language prose safe to stream directly into the main chat UI */
  visibleProse: string;
  /** True while Gemini is currently streaming inside an unclosed ```gcb fence */
  inGcbFence: boolean;
  /** True if at least one complete ```gcb ... ``` block was stripped */
  hasCompletedFence: boolean;
}

const GCB_FENCE_OPEN_RE = /^[ \t]*```[ \t]*gcb\b[^\n]*$/i;
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/;

/**
 * Strips ```gcb ... ``` protocol fences (both complete and currently streaming unclosed fences)
 * from Gemini's raw response so the primary Workbench chat shows only clean human-readable prose.
 */
export function filterStreamingGcbFence(rawText: string): StreamingFilterResult {
  const lines = rawText.split(/\r?\n/);
  const visibleLines: string[] = [];
  let inGcbFence = false;
  let hasCompletedFence = false;

  for (const line of lines) {
    if (!inGcbFence) {
      if (GCB_FENCE_OPEN_RE.test(line)) {
        inGcbFence = true;
        continue;
      }
      // Also hide partial opening marker at the very end of stream like "```g" or "```gc"
      if (/^[ \t]*```[ \t]*g?c?$/i.test(line) && line === lines[lines.length - 1]) {
        inGcbFence = true;
        continue;
      }
      visibleLines.push(line);
    } else if (FENCE_CLOSE_RE.test(line)) {
      inGcbFence = false;
      hasCompletedFence = true;
    }
  }

  return {
    visibleProse: visibleLines.join('\n').trim(),
    inGcbFence,
    hasCompletedFence,
  };
}
