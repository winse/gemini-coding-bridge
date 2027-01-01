import {
  BuildPlatformFlavor,
  COMPILE_BUILD_FLAVOR,
  COMPILE_ENABLE_CHATGPT,
  COMPILE_ENABLE_GOOGLE,
  CompiledPlatformId,
  getActiveBuildFlavorSpec,
} from './build-config';

export const MAX_TURN_PAYLOAD_BYTES_DEFAULT = 160 * 1024; // 160 KiB standard web chat single-turn hard budget
export const MAX_TURN_PAYLOAD_BYTES_LONG_CONTEXT = 320 * 1024; // 320 KiB AI Studio single-turn hard budget
export const SOFT_TURN_PAYLOAD_BYTES_DEFAULT = 64 * 1024; // 64 KiB routine-turn soft budget
export const SOFT_TURN_PAYLOAD_BYTES_LONG_CONTEXT = 128 * 1024; // 128 KiB AI Studio routine-turn soft budget

export type { BuildPlatformFlavor, CompiledPlatformId };

/**
 * All known compile-time web model platforms.
 * Individual builds enable a strict subset according to `GCB_PLATFORMS` (`google` | `chatgpt` | `all`).
 */
export const ALL_SUPPORTED_PLATFORM_IDS = ['gemini', 'aistudio', 'chatgpt'] as const;

export type WebModelPlatform = CompiledPlatformId | (string & {});

export const ACTIVE_BUILD_FLAVOR: BuildPlatformFlavor = COMPILE_BUILD_FLAVOR;

export const DEFAULT_WEB_MODEL_PLATFORM: CompiledPlatformId =
  getActiveBuildFlavorSpec().defaultPlatform;

