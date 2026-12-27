import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreTests, verifyCoreReport } from './verify-e2e.mjs';

function passingReport() {
  return {
    suites: Object.entries(coreTests).map(([file, titles]) => ({
      specs: titles.map(title => ({
        file, title,
        tests: [{ expectedStatus: 'passed', results: [{ status: 'passed' }], annotations: [] }],
      })),
    })),
  };
}

test('requires one successful execution of every named case', () => {
  verifyCoreReport(passingReport());
  const report = passingReport();
  report.suites[0].specs.splice(0, 1);
  assert.throws(() => verifyCoreReport(report), /found 0/);
  assert.throws(() => verifyCoreReport({ suites: [] }), /found 0/);
});

test('list mode does not count as execution', () => {
  const report = passingReport();
  report.suites[0].specs[0].tests[0].results = [];
  verifyCoreReport(report, true);
  assert.throws(() => verifyCoreReport(report), /not executed/);
});

test('rejects an assertion failure, even an expected failure or a successful retry', () => {
  const report = passingReport();
  const run = report.suites[0].specs[0].tests[0];
  run.results = [{ status: 'failed' }];
  assert.throws(() => verifyCoreReport(report), /failed/);
  run.expectedStatus = 'failed';
  assert.throws(() => verifyCoreReport(report), /failed/);
  run.expectedStatus = 'passed';
  run.results.push({ status: 'passed' });
  assert.throws(() => verifyCoreReport(report), /failed, passed/);
});

test('reports why a required test was skipped', () => {
  const report = passingReport();
  const run = report.suites[0].specs[0].tests[0];
  run.expectedStatus = 'skipped';
  run.results = [{ status: 'skipped' }];
  run.annotations = [{ type: 'skip', description: 'fixture missing' }];
  assert.throws(() => verifyCoreReport(report), /skipped fixture missing/);
});
