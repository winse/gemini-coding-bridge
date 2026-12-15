import {
  LOADED_PLUGINS_STORAGE_KEY,
  parseValidPluginSpecs,
  RESERVED_BUILTIN_PLATFORM_IDS,
  WebPlatformPluginSpec,
} from '../plugin/schema';

export const MAX_TURN_PAYLOAD_BYTES_DEFAULT = 160 * 1024; // 160 KiB standard web chat single-turn hard budget
export const MAX_TURN_PAYLOAD_BYTES_LONG_CONTEXT = 320 * 1024; // 320 KiB AI Studio single-turn hard budget
export const SOFT_TURN_PAYLOAD_BYTES_DEFAULT = 64 * 1024; // 64 KiB routine-turn soft budget
export const SOFT_TURN_PAYLOAD_BYTES_LONG_CONTEXT = 128 * 1024; // 128 KiB AI Studio routine-turn soft budget

/**
 * Built-in first-class platforms shipped in core (`gemini` & `aistudio` ONLY).
 * Additional platforms (such as `chatgpt`) are loaded dynamically as Lite Plugins.
 */
export const BUILTIN_PLATFORM_IDS = ['gemini', 'aistudio'] as const;

export type BuiltinWebModelPlatform = (typeof BUILTIN_PLATFORM_IDS)[number];

/**
 * Open platform identifier union preserving strict autocomplete for built-ins (`'gemini' | 'aistudio'`)
 * while allowing dynamically loaded plugin IDs (such as `'chatgpt'`).
 */
export type WebModelPlatform = BuiltinWebModelPlatform | (string & {});

export const DEFAULT_WEB_MODEL_PLATFORM: BuiltinWebModelPlatform = 'gemini';

/**
 * Explicit HTTPS origins pre-declared in MV3 `optional_host_permissions` (never `<all_urls>`)
 * so users can activate official/custom plugins on demand without install-time permission creep.
 */
export const OPTIONAL_PLUGIN_MATCH_PATTERNS = [
  'https://chatgpt.com/*',
  'https://claude.ai/*',
  'https://chat.deepseek.com/*',
] as const;

export interface PlatformCapabilities {
  /** True when GCB can programmatically inspect & switch models on the web page. */
  readonly supportsInteractiveModelPicker: boolean;
  /** True when URLs support Google `/u/<n>/` multi-account index prefixes. */
  readonly supportsGoogleAccountIndex: boolean;
  /** True when native `@` cloud extension connectors (e.g. `@Google Workspace`) exist on the page. */
  readonly supportsCloudConnectors: boolean;
  /** True when GCB exposes native composer tool toggles (Deep Research / Canvas / Veo). */
  readonly supportsNativeComposerTools: boolean;
  /** Single-turn hard payload byte budget before forced truncation/spillover. */
  readonly maxTurnPayloadBytes: number;
  /** Routine-turn soft payload byte budget before compacting/attachment fallback. */
  readonly softTurnPayloadBytes: number;
}

export interface PlatformDescriptor {
  readonly id: WebModelPlatform;
  readonly isPlugin: boolean;
  readonly pluginSpec?: WebPlatformPluginSpec;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly statusLabel: string;
  readonly switcherIcon: string;
  readonly hostname: string;
  readonly origin: string;
  readonly matchPattern: string;
  readonly newChatUrl: string;
  readonly dockTargetAliases: readonly string[];
  readonly conversationKeyPrefixes: readonly string[];
  readonly documentTitleSuffixRe: RegExp;
  readonly capabilities: PlatformCapabilities;
  normalizePathname(pathname: string): string;
  isSupportedChatPathname(pathname: string): boolean;
  deriveConversationKey(pathname: string, search?: string): string;
  buildConversationUrlFromKey(
    conversationKey: string,
    accountPrefix?: string,
    allowBareIdFallback?: boolean,
  ): string | null;
  fallbackAccountKey(accountIndex: number): string;
  fallbackAccountLabel(accountIndex: number): string;
}

/**
 * Strips Google `/u/<n>` account prefix and trailing slashes.
 */
export function normalizeGoogleAccountPathname(pathname: string): string {
  const withoutAccount = (pathname || '/').replace(/^\/u\/\d+(?=\/|$)/, '') || '/';
  const cleaned = withoutAccount.replace(/\/+$/, '');
  return cleaned || '/';
}

