// 用 esbuild 把 TS 入口打成 npm 包使用的 dist/mainchat-host.js 与 dist/daemon.js。
// 部署走 release-package.ts 的候生产物；这里只服务 npm pack / 私有 registry。
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const peers = Object.keys(pkg.peerDependencies ?? {});
await mkdir(join(root, 'dist'), { recursive: true });
const [hostResult, daemonResult] = await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: ['src/mainchat-host.ts'],
    outfile: 'dist/mainchat-host.js',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    legalComments: 'external',
    external: peers.flatMap((name) => [name, `${name}/*`]),
    metafile: true,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['src/daemon-entry.ts'],
    outfile: 'dist/daemon.js',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    legalComments: 'external',
    external: peers.flatMap((name) => [name, `${name}/*`]),
    metafile: true,
  }),
]);
const outputs = [
  ...Object.entries(hostResult.metafile.outputs),
  ...Object.entries(daemonResult.metafile.outputs),
].map(([file, meta]) => `${file} ${meta.bytes}B`);
console.log(`build: ${outputs.join(', ')}`);
