import { defineConfig } from 'wxt';

// Fixed optional public key for deterministic Chrome extension ID during local development.
// Never uses wildcard allowed_origins in Native Host manifest (SPEC 4.2).
// Adheres strictly to ADR-02 minimal MV3 host_permissions (Gemini Web + Google AI Studio + ChatGPT Web only).
const devExtensionKey = process.env.GCB_EXTENSION_PUBLIC_KEY?.trim();

export default defineConfig({
  outDir: '.output',
  manifest: {
    name: 'Gemini Coding Bridge',
    version: '0.2.3',
    description:
      'Local coding workbench for Gemini Web, Google AI Studio & ChatGPT Web via Rust Native Host',
    minimum_chrome_version: '116',
    permissions: ['nativeMessaging', 'storage', 'sidePanel'],
    host_permissions: [
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
      'https://chatgpt.com/*',
    ],
    web_accessible_resources: [
      {
        resources: ['workbench.html', 'assets/*', 'chunks/*'],
        matches: [
          'https://gemini.google.com/*',
          'https://aistudio.google.com/*',
          'https://chatgpt.com/*',
        ],
      },
    ],
    action: {
      default_title: 'Gemini Coding Bridge',
    },
    ...(devExtensionKey ? { key: devExtensionKey } : {}),
  },
});
