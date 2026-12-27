import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coreTests, verifyCoreReport } from './verify-e2e.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const args = process.argv.slice(2);
const core = args[0] === '--core';
const report = join(root, 'playwright-report', 'core.json');
if (core) {
  rmSync(report, { force: true });
  args.splice(0, 1, ...Object.keys(coreTests), '--grep-invert', '@external');
}
const run = spawnSync(process.execPath, [cli, 'test', ...args], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    // Specs live outside extension/. Playwright's workers need the same resolution path.
    NODE_PATH: [join(root, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(delimiter),
    ...(core ? { GCB_E2E_REPORT: report } : {}),
  },
});
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
if (core && run.status === 0) {
  verifyCoreReport(JSON.parse(readFileSync(report, 'utf8')), args.includes('--list'));
}