export function normalizeStandardPathname(pathname: string): string {
  const cleaned = (pathname || '/').replace(/\/+$/, '');
  return cleaned || '/';
}

export function isSupportedGeminiChatPathname(pathname: string): boolean {
  const norm = normalizeGoogleAccountPathname(pathname);
  if (norm === '/' || norm === '/app' || norm.startsWith('/app/')) {
    return true;
  }
  if (/^\/gem\/(?!create(?:\/|$)|edit(?:\/|$))[^/]+(?:\/[^/]+)?$/i.test(norm)) {
    return true;
  }
  return false;
}

export function deriveGeminiConversationKey(pathname: string, search = ''): string {
  const norm = normalizeGoogleAccountPathname(pathname);
  const appMatch = norm.match(/\/app\/([A-Za-z0-9_-]+)/);
  if (appMatch?.[1]) {
    return `conv:${appMatch[1]}`;
  }
  const gemMatch = norm.match(/\/gem\/[^/]+\/([A-Za-z0-9_-]+)/);
  if (gemMatch?.[1]) {
    return `conv:${gemMatch[1]}`;
  }
  if (search) {
    const params = new URLSearchParams(search);
    const queryConv = params.get('chat') || params.get('c');
    if (queryConv) {
      return `conv:${queryConv}`;
    }
  }
  return 'conv:new';
}

const NEW_AISTUDIO_ROUTES = new Set<string>([
  '/',
  '/app',
  '/prompts',
  '/app/prompts',
  '/prompts/new',
  '/prompts/new_chat',
  '/app/prompts/new',
  '/app/prompts/new_chat',
  '/apps',
  '/app/apps',
]);

export function isSupportedAIStudioChatPathname(pathname: string): boolean {
  const norm = normalizeGoogleAccountPathname(pathname);
  return (
    norm === '/' ||
    norm === '/app' ||
    norm === '/prompts' ||
    norm.startsWith('/prompts/') ||
    norm === '/app/prompts' ||
    norm.startsWith('/app/prompts/') ||
    norm === '/apps' ||
    norm.startsWith('/apps/') ||
    norm === '/app/apps' ||
    norm.startsWith('/app/apps/')
  );
}

export function deriveAIStudioConversationKey(pathname: string, search = ''): string {
  const norm = normalizeGoogleAccountPathname(pathname);
  if (NEW_AISTUDIO_ROUTES.has(norm)) {
    return 'conv:new';
  }

  const promptMatch = norm.match(/^(?:\/app)?\/prompts\/([A-Za-z0-9_-]+)/);
  if (
    promptMatch?.[1] &&
    promptMatch[1] !== 'new' &&
    promptMatch[1] !== 'new_chat' &&
    promptMatch[1] !== 'create'
  ) {
    return `aistudio:prompt:${promptMatch[1]}`;
  }

  const appMatch = norm.match(/^(?:\/app)?\/apps\/([A-Za-z0-9_-]+)/);
  if (
    appMatch?.[1] &&
    appMatch[1] !== 'new' &&
    appMatch[1] !== 'create' &&
    appMatch[1] !== 'bundled'
  ) {
    return `aistudio:app:${appMatch[1]}`;
  }

  if (search) {
    const params = new URLSearchParams(search);
    const qPrompt = params.get('prompt') || params.get('id');
    if (qPrompt && qPrompt !== 'new_chat') {
      return `aistudio:prompt:${qPrompt}`;
    }
    const stateParam = params.get('state');
    if (stateParam && stateParam !== 'new_chat') {
      return `aistudio:state:${stateParam.slice(0, 48)}`;
    }
  }

  return 'conv:new';
}

