/** Check every maintained TypeScript entry point, including both Wasm ABIs. */
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const compiler = resolve(root, 'node_modules/typescript/bin/tsc');
const bindings = resolve(root, 'bindings/javascript');

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    phase: { type: 'string', default: 'all' },
  },
});

if (!['all', 'standalone', 'testing', 'production'].includes(values.phase))
  throw new Error(`Invalid --phase value: ${values.phase}`);

function run(args: string[], directory = root): void {
  const result = spawnSync(process.execPath, args, { cwd: directory, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function checkMany(configs: string[]): Promise<void> {
  const limit = Math.max(1, availableParallelism());
  const queue = [...configs];
  let failed = false;
  const worker = async () => {
    while (queue.length > 0 && !failed) {
      const config = queue.shift()!;
      const code = await new Promise<number>((resolveCode, reject) => {
        const child = spawn(process.execPath, [compiler, '--noEmit', '-p', config], {
          cwd: root,
          stdio: 'inherit',
        });
        child.on('error', reject);
        child.on('close', (status) => resolveCode(status ?? 1));
      });
      if (code !== 0) failed = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, configs.length) }, worker));
  if (failed) process.exit(1);
}

if (values.phase === 'all' || values.phase === 'standalone') {
  await checkMany([
    'tsconfig.json',
    'scripts/ci/tsconfig.json',
    'scripts/assets/tsconfig.json',
    'scripts/cloudflare/tsconfig.json',
    'scripts/distribution/tsconfig.json',
    'crates/usb-proxy/web/tsconfig.json',
    'apps/usb-sharing/tsconfig.json',
  ]);
}

if (values.phase === 'all' || values.phase === 'testing') {
  // The instrumented build exposes synthetic endpoints that production omits.
  // Check its tests while those generated declarations are available.
  run(['scripts/build.ts', '--testing'], bindings);
  run([compiler], bindings);
  run([compiler, '-p', 'tsconfig.emulator.json'], bindings);
  await checkMany([
    'crates/usb-proxy/web/tsconfig.tests.json',
    'apps/usb-sharing/tsconfig.tests.json',
    'apps/usb-sharing/tsconfig.browser.json',
    'bindings/javascript/tsconfig.types.json',
    'bindings/javascript/tsconfig.scripts.json',
    'bindings/javascript/tsconfig.testing.json',
  ]);
}

if (values.phase === 'all' || values.phase === 'production') {
  run(['scripts/build.ts'], bindings);
  run([compiler], bindings);
  run([compiler, '-p', 'tsconfig.emulator.json'], bindings);
  await checkMany([
    'bindings/javascript/tsconfig.types.json',
    'bindings/javascript/tsconfig.scripts.json',
    'packages/emulator-ui/tsconfig.json',
    'apps/web/tsconfig.json',
  ]);
}
