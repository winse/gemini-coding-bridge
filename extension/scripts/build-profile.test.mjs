import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildProfile, validateManifest, verifyExtension } from './build-profile.mjs';

const config = fs.readFileSync(new URL('../src/platform/build-config.ts', import.meta.url), 'utf8');

function fixture(profile) {
  const key = new RegExp(profile.flavor.toUpperCase() + "_MANIFEST_PUBLIC_KEY =\\s*'([^']+)'").exec(config)[1];
  return {
    manifest_version: 3, version: '1.2.3', key,
    permissions: [...profile.permissions], host_permissions: [...profile.hosts],
    content_scripts: Object.entries(profile.scripts).map(([file, matches]) =>
      ({ js: ['content-scripts/' + file], matches })),
  };
}

test('all flavors use their fixed IDs and correctly isolate Flow privileges', () => {
  for (const flavor of ['google', 'chatgpt', 'all', 'google-flow', 'all-flow']) {
    for (const flag of ['1', 'false', '0', 'off', 'no']) {
      const p = buildProfile(flavor, { GCB_ENABLE_FLOW: flag });
      assert.equal(p.flow, flavor !== 'chatgpt' && flag === '1');
      assert.equal(p.env.GCB_ENABLE_FLOW, p.flow ? '1' : '0');
      assert.equal(p.permissions.includes('debugger'), p.flow);
      assert.equal(p.permissions.includes('tabs'), p.flow);
      const m = fixture(p);
      validateManifest(p, m, '1.2.3');
      m.key = 'bad';
      assert.throws(() => validateManifest(p, m, '1.2.3'), /manifest.key/);
    }
  }
});

test('an explicitly unknown local commit takes precedence over the CI environment', () => {
  const ci = { GITHUB_SHA: 'a'.repeat(40) };
  assert.equal(buildProfile('google', ci).env.GCB_BUILD_COMMIT, ci.GITHUB_SHA);
  assert.equal(buildProfile('google', { ...ci, GCB_BUILD_COMMIT: '' }).env.GCB_BUILD_COMMIT, '');
});

test('a single stale permission, script or host fails validation', () => {
  const p = buildProfile('google', { GCB_ENABLE_FLOW: '0' });
  for (const mutate of [
    m => m.permissions.push('debugger'),
    m => m.optional_permissions = ['downloads'],
    m => m.host_permissions.push('http://127.0.0.1/*'),
    m => m.content_scripts.push({ js: ['content-scripts/flow.js'], matches: [] }),
    m => m.content_scripts[0].matches = ['https://example.com/*'],
    m => m.version = '0.0.1',
  ]) {
    const m = fixture(p);
    mutate(m);
    assert.throws(() => validateManifest(p, m, '1.2.3'));
  }
});

test('custom output never falls back to default artifacts and rejects residual Flow files', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-profile-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const p = buildProfile('google', { GCB_OUT_DIR: temp, GCB_ENABLE_FLOW: '0' });
  assert.equal(p.directory, path.join(temp, 'chrome-mv3'));
  assert.throws(() => verifyExtension(p, '1.2.3'), /ENOENT/);
  const dir = path.join(p.directory, 'content-scripts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(p.directory, 'manifest.json'), JSON.stringify(fixture(p)));
  for (const file of Object.keys(p.scripts)) fs.writeFileSync(path.join(dir, file), '// mock');
  verifyExtension(p, '1.2.3');
  fs.writeFileSync(path.join(dir, 'flow.js'), '// stale');
  assert.throws(() => verifyExtension(p, '1.2.3'), /Unexpected Flow script/);
});
