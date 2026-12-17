import { defineConfig } from 'wxt';
import { getBuildFlavorSpec, parseBuildPlatformFlavor } from './src/platform/build-config';

// Fixed optional public key for deterministic Chrome extension ID during local development.
// Never uses wildcard allowed_origins in Native Host manifest (SPEC 4.2).
// Adheres strictly to minimal MV3 host_permissions: ONLY the platforms enabled in the
// chosen compile-time flavor (`google` = Gemini + AI Studio, `chatgpt` = ChatGPT Web,
// `all` = Gemini + AI Studio + ChatGPT Web) are compiled and requested in manifest.json.
const devExtensionKey = process.env.GCB_EXTENSION_PUBLIC_KEY?.trim();
const buildFlavor = parseBuildPlatformFlavor(
  process.env.GCB_PLATFORMS ?? process.env.GCB_FLAVOR,
  'google',
);
const flavorSpec = getBuildFlavorSpec(buildFlavor);
const outDir = process.env.GCB_OUT_DIR?.trim() || '.output';

export default defineConfig({
  outDir,
  vite: () => ({
    define: {
      __GCB_BUILD_FLAVOR__: JSON.stringify(flavorSpec.flavor),
      __GCB_ENABLE_GOOGLE__: JSON.stringify(flavorSpec.enableGoogle),
      __GCB_ENABLE_CHATGPT__: JSON.stringify(flavorSpec.enableChatGpt),
    },
  }),
  manifest: {
    name: flavorSpec.extensionName,
    version: '0.2.5',
    description: flavorSpec.description,
    minimum_chrome_version: '116',
    permissions: ['nativeMessaging', 'storage', 'sidePanel'],
    host_permissions: [...flavorSpec.matchPatterns],
    web_accessible_resources: [
      {
        resources: ['workbench.html', 'assets/*', 'chunks/*'],
        matches: [...flavorSpec.matchPatterns],
      },
    ],
    action: {
      default_title: flavorSpec.extensionName,
    },
    side_panel: {
      default_path: 'sidepanel.html',
    },
    ...(devExtensionKey ? { key: devExtensionKey } : {}),
  },
});
