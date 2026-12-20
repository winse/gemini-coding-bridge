#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
const VERSION = String(PKG.version || '0.2.4');
const ALL_FLAVORS = ['google', 'chatgpt', 'all'];

function runWxt(wxtArgs, envOverrides) {
  const binName = process.platform === 'win32' ? 'wxt.cmd' : 'wxt';
  const localBin = path.join(EXT_ROOT, 'node_modules', '.bin', binName);
  const cmd = fs.existsSync(localBin) ? localBin : 'npx';
  const args = fs.existsSync(localBin) ? wxtArgs : ['wxt', ...wxtArgs];
  const res = spawnSync(cmd, args, {
    cwd: EXT_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, ...envOverrides },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function normalizeFlavor(raw) {
  const norm = String(raw || 'google').trim().toLowerCase();
  if (ALL_FLAVORS.includes(norm)) return norm;
  console.error(`[build-flavor] Unknown flavor "${raw}". Expected one of: ${ALL_FLAVORS.join(', ')}`);
  process.exit(1);
}

function renameFlavorZip(outDir, flavor, suffix = '') {
  const absOut = path.resolve(EXT_ROOT, outDir);
  const defaultZip = path.join(absOut, `${PKG.name}-${VERSION}-chrome.zip`);
  const flavorZip = path.join(
    EXT_ROOT,
    '.output',
    `gemini-coding-bridge-${VERSION}-${flavor}${suffix}-chrome.zip`,
  );
  fs.mkdirSync(path.dirname(flavorZip), { recursive: true });
  if (fs.existsSync(defaultZip)) {
    fs.copyFileSync(defaultZip, flavorZip);
    if (absOut !== path.join(EXT_ROOT, '.output')) {
      fs.rmSync(defaultZip, { force: true });
    }
    console.log(`[build-flavor] Flavor ZIP ready: ${path.relative(EXT_ROOT, flavorZip)}`);
  }
}

const [action = 'build', flavorArg = 'google'] = process.argv.slice(2);

if (action === 'dev') {
  const flavor = normalizeFlavor(flavorArg);
  runWxt([], { GCB_PLATFORMS: flavor });
} else if (action === 'build') {
  const flavor = normalizeFlavor(flavorArg);
  console.log(`[build-flavor] Building flavor="${flavor}" -> .output/chrome-mv3`);
  runWxt(['build'], { GCB_PLATFORMS: flavor, GCB_OUT_DIR: '.output' });
} else if (action === 'zip') {
  const flavor = normalizeFlavor(flavorArg);
  console.log(`[build-flavor] Building & zipping flavor="${flavor}"`);
  runWxt(['zip'], { GCB_PLATFORMS: flavor, GCB_OUT_DIR: '.output' });
  renameFlavorZip('.output', flavor);
} else if (action === 'zip-store') {
  const flavor = normalizeFlavor(flavorArg);
  const outDir = `.output/${flavor}-store`;
  console.log(`[build-flavor] Building & zipping Chrome Web Store flavor="${flavor}" (manifest.key omitted)`);
  runWxt(['zip'], { GCB_PLATFORMS: flavor, GCB_OUT_DIR: outDir, GCB_STORE_BUILD: '1' });
  renameFlavorZip(outDir, flavor, '-store');
} else if (action === 'build-flavors' || action === 'zip-flavors') {
  const wxtCmd = action === 'zip-flavors' ? 'zip' : 'build';
  for (const flavor of ALL_FLAVORS) {
    const outDir = `.output/${flavor}`;
    console.log(`\n[build-flavor] === ${wxtCmd.toUpperCase()} flavor="${flavor}" -> ${outDir}/chrome-mv3 ===`);
    runWxt([wxtCmd], { GCB_PLATFORMS: flavor, GCB_OUT_DIR: outDir });
    if (wxtCmd === 'zip') {
      renameFlavorZip(outDir, flavor);
    }
  }
} else {
  console.error(
    `[build-flavor] Unknown action "${action}". Expected: dev | build | zip | zip-store | build-flavors | zip-flavors`,
  );
  process.exit(1);
}
