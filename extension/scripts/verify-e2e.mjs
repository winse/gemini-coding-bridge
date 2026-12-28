export const coreTests = {
  'gemini_home_send.spec.ts': ['sends the first multiline workbench task exactly once on the Gemini home page'],
  'workbench_share_and_image_splice.spec.ts': [
    'scroll-expands turns and double-click copies a crisp long PNG',
    'hands off a PNG and reuses the local mock editor window',
  ],
  'bridge.spec.ts': ['executes real file read, preview/approval diff edit, failing->passing test run, and captures UI screenshots'],
  'setup.spec.ts': ['completes full one-page preparation, parameter filling, CLI self-registration, and live Host handshake'],
  'subagent_workbench.spec.ts': [
    'renders V3 parallel subagent fleet card, consolidated subagent approval badge, background job stream, and worktree merge drill-down',
    'resumes a waiting subagent after switching conversations and delivers its result once',
    'holds a completed subagent result while away and delivers it only to the original conversation',
  ],
};

function specs(suite) {
  return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)];
}

export function verifyCoreReport(report, listOnly = false) {
  const discovered = specs(report);
  const failures = [];
  let executed = 0;
  for (const [file, titles] of Object.entries(coreTests)) {
    for (const title of titles) {
      const matches = discovered.filter(spec => spec.file === file && spec.title === title);
      const tests = matches.flatMap(spec => spec.tests);
      if (matches.length !== 1 || tests.length !== 1) {
        failures.push(`${file}: expected one "${title}", found ${tests.length}`);
        continue;
      }
      if (listOnly) continue;
      const [test] = tests;
      const statuses = (test.results ?? []).map(result => result.status);
      if (test.expectedStatus !== 'passed' || statuses.length !== 1 || statuses[0] !== 'passed') {
        const reason = (test.annotations ?? []).map(annotation => annotation.description).filter(Boolean).join(', ');
        failures.push(`${title}: ${statuses.join(', ') || 'not executed'} ${reason}`);
      } else {
        executed++;
      }
    }
  }
  if (failures.length || (!listOnly && !executed)) {
    throw new Error('Core E2E checks failed\n' + failures.join('\n'));
  }
  console.log(`Core E2E: ${discovered.length} discovered, ${executed} passed${listOnly ? ' (list only)' : ''}`);
}
