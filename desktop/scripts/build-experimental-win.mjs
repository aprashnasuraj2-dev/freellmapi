import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = fileURLToPath(new URL('../..', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm --prefix desktop run dist:win:experimental.');
const env = { ...process.env, FREEAPI_BUILD_CHANNEL: 'experimental' };
function run(cwd, ...args) {
  const result = spawnSync(process.execPath, [npm, ...args], { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
run(root, 'run', 'build', '-w', 'client');
run(desktop, 'run', 'build:all');
run(desktop, 'run', 'stage:client');
run(desktop, 'run', 'package:win:experimental');
