export type BuildPlatformFlavor = 'google' | 'chatgpt' | 'all';

export type CompiledPlatformId = 'gemini' | 'aistudio' | 'chatgpt';

export interface BuildFlavorSpec {
  readonly flavor: BuildPlatformFlavor;
  readonly enableGoogle: boolean;
  readonly enableChatGpt: boolean;
  readonly platformIds: readonly CompiledPlatformId[];
  readonly defaultPlatform: CompiledPlatformId;
  readonly extensionName: string;
  readonly description: string;
  readonly matchPatterns: readonly string[];
}

export const GOOGLE_MATCH_PATTERNS: readonly string[] = [
  'https://gemini.google.com/*',
  'https://aistudio.google.com/*',
];

export const CHATGPT_MATCH_PATTERNS: readonly string[] = ['https://chatgpt.com/*'];

declare const __GCB_BUILD_FLAVOR__: BuildPlatformFlavor | undefined;
declare const __GCB_ENABLE_GOOGLE__: boolean | undefined;
declare const __GCB_ENABLE_CHATGPT__: boolean | undefined;

export function parseBuildPlatformFlavor(
  raw: string | undefined,
  fallback: BuildPlatformFlavor = 'google',
): BuildPlatformFlavor {
  const norm = (raw ?? '').trim().toLowerCase();
  if (!norm) return fallback;
  if (norm === 'chatgpt' || norm === 'openai' || norm === 'chatgpt-only') {
    return 'chatgpt';
  }
  if (
    norm === 'all' ||
    norm === 'full' ||
    norm === 'google+chatgpt' ||
    norm === 'gemini+aistudio+chatgpt'
  ) {
    return 'all';
  }
  if (norm === 'google' || norm === 'gemini+aistudio' || norm === 'gemini') {
    return 'google';
  }
  return fallback;
}

export function getBuildFlavorSpec(flavor: BuildPlatformFlavor): BuildFlavorSpec {
  switch (flavor) {
    case 'chatgpt':
      return {
        flavor: 'chatgpt',
        enableGoogle: false,
        enableChatGpt: true,
        platformIds: ['chatgpt'],
        defaultPlatform: 'chatgpt',
        extensionName: 'Gemini Coding Bridge (ChatGPT)',
        description: 'Local coding workbench for ChatGPT Web via Rust Native Host',
        matchPatterns: CHATGPT_MATCH_PATTERNS,
      };
    case 'all':
      return {
        flavor: 'all',
        enableGoogle: true,
        enableChatGpt: true,
        platformIds: ['gemini', 'aistudio', 'chatgpt'],
        defaultPlatform: 'gemini',
        extensionName: 'Gemini Coding Bridge (All)',
        description:
          'Local coding workbench for Gemini Web, Google AI Studio & ChatGPT Web via Rust Native Host',
        matchPatterns: [...GOOGLE_MATCH_PATTERNS, ...CHATGPT_MATCH_PATTERNS],
      };
    case 'google':
    default:
      return {
        flavor: 'google',
        enableGoogle: true,
        enableChatGpt: false,
        platformIds: ['gemini', 'aistudio'],
        defaultPlatform: 'gemini',
        extensionName: 'Gemini Coding Bridge',
        description:
          'Local coding workbench for Gemini Web & Google AI Studio via Rust Native Host',
        matchPatterns: GOOGLE_MATCH_PATTERNS,
      };
  }
}

function resolveEnvFallbackFlavor(): BuildPlatformFlavor {
  const env =
    typeof process !== 'undefined' && process && typeof process.env === 'object'
      ? process.env
      : undefined;
  const raw = env?.GCB_PLATFORMS ?? env?.GCB_FLAVOR;
  if (raw && raw.trim()) {
    return parseBuildPlatformFlavor(raw, 'google');
  }
  // In Vitest unit tests, default to 'all' so every platform adapter & registry test runs seamlessly.
  if (env?.VITEST) {
    return 'all';
  }
  return 'google';
}

export const COMPILE_BUILD_FLAVOR: BuildPlatformFlavor =
  typeof __GCB_BUILD_FLAVOR__ === 'string'
    ? parseBuildPlatformFlavor(__GCB_BUILD_FLAVOR__, 'google')
    : resolveEnvFallbackFlavor();

export const COMPILE_ENABLE_GOOGLE: boolean =
  typeof __GCB_ENABLE_GOOGLE__ === 'boolean'
    ? __GCB_ENABLE_GOOGLE__
    : getBuildFlavorSpec(COMPILE_BUILD_FLAVOR).enableGoogle;

export const COMPILE_ENABLE_CHATGPT: boolean =
  typeof __GCB_ENABLE_CHATGPT__ === 'boolean'
    ? __GCB_ENABLE_CHATGPT__
    : getBuildFlavorSpec(COMPILE_BUILD_FLAVOR).enableChatGpt;

export function getActiveBuildFlavorSpec(): BuildFlavorSpec {
  if (COMPILE_ENABLE_GOOGLE && COMPILE_ENABLE_CHATGPT) {
    return {
      flavor: 'all',
      enableGoogle: true,
      enableChatGpt: true,
      platformIds: ['gemini', 'aistudio', 'chatgpt'],
      defaultPlatform: 'gemini',
      extensionName: 'Gemini Coding Bridge (All)',
      description:
        'Local coding workbench for Gemini Web, Google AI Studio & ChatGPT Web via Rust Native Host',
      matchPatterns: [...GOOGLE_MATCH_PATTERNS, ...CHATGPT_MATCH_PATTERNS],
    };
  }
  if (COMPILE_ENABLE_CHATGPT && !COMPILE_ENABLE_GOOGLE) {
    return {
      flavor: 'chatgpt',
      enableGoogle: false,
      enableChatGpt: true,
      platformIds: ['chatgpt'],
      defaultPlatform: 'chatgpt',
      extensionName: 'Gemini Coding Bridge (ChatGPT)',
      description: 'Local coding workbench for ChatGPT Web via Rust Native Host',
      matchPatterns: CHATGPT_MATCH_PATTERNS,
    };
  }
  return {
    flavor: 'google',
    enableGoogle: true,
    enableChatGpt: false,
    platformIds: ['gemini', 'aistudio'],
    defaultPlatform: 'gemini',
    extensionName: 'Gemini Coding Bridge',
    description:
      'Local coding workbench for Gemini Web & Google AI Studio via Rust Native Host',
    matchPatterns: GOOGLE_MATCH_PATTERNS,
  };
}

export function listCompiledMatchPatterns(): string[] {
  return [...getActiveBuildFlavorSpec().matchPatterns];
}