export interface PlatformCapabilities {
  /** True when GCB can programmatically inspect & switch models on the web page. */
  readonly supportsInteractiveModelPicker: boolean;
  /** Exposes a menu catalog and can verify explicit Dock selections before submission. */
  readonly supportsDockModelSelection?: boolean;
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
  readonly id: CompiledPlatformId;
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

const CHATGPT_LOCALE_PREFIX_RE = /^\/[a-z]{2}(?:-[A-Za-z]{2,4}){0,2}(?=\/|$)/;

/**
 * Strips optional locale prefix (`/zh-CN`, `/zh-Hans-CN`, etc.) and trailing slashes on ChatGPT.
 */
export function normalizeChatGptRegistryPathname(pathname: string): string {
  const cleaned = (pathname || '/').replace(/\/+$/, '') || '/';
  return cleaned.replace(CHATGPT_LOCALE_PREFIX_RE, '') || '/';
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

// ChatGPT 2026 (`codex-web`) briefly transitions a newly created thread from `/` to an optimistic
// local route such as `/c/local-chatgpt%3A<uuid>` (or decoded `/c/local-chatgpt:<uuid>`) for 1-5s
// before the server replaces it with the permanent `/c/<uuid>` route.
// It MUST remain a supported chat pathname (so the in-page Workbench never hides/flickers mid-send),
// while still deriving `conv:new` until the permanent server UUID lands.
const CHATGPT_OPTIMISTIC_LOCAL_THREAD_PATH_RE =
  /^(?:\/g\/(?!create(?:\/|$))[A-Za-z0-9_-]+)?\/c\/local(?:-[A-Za-z0-9_]+)?(?:%3A|:)[A-Za-z0-9_-]+$/i;

export function isSupportedChatGptRegistryPathname(pathname: string): boolean {
  const norm = normalizeChatGptRegistryPathname(pathname);
  if (norm === '/') return true;
  if (/^\/c\/[A-Za-z0-9_-]+$/i.test(norm)) return true;
  if (CHATGPT_OPTIMISTIC_LOCAL_THREAD_PATH_RE.test(norm)) return true;
  if (/^\/g\/(?!create(?:\/|$))[A-Za-z0-9_-]+(?:\/project|\/c\/[A-Za-z0-9_-]+)?$/i.test(norm)) {
    return true;
  }
  return false;
}

export function deriveChatGptRegistryConversationKey(pathname: string): string {
  const norm = normalizeChatGptRegistryPathname(pathname);
  if (CHATGPT_OPTIMISTIC_LOCAL_THREAD_PATH_RE.test(norm)) {
    return 'conv:new';
  }
  const match = norm.match(/^(?:\/g\/[A-Za-z0-9_-]+)?\/c\/([A-Za-z0-9_-]+)$/i);
  if (match?.[1]) {
    return `chatgpt:c:${match[1]}`;
  }
  return 'conv:new';
}

function createGeminiDescriptor(): PlatformDescriptor {
  return {
    id: 'gemini',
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
      supportsDockModelSelection: true,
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
  };
}

function createAIStudioDescriptor(): PlatformDescriptor {
  return {
    id: 'aistudio',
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
  };
}

function createChatGptDescriptor(): PlatformDescriptor {
  return {
    id: 'chatgpt',
    displayName: 'ChatGPT Web',
    shortLabel: 'ChatGPT',
    statusLabel: 'ChatGPT',
    switcherIcon: '◎',
    hostname: 'chatgpt.com',
    origin: 'https://chatgpt.com',
    matchPattern: 'https://chatgpt.com/*',
    newChatUrl: 'https://chatgpt.com/',
    dockTargetAliases: ['chatgpt', 'chatgpt-web', 'openai'],
    conversationKeyPrefixes: ['chatgpt:c:'],
    documentTitleSuffixRe: /\s*[-–—|·]\s*(?:OpenAI\s+)?ChatGPT$/i,
    capabilities: {
      supportsInteractiveModelPicker: true,
      supportsGoogleAccountIndex: false,
      supportsCloudConnectors: false,
      supportsNativeComposerTools: false,
      maxTurnPayloadBytes: MAX_TURN_PAYLOAD_BYTES_DEFAULT,
      softTurnPayloadBytes: SOFT_TURN_PAYLOAD_BYTES_DEFAULT,
    },
    normalizePathname: normalizeChatGptRegistryPathname,
    isSupportedChatPathname: isSupportedChatGptRegistryPathname,
    deriveConversationKey: deriveChatGptRegistryConversationKey,
    buildConversationUrlFromKey(conversationKey, _accountPrefix = '', allowBareIdFallback = false) {
      if (conversationKey.startsWith('chatgpt:c:')) {
        const id = conversationKey.slice('chatgpt:c:'.length);
        return id ? `https://chatgpt.com/c/${encodeURIComponent(id)}` : null;
      }
      if (allowBareIdFallback && conversationKey) {
        return `https://chatgpt.com/c/${encodeURIComponent(conversationKey)}`;
      }
      return null;
    },
    fallbackAccountKey: () => 'chatgpt-default',
    fallbackAccountLabel: () => 'ChatGPT 网页账号',
  };
}

const activeDescriptors: PlatformDescriptor[] = [];
if (COMPILE_ENABLE_GOOGLE) {
  activeDescriptors.push(createGeminiDescriptor(), createAIStudioDescriptor());
}
if (COMPILE_ENABLE_CHATGPT) {
  activeDescriptors.push(createChatGptDescriptor());
}

const descriptorById = new Map<string, PlatformDescriptor>();
const descriptorByHostname = new Map<string, PlatformDescriptor>();
const descriptorByAlias = new Map<string, PlatformDescriptor>();

for (const desc of activeDescriptors) {
  descriptorById.set(desc.id, desc);
  descriptorByHostname.set(desc.hostname.toLowerCase(), desc);
  descriptorByAlias.set(desc.id.toLowerCase(), desc);
  for (const alias of desc.dockTargetAliases) {
    descriptorByAlias.set(alias.toLowerCase(), desc);
  }
}

export function listPlatformDescriptors(): readonly PlatformDescriptor[] {
  return activeDescriptors;
}

export function listRegisteredPlatformIds(): CompiledPlatformId[] {
  return activeDescriptors.map((d) => d.id);
}

export function getPlatformDescriptor(platform: WebModelPlatform): PlatformDescriptor {
  return (
    descriptorById.get(platform) ??
    descriptorById.get(DEFAULT_WEB_MODEL_PLATFORM) ??
    activeDescriptors[0]!
  );
}

export function isRegisteredPlatformId(raw: unknown): raw is CompiledPlatformId {
  return typeof raw === 'string' && descriptorById.has(raw);
}

export function isValidPlatformKeyFormat(raw: unknown): raw is WebModelPlatform {
  return typeof raw === 'string' && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(raw);
}

export function normalizePlatformId(
  raw: unknown,
  fallback: WebModelPlatform = DEFAULT_WEB_MODEL_PLATFORM,
): CompiledPlatformId {
  if (isRegisteredPlatformId(raw)) {
    return raw;
  }
  return isRegisteredPlatformId(fallback) ? fallback : DEFAULT_WEB_MODEL_PLATFORM;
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
): CompiledPlatformId | null {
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

export function detectPlatformFromConversationKey(
  conversationKey: string | undefined,
  fallback: WebModelPlatform = DEFAULT_WEB_MODEL_PLATFORM,
): CompiledPlatformId {
  const safeFallback = normalizePlatformId(fallback, DEFAULT_WEB_MODEL_PLATFORM);
  if (!conversationKey || conversationKey === 'conv:new') return safeFallback;
  for (const desc of activeDescriptors) {
    for (const prefix of desc.conversationKeyPrefixes) {
      if (conversationKey.startsWith(prefix)) {
        return desc.id;
      }
    }
    if (conversationKey.startsWith(`${desc.id}:`)) {
      return desc.id;
    }
  }
  return safeFallback;
}

export function resolvePlatformFromAlias(
  rawAlias: string | undefined,
  fallback: WebModelPlatform = DEFAULT_WEB_MODEL_PLATFORM,
): CompiledPlatformId {
  const safeFallback = normalizePlatformId(fallback, DEFAULT_WEB_MODEL_PLATFORM);
  const norm = (rawAlias ?? '').trim().toLowerCase();
  if (!norm || norm === 'auto') return safeFallback;
  return descriptorByAlias.get(norm)?.id ?? safeFallback;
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
