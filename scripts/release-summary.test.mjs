import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize } from './release-summary.mjs';

test('release notes separate features and fixes from both forms of version commit', () => {
  const sha = 'f'.repeat(40);
  const log = ['feat(flow): outline', 'fix: retry', 'docs: <details>',
    'chore: bump version to 0.3.32', 'chore(release): prepare v0.3.31 — retry']
    .map(line => sha + '\t' + line).join('\n');
  const [summary, versions] = summarize(log).split('<details>');
  assert.match(summary, /功能[\s\S]+outline[\s\S]+修复[\s\S]+retry/);
  assert.ok(!summary.includes('0.3.3') && summary.includes('\\<details\\>'));
  for (const version of ['0.3.31', '0.3.32']) assert.ok(versions.includes('v' + version + ' · ' + sha));
});
