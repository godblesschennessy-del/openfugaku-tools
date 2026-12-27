/** Map changed files on a PR to the CI suites they can affect (T3 Code pattern).
 *  Fails open (runs all suites) on main pushes, shared manifest/workflow edits, or diff errors.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export interface SuitePlan {
  rust_quality: boolean;
  rust_tests: boolean;
  rust_doc_tests: boolean;
  desktop_app: boolean;
  python_quality: boolean;
  python_tests: boolean;
  javascript_quality: boolean;
  javascript_tests: boolean;
}

export const ALL_SUITES: SuitePlan = {
  rust_quality: true,
  rust_tests: true,
  rust_doc_tests: true,
  desktop_app: true,
  python_quality: true,
  python_tests: true,
  javascript_quality: true,
  javascript_tests: true,
};

const NONE_SUITES: SuitePlan = {
  rust_quality: false,
  rust_tests: false,
  rust_doc_tests: false,
  desktop_app: false,
  python_quality: false,
  python_tests: false,
  javascript_quality: false,
  javascript_tests: false,
};

const GLOBAL_FILES = new Set([
  'Cargo.toml',
  'Cargo.lock',
  'mise.toml',
  'mise.lock',
  'pyproject.toml',
  'uv.lock',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'rust-toolchain',
  'rust-toolchain.toml',
  'vite.config.ts',
  'tsconfig.json',
]);

const GLOBAL_PREFIXES = ['.cargo/', '.github/workflows/', '.github/actions/', 'scripts/ci/'];

export function selectSuites(files: string[]): SuitePlan {
  const plan: SuitePlan = { ...NONE_SUITES };
  for (const raw of files) {
    const file = raw.trim();
    if (!file) continue;
    // Pure documentation edits never affect compiled code or test suites.
    if (/\.md$/i.test(file) || file.startsWith('docs/')) continue;
    if (GLOBAL_FILES.has(file) || GLOBAL_PREFIXES.some((p) => file.startsWith(p)))
      return { ...ALL_SUITES };

    // Companion-only changes are handled by companion-plan.
    if (file.startsWith('apps/companion/')) continue;

    if (file.startsWith('apps/web/') || file.startsWith('apps/usb-sharing/') || file.startsWith('packages/camera-icons/')) {
      plan.javascript_quality = true;
      plan.javascript_tests = true;
    } else if (file.startsWith('packages/emulator-ui/') || file.startsWith('apps/emulator-gui/')) {
      plan.javascript_quality = true;
      plan.rust_quality = true;
      plan.desktop_app = true;
    } else if (file.startsWith('bindings/javascript/')) {
      plan.javascript_quality = true;
      plan.javascript_tests = true;
      plan.python_quality = true; // python-binding-types reads JS declarations
      plan.rust_quality = true;
    } else if (file.startsWith('bindings/python/')) {
      plan.python_quality = true;
      plan.python_tests = true;
      plan.rust_quality = true;
    } else if (file.startsWith('bindings/generator/')) {
      plan.rust_quality = true;
      plan.rust_tests = true;
      plan.python_quality = true;
      plan.python_tests = true;
      plan.javascript_quality = true;
      plan.javascript_tests = true;
    } else if (file.startsWith('catalog/') || file.startsWith('configurations/')) {
      plan.rust_quality = true;
      plan.rust_tests = true;
      plan.python_quality = true;
      plan.python_tests = true;
      plan.javascript_tests = true;
    } else if (file.startsWith('crates/')) {
      plan.rust_quality = true;
      plan.rust_tests = true;
      plan.rust_doc_tests = true;
      plan.desktop_app = true;
      plan.python_quality = true;
      plan.python_tests = true;
      plan.javascript_quality = true;
      plan.javascript_tests = true;
    } else if (file.endsWith('.py')) {
      plan.python_quality = true;
      plan.python_tests = true;
    } else if (/\.(ts|mts|js|mjs|json|css|html|svelte|tsx)$/.test(file)) {
      plan.javascript_quality = true;
      plan.javascript_tests = true;
    } else {
      // Unknown top-level asset/script: fail open.
      return { ...ALL_SUITES };
    }
  }
  return plan;
}

export function planSuites(base?: string, isPr = false): SuitePlan {
  // Pushes to main always run every check.
  if (!isPr || !base) return { ...ALL_SUITES };
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD'], {
      encoding: 'utf8',
    });
    const files = out.split('\0').filter(Boolean);
    if (files.length === 0) return { ...ALL_SUITES };
    return selectSuites(files);
  } catch (error) {
    console.warn('Could not diff PR against base; failing open and running all suites.', error);
    return { ...ALL_SUITES };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const base = process.argv[2] || '';
  const isPr = Boolean(base);
  for (const [k, v] of Object.entries(planSuites(base, isPr))) console.log(`${k}=${v}`);
}
