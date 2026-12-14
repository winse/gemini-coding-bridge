import {
  ChatMessage,
  SubagentSummaryRecord,
  ToolCallCardItem,
} from '../storage/indexeddb';

export interface KeyedNodeEntry {
  el: HTMLElement;
  sig: string;
  childCache?: Map<string, KeyedNodeEntry>;
}

export interface KeyedChildDescriptor {
  key: string;
  sig: string;
  build: (prev?: KeyedNodeEntry) => HTMLElement | null;
  /** Optional incremental updater run whenever the entry is kept or newly built. Returns true if inner DOM mutated. */
  patchInPlace?: (entry: KeyedNodeEntry) => boolean;
}

/**
 * Dual-seed 32-bit FNV-1a / mix string hash (64-bit effective fingerprint + length)
 * with zero intermediate string allocations. Fast enough to hash 100KB of chat text in <0.2ms.
 */
export function hashStringFast(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  const len = input.length;
  for (let i = 0; i < len; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function hashToolItem(item: ToolCallCardItem): string {
  const parts = [
    item.id,
    item.logId ?? '',
    item.toolName,
    item.status,
    item.durationMs ?? '',
    item.exitCode ?? '',
    item.addedLines ?? '',
    item.removedLines ?? '',
    item.compactionLabel ?? '',
    item.commandLine ? hashStringFast(item.commandLine) : '',
    item.targetPaths ? item.targetPaths.join('\u001f') : '',
    hashStringFast(item.summary),
  ];
  return parts.join('|');
}

export function hashSubagentForStream(sub: SubagentSummaryRecord): string {
  return [
    sub.subagentId,
    sub.role,
    sub.status,
    sub.round,
    sub.maxRounds,
    sub.isolation,
    sub.worktreeApplied ? 1 : 0,
    sub.worktreeDiscarded ? 1 : 0,
    sub.startedAtMs,
    sub.finishedAtMs ?? '',
    sub.modifiedFiles.length,
    sub.title,
    sub.currentActivity ? hashStringFast(sub.currentActivity) : '',
    sub.summary ? hashStringFast(sub.summary) : '',
    sub.errorMessage ? hashStringFast(sub.errorMessage) : '',
  ].join('|');
}

export function hashChatMessage(
  msg: ChatMessage,
  subagentsById?: ReadonlyMap<string, SubagentSummaryRecord>,
): string {
  const tokens: string[] = [
    msg.id,
    msg.role,
    String(msg.round),
    String(msg.timestampMs),
    msg.isDriftRecoveryProse ? '1' : '0',
    msg.domMessageKey ?? '',
  ];
  for (let i = 0; i < msg.parts.length; i += 1) {
    const p = msg.parts[i]!;
    if (p.kind === 'text') {
      tokens.push(`t:${hashStringFast(p.text)}`);
    } else if (p.kind === 'steering') {
      tokens.push(`s:${hashStringFast(p.text)}`);
    } else if (p.kind === 'tool_card') {
      tokens.push(`c:${hashToolItem(p.item)}`);
    } else if (p.kind === 'tool_chain') {
      const itemsHash = p.items.map(hashToolItem).join(';');
      tokens.push(`ch:${hashStringFast(itemsHash)}`);
    } else if (p.kind === 'subagent_group') {
      const subBits = p.subagentIds
        .map((id) => {
          const rec = subagentsById?.get(id);
          return rec ? hashSubagentForStream(rec) : id;
        })
        .join(';');
      tokens.push(`sg:${p.mode}:${hashStringFast(subBits)}`);
    } else if (p.kind === 'walkthrough') {
      tokens.push(
        `w:${p.testStatus}:${p.rounds}:${p.modifiedFiles.join('\u001f')}:${hashStringFast(p.summary)}`,
      );
    } else if (p.kind === 'model_switch') {
      tokens.push(`ms:${hashStringFast(p.fromModel)}:${hashStringFast(p.toModel)}`);
    }
  }
  return hashStringFast(tokens.join('\u001e'));
}

/**
 * Reconciles a container's direct children against an ordered list of keyed descriptors,
 * preserving unchanged DOM subtrees in place so scroll position, text selection,
 * injected child widgets, and browser paint caches remain undisturbed.
 */
export function reconcileKeyedChildren(
  parent: HTMLElement,
  items: readonly KeyedChildDescriptor[],
  cache: Map<string, KeyedNodeEntry>,
): boolean {
  let mutated = false;
  const activeKeys = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    activeKeys.add(items[i]!.key);
  }

  for (const [key, entry] of Array.from(cache.entries())) {
    if (!activeKeys.has(key)) {
      if (entry.el.parentNode === parent) {
        parent.removeChild(entry.el);
        mutated = true;
      }
      cache.delete(key);
    }
  }

  let cursor = 0;
  for (let i = 0; i < items.length; i += 1) {
    const desc = items[i]!;
    const prev = cache.get(desc.key);
    let node: HTMLElement | null = null;

    if (prev && prev.sig === desc.sig) {
      node = prev.el;
      if (desc.patchInPlace && desc.patchInPlace(prev)) {
        mutated = true;
      }
    } else {
      node = desc.build(prev);
      if (!node) {
        if (prev && prev.el.parentNode === parent) {
          parent.removeChild(prev.el);
          mutated = true;
        }
        cache.delete(desc.key);
        continue;
      }
      const nextEntry: KeyedNodeEntry = {
        el: node,
        sig: desc.sig,
        childCache: prev && prev.el === node ? prev.childCache : new Map<string, KeyedNodeEntry>(),
      };
      if (desc.patchInPlace && desc.patchInPlace(nextEntry)) {
        mutated = true;
      }
      if (prev && prev.el !== node && prev.el.parentNode === parent) {
        parent.replaceChild(node, prev.el);
        mutated = true;
      }
      cache.set(desc.key, nextEntry);
    }

    const currentAtCursor = parent.childNodes[cursor] ?? null;
    if (currentAtCursor !== node) {
      parent.insertBefore(node, currentAtCursor);
      mutated = true;
    }
    cursor += 1;
  }

  while (parent.childNodes.length > cursor) {
    parent.removeChild(parent.lastChild!);
    mutated = true;
  }

  return mutated;
}
