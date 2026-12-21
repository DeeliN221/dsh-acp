// Usage: node scripts/release-package.ts --out <nonexistent dir> --core <core product dir> --esbuild <abs esbuild lib/main.js> --commit <sha>
import { mkdir, readFile, readdir, writeFile, cp, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** One verified registry dependency: the lock facts checked against the fetched bytes. */
interface Provenance {
  readonly name: string;
  readonly version: string;
  readonly source: string;
  readonly integrity: string;
  readonly sha256: string;
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = (m: string) => { console.error('release-package: ' + m); process.exit(1); };
const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
for (const k of ['out', 'core', 'esbuild', 'commit']) if (!args[k]) fail(`missing --${k}`);
const out = path.resolve(args.out), core = path.resolve(args.core);
if (existsSync(out)) fail('output directory already exists: ' + out);
if (!path.isAbsolute(args.esbuild) || !existsSync(args.esbuild)) fail('--esbuild must be an existing absolute path');
for (const f of ['offline-install.ts', 'startup-observer.ts']) if (!existsSync(path.join(core, f))) fail(`core product dir lacks ${f}`);
if (!/^[0-9a-f]{40}$/.test(args.commit)) fail('--commit must be a full 40-hex sha');
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const run = (cmd: string, a: readonly string[], o: ExecFileSyncOptions = {}) => execFileSync(cmd, a, { stdio: ['ignore', 'inherit', 'inherit'], ...o });

const source = path.join(out, 'build-source'), stage = path.join(out, 'candidate', 'package'), product = path.join(out, 'candidate', 'product');
await mkdir(out);
await mkdir(source);
// Frozen commit only; npm ci runs in the isolated copy, never in the repository.
const archiveSource = execFileSync('git', ['-C', repo, 'archive', '--format=tar', args.commit], { maxBuffer: 64 * 1024 * 1024 });
execFileSync('tar', ['-x', '-C', source], { input: archiveSource });
run('npm', ['ci', '--ignore-scripts', '--omit=dev', '--legacy-peer-deps'], { cwd: source });

const pkg = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
const lockBytes = await readFile(path.join(source, 'package-lock.json'));
const lock = JSON.parse(lockBytes.toString('utf8'));
await mkdir(stage, { recursive: true });
await mkdir(path.join(product, 'payloads'), { recursive: true });
await mkdir(path.join(product, 'sources'));
// esbuild is loaded from the absolute path the caller passes, so it is typed by its published API.
const esbuild = await import(pathToFileURL(args.esbuild).href) as typeof import('esbuild');
const peers = Object.keys(pkg.peerDependencies || {});
const result = await esbuild.build({
  absWorkingDir: source, entryPoints: ['src/mainchat-host.ts'], outdir: path.join(stage, 'src'),
  bundle: true, splitting: true, platform: 'node', format: 'esm', target: 'node24', outExtension: { '.js': '.ts' },
  external: peers.flatMap((p) => [p, p + '/*']), metafile: true, legalComments: 'external',
});
// npm ci preserves nested versions. Match the innermost package root to its exact lock entry.
const bundled = new Set<string>();
for (const input of Object.keys(result.metafile.inputs)) {
  const relative = path.relative(source, path.resolve(source, input)).split(path.sep).join('/');
  if (relative.startsWith('../') || path.isAbsolute(relative)) fail('bundle input outside build source: ' + input);
  if (!relative.startsWith('node_modules/')) {
    if (relative.includes('/node_modules/')) fail('unexpected dependency location: ' + input);
    continue;
  }
  const root = relative.match(/^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+/u)?.[0];
  if (!root || relative.slice(root.length).includes('node_modules/')) fail('unrecognized dependency path: ' + input);
  bundled.add(root.slice(0, -1));
}
for (const name of Object.keys(pkg.dependencies || {})) {
  if (!bundled.has('node_modules/' + name)) fail('expected dependency absent from bundle ' + name);
}
const provenance: Provenance[] = [];
for (const location of [...bundled].sort()) {
  const name = location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const dir = path.join(source, location);
  const x = lock.packages[location];
  if (!x?.resolved?.startsWith('https://registry.npmjs.org/') || !x.integrity?.startsWith('sha512-')) {
    fail('lock lacks official registry URL/sha512 for ' + location);
  }
  const installed = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  if (installed.name !== name || installed.version !== x.version) fail('installed package differs from lock: ' + location);
  const res = await fetch(x.resolved, { redirect: 'error' });
  if (!res.ok) fail(`fetch failed ${location} ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== x.integrity) fail('SRI mismatch ' + location);
  provenance.push({ name, version: x.version, source: x.resolved, integrity: x.integrity, sha256: sha(bytes) });

  const files = (await readdir(dir, { withFileTypes: true })).filter(file => file.isFile());
  const licenses = files.filter(file => /^(?:licen[cs]e|copying)(?:[.-].+)?$/i.test(file.name));
  if (!licenses.length) fail('missing license for ' + location);
  // Preserve existing top-level license paths without conflating nested installations.
  const destination = path.join(stage, 'licenses', location.slice('node_modules/'.length));
  await mkdir(destination, { recursive: true });
  for (const file of [...licenses, ...files.filter(file => /^notice(?:[.-].+)?$/i.test(file.name))]) {
    await copyFile(path.join(dir, file.name), path.join(destination, file.name));
  }
}
const external = new Set<string>();
for (const o of Object.values(result.metafile.outputs)) for (const imp of o.imports) {
  if (!imp.external) continue;
  const ok = imp.path.startsWith('node:') || builtinModules.includes(imp.path) || peers.some((p) => imp.path === p || imp.path.startsWith(p + '/'));
  if (!ok) fail('unexpected external import ' + imp.path);
  external.add(imp.path);
}
await writeFile(path.join(out, 'metafile.json'), JSON.stringify(result.metafile, null, 2));
for (const f of ['cordis.patch.yml', 'README.md', 'examples', 'LICENSE']) await cp(path.join(source, f), path.join(stage, f), { recursive: true });
await copyFile(path.join(source, 'src/mainchat-client.js'), path.join(stage, 'src/mainchat-client.js'));
// Host peers stay peers: resolved from the installed Host, no registry fallback.
delete pkg.dependencies; delete pkg.devDependencies; delete pkg.scripts;
// 暂存树里是 esbuild 打出的 .mjs 与直接复制的客户端入口，导出必须指向它们。
pkg.main = './src/mainchat-host.ts';
pkg.exports = { '.': './src/mainchat-host.ts', './client': './src/mainchat-client.js', './package.json': './package.json' };
pkg.files = ['src', 'licenses', 'cordis.patch.yml', 'README.md', 'examples', 'LICENSE'];
await writeFile(path.join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

const payload = path.join(product, 'payloads', 'plugin.tgz');
run('tar', ['-czf', payload, '-C', path.join(out, 'candidate'), 'package']);
const pbytes = await readFile(payload), digest = sha(pbytes), id = sha(Buffer.from(`${pkg.name}@${pkg.version}:${digest}`));
for (const f of ['offline-install.ts', 'startup-observer.ts']) await copyFile(path.join(core, f), path.join(product, f));
await writeFile(path.join(product, 'sources', 'pnpm-lock.yaml'), lockBytes); // fixed path required by the installer; bytes are the npm lock
const g = {
  schemaVersion: 1, sourceCommit: args.commit, lockFile: 'sources/pnpm-lock.yaml', lockSha256: sha(lockBytes),
  installerSha256: sha(await readFile(path.join(product, 'offline-install.ts'))),
  observerSha256: sha(await readFile(path.join(product, 'startup-observer.ts'))),
  nodes: [{ id, locator: `${pkg.name}@${pkg.version}`, name: pkg.name, version: pkg.version, archivePrefix: 'package', artifact: 'payloads/plugin.tgz', sha256: digest, bytes: pbytes.length, source: { kind: 'bundle', provenance } }],
  targets: [{ id: 'node24', platform: 'any', arch: 'any', roots: { [pkg.name]: id }, fallbacks: {}, packages: { [id]: { dependencies: {} } } }],
};
await writeFile(path.join(product, 'product-closure.json'), JSON.stringify(g, null, 2) + '\n');
const tarName = 'dsh-acp-candidate.tar.gz';
run('tar', ['-czf', path.join(out, tarName), '-C', path.join(out, 'candidate'), 'product']);
const archive = await readFile(path.join(out, tarName));
const manifest = {
  status: 'candidate-unverified', sourceCommit: args.commit, archiveSha256: sha(archive), payloadSha256: digest, provenance,
  peerRequirements: pkg.peerDependencies, externalImports: [...external].sort(), esbuild: esbuild.version,
  installerSha256: g.installerSha256, observerSha256: g.observerSha256,
  graphSha256: sha(await readFile(path.join(product, 'product-closure.json'))), platformRuntimeVerified: [],
};
const mpath = path.join(out, 'release-manifest.json');
await writeFile(mpath, JSON.stringify(manifest, null, 2) + '\n');
await writeFile(path.join(out, 'SHA256SUMS'), `${sha(archive)}  ${tarName}\n${sha(await readFile(mpath))}  release-manifest.json\n`);
console.log(JSON.stringify(manifest, null, 2));
