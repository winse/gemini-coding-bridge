import { z } from 'zod';

export const LOADED_PLUGINS_STORAGE_KEY = 'gcb_loaded_plugins_v1';

export const RESERVED_BUILTIN_PLATFORM_IDS = new Set([
  'gemini',
  'gemini-web',
  'aistudio',
  'ai-studio',
  'google-ai-studio',
  'auto',
]);

export const PluginDomSpecSchema = z.object({
  composerSelectors: z.array(z.string().min(1)).min(1),
  composerExcludeSelectors: z.array(z.string().min(1)).optional().default([]),
  inputStrategy: z
    .enum(['prosemirror-paste', 'textarea', 'contenteditable'])
    .optional()
    .default('contenteditable'),
  sendButtonSelectors: z.array(z.string().min(1)).min(1),
  sendButtonExcludeSelectors: z.array(z.string().min(1)).optional().default([]),
  stopButtonSelectors: z.array(z.string().min(1)).min(1),
  stopButtonLabelRegex: z.string().optional(),
  streamingIndicatorSelectors: z.array(z.string().min(1)).optional().default([]),
  turnContainerSelectors: z.array(z.string().min(1)).optional().default([]),
  userMessageSelectors: z.array(z.string().min(1)).min(1),
  assistantMessageSelectors: z.array(z.string().min(1)).min(1),
  gcbCodeBlockSelectors: z.array(z.string().min(1)).min(1),
  codeHeaderNoiseRegex: z.string().optional(),
  responseActionsSelector: z.string().optional(),
  inlineErrorSelectors: z.array(z.string().min(1)).optional().default([]),
  inlineErrorRegex: z.string().optional(),
  retryButtonSelectors: z.array(z.string().min(1)).optional().default([]),
  newChatSelectors: z.array(z.string().min(1)).optional().default([]),
  sidebarNavRootSelector: z.string().optional().default('nav, aside'),
  sidebarRowSelectors: z.array(z.string().min(1)).optional().default([]),
  headerTitleSelector: z.string().optional().default('header h1'),
  modelTriggerSelectors: z.array(z.string().min(1)).optional().default([]),
  modelClickStrategy: z.enum(['click', 'radix-pointerdown']).optional().default('click'),
  modelMenuPanelSelectors: z.array(z.string().min(1)).optional().default(['[role="menu"]']),
  modelMenuItemSelectors: z
    .array(z.string().min(1))
    .optional()
    .default(['[role="menuitem"]', '[role="menuitemradio"]', '[role="option"]']),
});

export type PluginDomSpec = z.infer<typeof PluginDomSpecSchema>;

export const WebPlatformPluginSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,31}$/),
    displayName: z.string().min(1).max(64),
    shortLabel: z.string().min(1).max(32),
    statusLabel: z.string().min(1).max(48).optional(),
    switcherIcon: z.string().min(1).max(8).optional().default('◎'),
    version: z.string().min(1).max(32).optional().default('0.1.0'),
    hostname: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i),
    origin: z.string().url(),
    matchPattern: z.string().min(8),
    newChatUrl: z.string().url(),
    mcpTarget: z.string().min(1).max(32).optional(),
    dockTargetAliases: z.array(z.string().min(1)).optional().default([]),
    conversationKeyPrefix: z.string().min(2).max(32),
    conversationKeyRegex: z.string().min(1),
    conversationUrlTemplate: z.string().includes('{id}'),
    allowedPathPatterns: z.array(z.string().min(1)).min(1),
    documentTitleSuffixRegex: z.string().optional(),
    maxTurnPayloadBytes: z
      .number()
      .int()
      .min(16 * 1024)
      .max(512 * 1024)
      .optional()
      .default(160 * 1024),
    softTurnPayloadBytes: z
      .number()
      .int()
      .min(8 * 1024)
      .max(256 * 1024)
      .optional()
      .default(64 * 1024),
    dom: PluginDomSpecSchema,
  })
  .superRefine((val, ctx) => {
    if (RESERVED_BUILTIN_PLATFORM_IDS.has(val.id.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Plugin id '${val.id}' is reserved for built-in platforms`,
      });
    }
    const expectedOrigin = `https://${val.hostname.toLowerCase()}`;
    if (val.origin.replace(/\/+$/, '').toLowerCase() !== expectedOrigin) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Plugin origin '${val.origin}' must match '${expectedOrigin}'`,
      });
    }
    const expectedMatch = `${expectedOrigin}/*`;
    if (val.matchPattern.toLowerCase() !== expectedMatch) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Plugin matchPattern '${val.matchPattern}' must match '${expectedMatch}'`,
      });
    }
    if (!val.newChatUrl.toLowerCase().startsWith(expectedOrigin)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Plugin newChatUrl '${val.newChatUrl}' must belong to '${expectedOrigin}'`,
      });
    }
  });

export type WebPlatformPluginSpec = z.infer<typeof WebPlatformPluginSpecSchema>;

export type PluginSourceKind = 'cdylib' | 'manifest';

export interface LoadedPluginRecord {
  sourceKind: PluginSourceKind;
  sourcePath: string;
  spec: WebPlatformPluginSpec;
}

export interface CatalogPluginSummary {
  id: string;
  displayName: string;
  shortLabel: string;
  version: string;
  hostname: string;
  matchPattern: string;
  installed: boolean;
  sourceKind?: PluginSourceKind;
  sourcePath?: string;
  permissionGranted?: boolean;
}

export interface PluginRegistrySnapshot {
  pluginsDir: string;
  searchDirs: string[];
  loaded: LoadedPluginRecord[];
  catalog: CatalogPluginSummary[];
}

export function parseValidPluginSpecs(raw: unknown): WebPlatformPluginSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: WebPlatformPluginSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const candidate =
      item && typeof item === 'object' && 'spec' in (item as Record<string, unknown>)
        ? (item as { spec: unknown }).spec
        : item;
    const parsed = WebPlatformPluginSpecSchema.safeParse(candidate);
    if (parsed.success && !seen.has(parsed.data.id)) {
      seen.add(parsed.data.id);
      out.push(parsed.data);
    }
  }
  return out;
}
