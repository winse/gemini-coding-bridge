export type BuildPlatformFlavor = 'google' | 'google-flow' | 'chatgpt' | 'all';

export type CompiledPlatformId = 'gemini' | 'aistudio' | 'chatgpt';

export interface BuildFlavorSpec {
  readonly flavor: BuildPlatformFlavor;
  readonly enableGoogle: boolean;
  readonly enableChatGpt: boolean;
  readonly enableFlow: boolean;
  readonly platformIds: readonly CompiledPlatformId[];
  readonly defaultPlatform: CompiledPlatformId;
  readonly extensionName: string;
  readonly description: string;
  /** Chat model page match patterns (used by `page.content.ts` & `web_accessible_resources`). */
  readonly matchPatterns: readonly string[];
  /** Google Flow page match patterns (empty unless `enableFlow` is true). */
  readonly flowMatchPatterns: readonly string[];
  /** Complete MV3 `host_permissions` for this build flavor. */
  readonly hostPermissions: readonly string[];
  /** Extra MV3 `permissions` beyond core `['nativeMessaging', 'storage', 'sidePanel']`. */
  readonly extraPermissions: readonly string[];
  /** Deterministic 32-char Chrome Extension ID derived from `manifestPublicKey` (non-store builds). */
  readonly fixedExtensionId: string;
  /** Base64 DER-encoded RSA-2048 SubjectPublicKeyInfo injected into `manifest.key` for zero-copy host binding. */
  readonly manifestPublicKey: string;
}

export interface BuildFlavorOptions {
  /** Optional Flow opt-in flag (honored ONLY on `all` developer flavor; ignored on official `google` / `chatgpt`). */
  readonly enableFlow?: boolean;
}

export const GOOGLE_FIXED_EXTENSION_ID = 'ffhibmpikdoknekccejhjabgkmjmaplm';
export const CHATGPT_FIXED_EXTENSION_ID = 'ajjkajddpkkbfknjndjgilnjgdgodlia';
export const ALL_FIXED_EXTENSION_ID = 'iggckbceopfedelaaghgppeejbdfdolc';

export const GOOGLE_MANIFEST_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxyh+7ywkSVwyxg8YGUMtWgD67NV1Bsew+htnMFAXZw5DbF8mxjMpcOjGP3cHU3/gmVw7HYNWgRHbohTzTfR9CAvgb6YSv0pe7qnaamR+znyD9lv/ApyiCzjApvTa2kC8PhUEOkmhKr2pFp+f9LbJa4xuXMhWN+jeodzddQDf2/7pTyMtSmncmbtF1Bz4lOXnmRNmjbS30raKHOWN4UFonSH+mwSEMhhfHnpc6pOwPkxOf36UuGasF5V9lc1Czk4Pr2sI06YBZK7/XMM0I4RVIR6lE+NdJOCrJunUrhQ6QtH+IpGk983LyyYdIVRqM5if7fl93bj8mmP0Wu0ncAXzcwIDAQAB';
export const CHATGPT_MANIFEST_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApXH+wMSjsgV4148/BqB6zCaGN0ETxwftwaHXjDrd+9+WnMij5FNe7kiFbLcno66/IeOsOuD0zwzyQObKGJvM/lTR32yzjaIdLRnrk5s4kO8CzCvYOs6go3qhaWLNDKI7B3maE/f3YWvPhSUK40+5cl7FczDRriMFfXFDhK1Sq067yKSAdAg1RXip6KHK7bswwIEhRs/fd7wp5A/ntNgj4P5DA7PFy/fYuNN656wFr/2aeMFnYPisxR0vmGBcg6Ww5lqskPJiZddaMhD7an0mKpTO6JDC+J4id5KOcTE3gy/cu5Oi7ehqKyv19IIvHHv9bz35kJuuPikAHi40Xt5nbQIDAQAB';
export const ALL_MANIFEST_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyFbhaPz4nkN4JNCid9TRGy2kQgj/fibFpSzsj6MEsLUMSSNqv/YbuhVIlaVyCnn/XomTkYoWWuimuD9kq23UQlMh8UHEZhT8nov5nZuL4MtrtuTWAEtSCPrqyGTUDNhaJpA4CsZ/bQ0J+KLEteu42MWCXxXyKExHoCp8Fd1BWAObAeaCx64DmSjiCnH/sPIf9lnMf3dzkqJJYVVx6s118mK+l70UI5Zv3KPfMsyGjGI7bdcGizpF+RY3n1zHXy/hASg9aoNICOaoa8I0uavV298e9ruaZb419JulyO2wLnNGHz4LNuO++ZPddMNJAb0/PL1tAGfIggd7308q7XciPQIDAQAB';

export const BUILTIN_FLAVOR_EXTENSION_IDS: Readonly<Record<BuildPlatformFlavor, string>> = {
  google: GOOGLE_FIXED_EXTENSION_ID,
  'google-flow': GOOGLE_FIXED_EXTENSION_ID,
  chatgpt: CHATGPT_FIXED_EXTENSION_ID,
  all: ALL_FIXED_EXTENSION_ID,
};

