import { defineConfig } from 'wxt';
import {
  listAllWebAccessibleMatchPatterns,
  listBuiltinPlatformMatchPatterns,
  OPTIONAL_PLUGIN_MATCH_PATTERNS,
} from './src/platform/registry';

// Fixed optional public key for deterministic Chrome extension ID during local development.
// Never uses wildcard allowed_origins in Native Host manifest (SPEC 4.2).
// Adheres strictly to ADR-02 minimal MV3 host_permissions: ONLY built-in Gemini Web & Google AI Studio
// are requested on install; optional Lite Plugins (such as ChatGPT Web) use `optional_host_permissions`
// + `chrome.scripting.registerContentScripts`.
const devExtensionKey = process.env.GCB_EXTENSION_PUBLIC_KEY?.trim();

export default defineConfig({
  outDir: '.output',
  manifest: {
    name: 'Gemini Coding Bridge',
    version: '0.2.4',
    description:
      'Local coding workbench for Gemini Web & Google AI Studio (with optional Web Model Plugins) via Rust Native Host',
    minimum_chrome_version: '116',
    permissions: ['nativeMessaging', 'storage', 'sidePanel', 'scripting'],
    host_permissions: listBuiltinPlatformMatchPatterns(),
    optional_host_permissions: [...OPTIONAL_PLUGIN_MATCH_PATTERNS],
    web_accessible_resources: [
      {
        resources: ['workbench.html', 'assets/*', 'chunks/*'],
        matches: listAllWebAccessibleMatchPatterns(),
      },
    ],
    action: {
      default_title: 'Gemini Coding Bridge',
    },
    side_panel: {
      default_path: 'sidepanel.html',
    },
    ...(devExtensionKey ? { key: devExtensionKey } : {}),
  },
});
