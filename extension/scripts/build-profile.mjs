import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const extension = fileURLToPath(new URL('../', import.meta.url));
const ids = {
  google: 'ffhibmpikdoknekccejhjabgkmjmaplm',
  chatgpt: 'ajjkajddpkkbfknjndjgilnjgdgodlia',
  all: 'iggckbceopfedelaaghgppeejbdfdolc',
};
const truthy = value => ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
const falsy = value => ['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());

export function buildProfile(name = 'google', env = process.env) {
  const flavor = String(name).trim().toLowerCase().replace(/^(google|all)-flow$/, '$1');
  if (!Object.hasOwn(ids, flavor)) throw new Error('Unsupported build flavor ' + name);
  const flow = flavor !== 'chatgpt' && !truthy(env.GCB_STORE_BUILD) && !falsy(env.GCB_ENABLE_FLOW);
  const omitKey = truthy(env.GCB_STORE_BUILD ?? env.GCB_OMIT_MANIFEST_KEY);
  const outDir = env.GCB_OUT_DIR?.trim() || '.output';
  const directory = path.resolve(extension, outDir, 'chrome-mv3');
  const pages = [
    ...(flavor === 'chatgpt' ? [] : ['https://gemini.google.com/*', 'https://aistudio.google.com/*']),
    ...(flavor === 'google' ? [] : ['https://chatgpt.com/*']),
  ];
  const flowPages = flow ? ['https://flow.google.com/*', 'https://labs.google/fx/*'] : [];
  return {
    flavor, flow, directory,
    key: omitKey ? null : env.GCB_EXTENSION_PUBLIC_KEY?.trim() || undefined,
    expectedId: ids[flavor],
    permissions: ['nativeMessaging', 'storage', 'sidePanel', ...(flow ? ['downloads', 'debugger', 'tabs'] : [])],
    hosts: [...pages, ...flowPages, ...(flow ? ['https://flow-content.google/*', 'http://127.0.0.1/*'] : [])],
    scripts: {
      'page.js': pages,
      'keepalive.js': [...pages, ...flowPages],
      ...(flow ? { 'flow.js': flowPages, 'flow-net-hook.js': flowPages } : {}),
    },
    env: {
      GCB_PLATFORMS: flavor,
      GCB_ENABLE_FLOW: flow ? '1' : '0',
      GCB_OUT_DIR: outDir,
      GCB_BUILD_COMMIT: env.GCB_BUILD_COMMIT ?? env.GITHUB_SHA ?? '',
    },
  };
}

function extensionId(key) {
  return createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
    .replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
}

export function validateManifest(profile, manifest, version) {
  const same = (name, actual, expected) => {
    if (!Array.isArray(actual) || JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) {
      throw new Error(profile.flavor + ' ' + name + ' mismatch ' + JSON.stringify(actual));
    }
  };
  if (manifest.version !== version || manifest.manifest_version !== 3) {
    throw new Error('Expected MV3 v' + version + ', found ' + manifest.version);
  }
  same('permissions', manifest.permissions, profile.permissions);
  same('host_permissions', manifest.host_permissions, profile.hosts);
  same('optional_permissions', manifest.optional_permissions ?? [], []);
  same('optional_host_permissions', manifest.optional_host_permissions ?? [], []);
  const validKey = profile.key === undefined
    ? manifest.key && extensionId(manifest.key) === profile.expectedId
    : (manifest.key ?? null) === profile.key;
  if (!validKey) throw new Error(profile.flavor + ' manifest.key mismatch');
  const scripts = (manifest.content_scripts || []).flatMap(script =>
    (script.js || []).map(file => ({ file, matches: script.matches })));
  same('content scripts', scripts.map(s => s.file),
    Object.keys(profile.scripts).map(name => 'content-scripts/' + name));
  for (const script of scripts) {
    same(script.file, script.matches, profile.scripts[path.posix.basename(script.file)]);
  }
}

export function verifyExtension(profile, version) {
  const manifestPath = path.join(profile.directory, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  validateManifest(profile, manifest, version);
  for (const file of Object.keys(profile.scripts)) {
    const script = path.join(profile.directory, 'content-scripts', file);
    if (!fs.statSync(script).size) throw new Error('Empty script ' + script);
  }
  for (const file of ['flow.js', 'flow-net-hook.js']) {
    if (!profile.flow && fs.existsSync(path.join(profile.directory, 'content-scripts', file))) {
      throw new Error('Unexpected Flow script ' + file);
    }
  }
  console.log('OK  ' + manifestPath + ' v' + version + ' flow=' + profile.flow);
}