export const BUILTIN_FLAVOR_PUBLIC_KEYS: Readonly<Record<BuildPlatformFlavor, string>> = {
  google: GOOGLE_MANIFEST_PUBLIC_KEY,
  'google-flow': GOOGLE_MANIFEST_PUBLIC_KEY,
  chatgpt: CHATGPT_MANIFEST_PUBLIC_KEY,
  all: ALL_MANIFEST_PUBLIC_KEY,
};

export function resolveManifestKeyForBuild(
  flavor: BuildPlatformFlavor,
  env: Record<string, string | undefined> = {},
): string | undefined {
  const omitFlag = (env.GCB_STORE_BUILD ?? env.GCB_OMIT_MANIFEST_KEY ?? '').trim().toLowerCase();
  if (omitFlag === '1' || omitFlag === 'true' || omitFlag === 'yes') {
    return undefined;
  }
  const explicitKey = env.GCB_EXTENSION_PUBLIC_KEY?.trim();
  if (explicitKey) {
    return explicitKey;
  }
  return BUILTIN_FLAVOR_PUBLIC_KEYS[flavor];
}

export const GOOGLE_MATCH_PATTERNS: readonly string[] = [
  'https://gemini.google.com/*',
  'https://aistudio.google.com/*',
];

export const CHATGPT_MATCH_PATTERNS: readonly string[] = ['https://chatgpt.com/*'];

declare const __GCB_BUILD_FLAVOR__: BuildPlatformFlavor | undefined;
declare const __GCB_ENABLE_GOOGLE__: boolean | undefined;
declare const __GCB_ENABLE_CHATGPT__: boolean | undefined;
declare const __GCB_ENABLE_FLOW__: boolean | undefined;

/**
 * True in Node/Vitest/wxt.config.ts (`__GCB_ENABLE_FLOW__` undefined) and in Flow-enabled Vite builds (`true`);
 * folds to literal `false` in non-Flow Vite builds so Rollup strips 100% of Flow strings & schemas from CWS bundles.
 */
export const COMPILE_INCLUDE_FLOW_CODE: boolean =
  typeof __GCB_ENABLE_FLOW__ === 'undefined' || __GCB_ENABLE_FLOW__;

export const FLOW_MATCH_PATTERNS: readonly string[] = COMPILE_INCLUDE_FLOW_CODE
  ? ['https://flow.google.com/*', 'https://labs.google/fx/*']
  : [];

export const FLOW_LOOPBACK_MATCH_PATTERNS: readonly string[] = COMPILE_INCLUDE_FLOW_CODE
  ? ['http://127.0.0.1/*']
  : [];