const BUILTIN_DESCRIPTOR_TABLE: Record<BuiltinWebModelPlatform, PlatformDescriptor> = {
  gemini: {
    id: 'gemini',
    isPlugin: false,
    displayName: 'Gemini Web',
    shortLabel: 'Gemini',
    statusLabel: 'Gemini',
    switcherIcon: '✦',
    hostname: 'gemini.google.com',
    origin: 'https://gemini.google.com',
    matchPattern: 'https://gemini.google.com/*',
    newChatUrl: 'https://gemini.google.com/app',
    dockTargetAliases: ['gemini', 'gemini-web'],
    conversationKeyPrefixes: ['conv:gem:', 'conv:'],
    documentTitleSuffixRe: /\s*[-–—|·]\s*(?:Google\s+)?Gemini$/i,
    capabilities: {
      supportsInteractiveModelPicker: true,
      supportsGoogleAccountIndex: true,
      supportsCloudConnectors: true,
      supportsNativeComposerTools: true,
      maxTurnPayloadBytes: MAX_TURN_PAYLOAD_BYTES_DEFAULT,
      softTurnPayloadBytes: SOFT_TURN_PAYLOAD_BYTES_DEFAULT,
    },
    normalizePathname: normalizeGoogleAccountPathname,
    isSupportedChatPathname: isSupportedGeminiChatPathname,
    deriveConversationKey: deriveGeminiConversationKey,
    buildConversationUrlFromKey(conversationKey, accountPrefix = '', allowBareIdFallback = false) {
      if (conversationKey.startsWith('conv:')) {
        const rest = conversationKey.slice('conv:'.length);
        if (!rest || rest === 'new') return null;
        if (rest.startsWith('gem:')) {
          const parts = rest.slice('gem:'.length).split(':');
          if (parts.length >= 2 && parts[0] && parts[1]) {
            return `https://gemini.google.com${accountPrefix}/gem/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
          }
        }
        return `https://gemini.google.com${accountPrefix}/app/${encodeURIComponent(rest)}`;
      }
      if (allowBareIdFallback && conversationKey) {
        return `https://gemini.google.com${accountPrefix}/app/${encodeURIComponent(conversationKey)}`;
      }
      return null;
    },
    fallbackAccountKey: (idx) => `google-u${idx}`,
    fallbackAccountLabel: (idx) => `Google 账号 #${idx}（未识别邮箱）`,
  },

  aistudio: {
    id: 'aistudio',
    isPlugin: false,
    displayName: 'Google AI Studio',
    shortLabel: 'AI Studio',
    statusLabel: 'Google AI Studio',
    switcherIcon: '◈',
    hostname: 'aistudio.google.com',
    origin: 'https://aistudio.google.com',
    matchPattern: 'https://aistudio.google.com/*',
    newChatUrl: 'https://aistudio.google.com/prompts/new_chat',
    dockTargetAliases: ['aistudio', 'ai-studio', 'google-ai-studio'],
    conversationKeyPrefixes: ['aistudio:prompt:', 'aistudio:app:', 'aistudio:state:'],
    documentTitleSuffixRe: /\s*[-–—|·]\s*(?:Google\s+)?AI\s+Studio$/i,
    capabilities: {
      supportsInteractiveModelPicker: false,
      supportsGoogleAccountIndex: true,
      supportsCloudConnectors: false,
      supportsNativeComposerTools: false,
      maxTurnPayloadBytes: MAX_TURN_PAYLOAD_BYTES_LONG_CONTEXT,
      softTurnPayloadBytes: SOFT_TURN_PAYLOAD_BYTES_LONG_CONTEXT,
    },
    normalizePathname: normalizeGoogleAccountPathname,
    isSupportedChatPathname: isSupportedAIStudioChatPathname,
    deriveConversationKey: deriveAIStudioConversationKey,
    buildConversationUrlFromKey(conversationKey, accountPrefix = '', allowBareIdFallback = false) {
      if (conversationKey.startsWith('aistudio:prompt:')) {
        const id = conversationKey.slice('aistudio:prompt:'.length);
        return id
          ? `https://aistudio.google.com${accountPrefix}/prompts/${encodeURIComponent(id)}`
          : null;
      }
      if (conversationKey.startsWith('aistudio:app:')) {
        const id = conversationKey.slice('aistudio:app:'.length);
        return id
          ? `https://aistudio.google.com${accountPrefix}/apps/${encodeURIComponent(id)}`
          : null;
      }
      if (allowBareIdFallback) {
        return 'https://aistudio.google.com';
      }
      return null;
    },
    fallbackAccountKey: (idx) => `google-u${idx}`,
    fallbackAccountLabel: (idx) => `Google 账号 #${idx}（未识别邮箱）`,
  },
};

export function createDescriptorFromPluginSpec(spec: WebPlatformPluginSpec): PlatformDescriptor {
  const allowedRegexes = spec.allowedPathPatterns.map((p) => new RegExp(p, 'i'));
  const convKeyRe = new RegExp(spec.conversationKeyRegex, 'i');
  const titleSuffixRe = spec.documentTitleSuffixRegex
    ? new RegExp(spec.documentTitleSuffixRegex, 'i')
    : new RegExp(`\\s*[-–—|·]\\s*${spec.shortLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const hasModelPicker = (spec.dom.modelTriggerSelectors?.length ?? 0) > 0;
  const originClean = spec.origin.replace(/\/+$/, '');
  const hostnameClean = spec.hostname.toLowerCase();

  return {
    id: spec.id,
    isPlugin: true,
    pluginSpec: spec,
    displayName: spec.displayName,
    shortLabel: spec.shortLabel,
    statusLabel: spec.statusLabel ?? spec.shortLabel,
    switcherIcon: spec.switcherIcon ?? '◎',
    hostname: hostnameClean,
    origin: originClean,
    matchPattern: spec.matchPattern,
    newChatUrl: spec.newChatUrl,
    dockTargetAliases: Array.from(
      new Set([
        spec.id,
        ...(spec.mcpTarget ? [spec.mcpTarget] : []),
        ...spec.dockTargetAliases,
      ]),
    ),
    conversationKeyPrefixes: [spec.conversationKeyPrefix],
    documentTitleSuffixRe: titleSuffixRe,
    // Lite Plugin capability boundary: plugins NEVER unlock complex built-in exclusives!
    capabilities: {
      supportsInteractiveModelPicker: hasModelPicker,
      supportsGoogleAccountIndex: false,
      supportsCloudConnectors: false,
      supportsNativeComposerTools: false,
      maxTurnPayloadBytes: spec.maxTurnPayloadBytes,
      softTurnPayloadBytes: spec.softTurnPayloadBytes,
    },
    normalizePathname: normalizeStandardPathname,
    isSupportedChatPathname(pathname: string): boolean {
      const norm = normalizeStandardPathname(pathname);
      return allowedRegexes.some((re) => re.test(norm));
    },
    deriveConversationKey(pathname: string): string {
      const norm = normalizeStandardPathname(pathname);
      const match = norm.match(convKeyRe);
      if (match?.[1]) {
        return `${spec.conversationKeyPrefix}${match[1]}`;
      }
      return 'conv:new';
    },
    buildConversationUrlFromKey(conversationKey, _accountPrefix = '', allowBareIdFallback = false) {
      if (conversationKey.startsWith(spec.conversationKeyPrefix)) {
        const id = conversationKey.slice(spec.conversationKeyPrefix.length);
        return id
          ? spec.conversationUrlTemplate.replace('{id}', encodeURIComponent(id))
          : null;
      }
      if (allowBareIdFallback && conversationKey) {
        return spec.conversationUrlTemplate.replace('{id}', encodeURIComponent(conversationKey));
      }
      return null;
    },
    fallbackAccountKey: () => `${spec.id}-default`,
    fallbackAccountLabel: () => `${spec.shortLabel} 账号（未识别邮箱）`,
  };
}

const BUILTIN_DESCRIPTORS: readonly PlatformDescriptor[] = BUILTIN_PLATFORM_IDS.map(
  (id) => BUILTIN_DESCRIPTOR_TABLE[id],
);

let loadedPluginSpecs: WebPlatformPluginSpec[] = [];
let activeDescriptors: PlatformDescriptor[] = [...BUILTIN_DESCRIPTORS];
const descriptorById = new Map<string, PlatformDescriptor>();
const descriptorByHostname = new Map<string, PlatformDescriptor>();
const descriptorByAlias = new Map<string, PlatformDescriptor>();
const registryListeners = new Set<() => void>();

function rebuildLookupTables(): void {
  descriptorById.clear();
  descriptorByHostname.clear();
  descriptorByAlias.clear();

  const nextList: PlatformDescriptor[] = [...BUILTIN_DESCRIPTORS];
  for (const desc of BUILTIN_DESCRIPTORS) {
    descriptorById.set(desc.id, desc);
    descriptorByHostname.set(desc.hostname, desc);
    descriptorByAlias.set(desc.id, desc);
    for (const alias of desc.dockTargetAliases) {
      descriptorByAlias.set(alias.toLowerCase(), desc);
    }
  }

  for (const spec of loadedPluginSpecs) {
    if (
      RESERVED_BUILTIN_PLATFORM_IDS.has(spec.id.toLowerCase()) ||
      descriptorById.has(spec.id) ||
      descriptorByHostname.has(spec.hostname.toLowerCase())
    ) {
      continue;
    }
    const pluginDesc = createDescriptorFromPluginSpec(spec);
    nextList.push(pluginDesc);
    descriptorById.set(pluginDesc.id, pluginDesc);
    descriptorByHostname.set(pluginDesc.hostname, pluginDesc);
    descriptorByAlias.set(pluginDesc.id.toLowerCase(), pluginDesc);
    for (const alias of pluginDesc.dockTargetAliases) {
      const lower = alias.toLowerCase();
      if (!descriptorByAlias.has(lower)) {
        descriptorByAlias.set(lower, pluginDesc);
      }
    }
  }

  activeDescriptors = nextList;
}

rebuildLookupTables();

export function registerPluginPlatforms(specs: readonly WebPlatformPluginSpec[]): void {
  const valid = parseValidPluginSpecs(specs);
  const prevSig = loadedPluginSpecs.map((s) => `${s.id}@${s.version}:${s.hostname}`).join('|');
  const nextSig = valid.map((s) => `${s.id}@${s.version}:${s.hostname}`).join('|');
  loadedPluginSpecs = valid;
  rebuildLookupTables();
  if (prevSig !== nextSig) {
    for (const fn of registryListeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors
      }
    }
  }
}

export function clearPluginPlatforms(): void {
  registerPluginPlatforms([]);
}

export function listLoadedPluginSpecs(): readonly WebPlatformPluginSpec[] {
  return loadedPluginSpecs;
}

export function subscribePlatformRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

let storageSyncInstalled = false;

/**
 * Hydrates active plugin specifications from `chrome.storage.local` and keeps the in-memory
 * `PlatformRegistry` synchronized across Background, Workbench, Setup, SidePanel, and Content Scripts.
 */
export async function hydratePluginRegistryFromStorage(): Promise<readonly WebPlatformPluginSpec[]> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return loadedPluginSpecs;
  }
  if (!storageSyncInstalled && chrome.storage.onChanged) {
    storageSyncInstalled = true;
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !(LOADED_PLUGINS_STORAGE_KEY in changes)) return;
        const rawNext = changes[LOADED_PLUGINS_STORAGE_KEY]?.newValue;
        registerPluginPlatforms(parseValidPluginSpecs(rawNext));
      });
    } catch {
      // Ignore invalidated extension context
    }
  }
  try {
    const data = await chrome.storage.local.get(LOADED_PLUGINS_STORAGE_KEY);
    const rawStored = data?.[LOADED_PLUGINS_STORAGE_KEY];
    if (Array.isArray(rawStored)) {
      registerPluginPlatforms(parseValidPluginSpecs(rawStored));
    }
  } catch {
    // Ignore storage read errors in restricted contexts
  }
  return loadedPluginSpecs;
}

export function listBuiltinPlatformDescriptors(): readonly PlatformDescriptor[] {
  return BUILTIN_DESCRIPTORS;
}

export function listBuiltinPlatformMatchPatterns(): string[] {
  return BUILTIN_DESCRIPTORS.map((d) => d.matchPattern);
}

export function listAllWebAccessibleMatchPatterns(): string[] {
  return Array.from(
    new Set([...listBuiltinPlatformMatchPatterns(), ...OPTIONAL_PLUGIN_MATCH_PATTERNS]),
  );
}

export function listPlatformDescriptors(): readonly PlatformDescriptor[] {
  return activeDescriptors;
}

export function listRegisteredPlatformIds(): WebModelPlatform[] {
  return activeDescriptors.map((d) => d.id);
}

export function getPlatformDescriptor(platform: WebModelPlatform): PlatformDescriptor {
  return descriptorById.get(platform) ?? BUILTIN_DESCRIPTOR_TABLE[DEFAULT_WEB_MODEL_PLATFORM];
}

export function isBuiltinPlatformId(raw: unknown): raw is BuiltinWebModelPlatform {
  return raw === 'gemini' || raw === 'aistudio';
}

export function isRegisteredPlatformId(raw: unknown): raw is WebModelPlatform {
  return typeof raw === 'string' && descriptorById.has(raw);
}

export function isValidPlatformKeyFormat(raw: unknown): raw is WebModelPlatform {
  return typeof raw === 'string' && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(raw);
}

export function normalizePlatformId(
  raw: unknown,
  fallback: WebModelPlatform = DEFAULT_WEB_MODEL_PLATFORM,
): WebModelPlatform {
  return isRegisteredPlatformId(raw) ? raw : fallback;
}

export function listPlatformMatchPatterns(): string[] {
  return activeDescriptors.map((d) => d.matchPattern);
}

export function listPlatformHostnames(): string[] {
  return activeDescriptors.map((d) => d.hostname);
}

export function findPlatformByHostname(hostname: string | undefined): PlatformDescriptor | null {
  if (!hostname) return null;
  return descriptorByHostname.get(hostname.toLowerCase()) ?? null;
}

export function findPlatformByUrl(rawUrl: string | undefined): PlatformDescriptor | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return findPlatformByHostname(parsed.hostname);
  } catch {
    return null;
  }
}

export function isSupportedPlatformUrl(
  platform: WebModelPlatform,
  rawUrl: string | undefined,
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const desc = descriptorById.get(platform);
    if (!desc) return false;
    return parsed.hostname === desc.hostname && desc.isSupportedChatPathname(parsed.pathname);
  } catch {
    return false;
  }
}

export function detectPlatformFromSupportedUrl(
  rawUrl: string | undefined,
): WebModelPlatform | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const desc = findPlatformByHostname(parsed.hostname);
    if (!desc) return null;
    return desc.isSupportedChatPathname(parsed.pathname) ? desc.id : null;
  } catch {
    return null;
  }
}

export function resolvePlatformFromAlias(
  rawAlias: string | undefined,
  fallback: WebModelPlatform = DEFAULT_WEB_MODEL_PLATFORM,
): WebModelPlatform {
  const norm = (rawAlias ?? '').trim().toLowerCase();
  if (!norm || norm === 'auto') return fallback;
  return descriptorByAlias.get(norm)?.id ?? fallback;
}

export function formatPlatformConversationShortId(
  conversationKey: string,
  newChatLabel = '新会话',
): string {
  if (!conversationKey || conversationKey === 'conv:new') {
    return newChatLabel;
  }
  for (const desc of activeDescriptors) {
    for (const prefix of desc.conversationKeyPrefixes) {
      if (conversationKey.startsWith(prefix)) {
        const rest = conversationKey.slice(prefix.length);
        const lastSegment = rest.includes(':') ? rest.split(':').pop() ?? rest : rest;
        return lastSegment.slice(0, 8);
      }
    }
  }
  // Generic fallback for unloaded plugin history keys (e.g. `chatgpt:c:67f1a2b3` -> `67f1a2b3`)
  if (conversationKey.includes(':')) {
    const tail = conversationKey.split(':').pop() ?? conversationKey;
    return tail.slice(0, 8);
  }
  return conversationKey.slice(0, 8);
}

export function extractGoogleAccountUrlPrefix(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(/^(\/u\/\d+)(?=\/|$)/);
    return match?.[1] ?? '';
  } catch {
    return '';
  }
}

export function buildPlatformBoundConversationUrl(
  platform: WebModelPlatform,
  binding: { conversationKey: string; route?: string },
  currentTabUrl?: string,
): string | null {
  const key = binding.conversationKey;
  if (!key || key === 'conv:new') {
    return null;
  }
  const desc = descriptorById.get(platform);
  if (!desc) return null;
  if (binding.route && binding.route.startsWith('/')) {
    try {
      const candidate = new URL(binding.route, desc.origin);
      if (
        candidate.origin === desc.origin &&
        desc.deriveConversationKey(candidate.pathname, candidate.search) === key
      ) {
        return candidate.toString();
      }
    } catch {
      // Fall through to key-based synthesis
    }
  }
  const accountPrefix = desc.capabilities.supportsGoogleAccountIndex
    ? extractGoogleAccountUrlPrefix(currentTabUrl)
    : '';
  return desc.buildConversationUrlFromKey(key, accountPrefix, false);
}

export function buildPlatformConversationShareUrl(
  platform: WebModelPlatform,
  conversationKey: string,
  route?: string,
): string {
  const desc = getPlatformDescriptor(platform);
  if (route && route.startsWith('/')) {
    try {
      const u = new URL(route, desc.origin);
      if (u.origin === desc.origin) return u.toString();
    } catch {
      // Fall through
    }
  }
  if (!conversationKey || conversationKey === 'conv:new') {
    return desc.newChatUrl;
  }
  return desc.buildConversationUrlFromKey(conversationKey, '', true) ?? desc.newChatUrl;
}
