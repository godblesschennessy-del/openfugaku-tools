import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_SUITES, planSuites, selectSuites } from './changes.ts';

await test('main pushes and missing bases always fail open to all suites', () => {
  assert.deepEqual(planSuites('', false), ALL_SUITES);
  assert.deepEqual(planSuites(undefined, true), ALL_SUITES);
});

await test('docs-only PRs skip all heavy compiled suites', () => {
  const plan = selectSuites(['README.md', 'CI.md', 'docs/architecture.md']);
  assert(Object.values(plan).every((v) => v === false));
});

await test('web-only PRs run only JavaScript quality and tests', () => {
  const plan = selectSuites(['apps/web/src/routes/index.tsx']);
  assert.equal(plan.javascript_quality, true);
  assert.equal(plan.javascript_tests, true);
  assert.equal(plan.rust_tests, false);
  assert.equal(plan.python_tests, false);
  assert.equal(plan.desktop_app, false);
});

await test('Python-only PRs skip Rust test shards and JavaScript suites', () => {
  const plan = selectSuites(['bindings/python/python/fujimod/usb.py']);
  assert.equal(plan.python_quality, true);
  assert.equal(plan.python_tests, true);
  assert.equal(plan.rust_quality, true);
  assert.equal(plan.rust_tests, false);
  assert.equal(plan.javascript_tests, false);
});

await test('shared manifest or workflow changes fail open to every suite', () => {
  for (const file of ['Cargo.toml', 'mise.toml', '.github/workflows/checks.yml', 'scripts/ci/lint.ts']) {
    assert.deepEqual(selectSuites([file]), ALL_SUITES, file);
  }
});