function isTruthyEnvFlag(raw: string | undefined): boolean {
  const norm = (raw ?? '').trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on';
}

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
    norm === 'google-flow' ||
    norm === 'google+flow' ||
    norm === 'gemini+flow' ||
    norm === 'flow'
  ) {
    return 'google-flow';
  }
  if (
    norm === 'all' ||
    norm === 'all-flow' ||
    norm === 'all+flow' ||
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

/**
 * Determines whether Google Flow media adapter is enabled for a build.
 * - Official `google` (and any `GCB_STORE_BUILD=1` CWS build) is HARD-LOCKED to `false` (zero permission creep).
 * - `google-flow` local developer flavor always enables Flow (`true`).
 * - `all` developer flavor optionally enables Flow when `GCB_ENABLE_FLOW=1` or `GCB_PLATFORMS=all-flow` / `all+flow`.
 */
export function resolveBuildFlowEnabled(
  flavor: BuildPlatformFlavor,
  env: Record<string, string | undefined> = {},
): boolean {
  if (isTruthyEnvFlag(env.GCB_STORE_BUILD)) {
    return false;
  }
  if (flavor === 'google' || flavor === 'chatgpt') {
    return false;
  }
  if (flavor === 'google-flow') {
    return true;
  }
  const rawFlavor = (env.GCB_PLATFORMS ?? env.GCB_FLAVOR ?? '').trim().toLowerCase();
  if (rawFlavor === 'all-flow' || rawFlavor === 'all+flow') {
    return true;
  }
  return isTruthyEnvFlag(env.GCB_ENABLE_FLOW);
}

export function getBuildFlavorSpec(
  flavor: BuildPlatformFlavor,
  opts?: BuildFlavorOptions,
): BuildFlavorSpec {
  switch (flavor) {
    case 'chatgpt':
      return {
        flavor: 'chatgpt',
        enableGoogle: false,
        enableChatGpt: true,
        enableFlow: false,
        platformIds: ['chatgpt'],
        defaultPlatform: 'chatgpt',
        extensionName: 'Gemini Coding Bridge (ChatGPT)',
        description: 'Local coding workbench for ChatGPT Web via Rust Native Host',
        matchPatterns: CHATGPT_MATCH_PATTERNS,
        flowMatchPatterns: [],
        hostPermissions: CHATGPT_MATCH_PATTERNS,
        extraPermissions: [],
        fixedExtensionId: BUILTIN_FLAVOR_EXTENSION_IDS.chatgpt,
        manifestPublicKey: BUILTIN_FLAVOR_PUBLIC_KEYS.chatgpt,
      };
    case 'google-flow':
      return {
        flavor: 'google-flow',
        enableGoogle: true,
        enableChatGpt: false,
        enableFlow: true,
        platformIds: ['gemini', 'aistudio'],
        defaultPlatform: 'gemini',
        extensionName: 'Gemini Coding Bridge (Flow)',
        description:
          'Local coding & Google Flow media workbench for Gemini Web & Google AI Studio via Rust Native Host',
        matchPatterns: GOOGLE_MATCH_PATTERNS,
        flowMatchPatterns: FLOW_MATCH_PATTERNS,
        hostPermissions: [
          ...GOOGLE_MATCH_PATTERNS,
          ...FLOW_MATCH_PATTERNS,
          ...FLOW_LOOPBACK_MATCH_PATTERNS,
        ],
        extraPermissions: ['downloads'],
        fixedExtensionId: BUILTIN_FLAVOR_EXTENSION_IDS['google-flow'],
        manifestPublicKey: BUILTIN_FLAVOR_PUBLIC_KEYS['google-flow'],
      };
    case 'all': {
      const enableFlow = Boolean(opts?.enableFlow);
      const baseMatches = [...GOOGLE_MATCH_PATTERNS, ...CHATGPT_MATCH_PATTERNS];
      return {
        flavor: 'all',
        enableGoogle: true,
        enableChatGpt: true,
        enableFlow,
        platformIds: ['gemini', 'aistudio', 'chatgpt'],
        defaultPlatform: 'gemini',
        extensionName: enableFlow
          ? 'Gemini Coding Bridge (All + Flow)'
          : 'Gemini Coding Bridge (All)',
        description:
          'Local coding workbench for Gemini Web, Google AI Studio & ChatGPT Web via Rust Native Host',
        matchPatterns: baseMatches,
        flowMatchPatterns: enableFlow ? FLOW_MATCH_PATTERNS : [],
        hostPermissions: enableFlow
          ? [...baseMatches, ...FLOW_MATCH_PATTERNS, ...FLOW_LOOPBACK_MATCH_PATTERNS]
          : baseMatches,
        extraPermissions: enableFlow ? ['downloads'] : [],
        fixedExtensionId: BUILTIN_FLAVOR_EXTENSION_IDS.all,
        manifestPublicKey: BUILTIN_FLAVOR_PUBLIC_KEYS.all,
      };
    }
    case 'google':
    default:
      return {
        flavor: 'google',
        enableGoogle: true,
        enableChatGpt: false,
        enableFlow: false,
        platformIds: ['gemini', 'aistudio'],
        defaultPlatform: 'gemini',
        extensionName: 'Gemini Coding Bridge',
        description:
          'Local coding workbench for Gemini Web & Google AI Studio via Rust Native Host',
        matchPatterns: GOOGLE_MATCH_PATTERNS,
        flowMatchPatterns: [],
        hostPermissions: GOOGLE_MATCH_PATTERNS,
        extraPermissions: [],
        fixedExtensionId: BUILTIN_FLAVOR_EXTENSION_IDS.google,
        manifestPublicKey: BUILTIN_FLAVOR_PUBLIC_KEYS.google,
      };
  }
}

function readProcessEnv(): Record<string, string | undefined> | undefined {
  return typeof process !== 'undefined' && process && typeof process.env === 'object'
    ? process.env
    : undefined;
}

function resolveEnvFallbackFlavor(): BuildPlatformFlavor {
  const env = readProcessEnv();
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

export const COMPILE_ENABLE_FLOW: boolean =
  typeof __GCB_ENABLE_FLOW__ === 'boolean'
    ? __GCB_ENABLE_FLOW__
    : resolveBuildFlowEnabled(COMPILE_BUILD_FLAVOR, readProcessEnv() ?? {});

export function getActiveBuildFlavorSpec(): BuildFlavorSpec {
  if (COMPILE_ENABLE_GOOGLE && COMPILE_ENABLE_CHATGPT) {
    return getBuildFlavorSpec('all', { enableFlow: COMPILE_ENABLE_FLOW });
  }
  if (COMPILE_ENABLE_CHATGPT && !COMPILE_ENABLE_GOOGLE) {
    return getBuildFlavorSpec('chatgpt');
  }
  if (COMPILE_ENABLE_FLOW) {
    return getBuildFlavorSpec('google-flow');
  }
  return getBuildFlavorSpec('google');
}

export function listCompiledMatchPatterns(): string[] {
  return [...getActiveBuildFlavorSpec().matchPatterns];
}

export function listCompiledFlowMatchPatterns(): string[] {
  return [...getActiveBuildFlavorSpec().flowMatchPatterns];
}
