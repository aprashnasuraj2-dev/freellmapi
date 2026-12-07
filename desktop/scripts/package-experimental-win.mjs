import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const marker = JSON.parse(readFileSync(path.join(root, 'build', 'build-channel.json'), 'utf8'));
if (marker.channel !== 'experimental') throw Error('Refusing to package a stable desktop bundle as freellm-suraj.');
for (const file of ['build/main.mjs','build/server.mjs','build/preload.cjs','client-dist/index.html']) {
  if (!existsSync(path.join(root,file))) throw Error('Missing build input: ' + file);
}
// Clean only the dedicated experimental output directory, never stable output.
rmSync(path.join(root,'dist-experimental'), { recursive:true, force:true, maxRetries:3, retryDelay:200 });
const cli = path.join(root,'node_modules','electron-builder','out','cli','cli.js');
if (!existsSync(cli)) throw Error('Install desktop dependencies before packaging.');
const result = spawnSync(process.execPath,[cli,'--config','electron-builder.experimental.yml','--win','--x64','--publish','never'],{ cwd:root, stdio:'inherit', env:process.env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
