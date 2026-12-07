import { defineConfig } from 'wxt';

const devExtensionKey = process.env.GCB_EXTENSION_PUBLIC_KEY?.trim();

export default defineConfig({
  outDir: '.output',
  manifest: {
    name: 'Gemini Coding Bridge',
    version: '0.1.0',
    description: 'Minimalist local coding bridge for Gemini Web via Rust Native Host',
    minimum_chrome_version: '116',
    permissions: ['nativeMessaging', 'storage', 'sidePanel'],
    host_permissions: ['https://gemini.google.com/*'],
    action: {
      default_title: 'Gemini Coding Bridge',
    },
    ...(devExtensionKey ? { key: devExtensionKey } : {}),
  },
});
