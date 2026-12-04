import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, opts);
if (run('git', ['status', '--porcelain']).toString().trim()) throw new Error('release:dsh requires a clean working tree');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('release:dsh requires a numeric x.y.z version');
run('npm', ['version', 'patch', '--no-git-tag-version', '--ignore-scripts'], { stdio: 'inherit' });
run('git', ['add', 'package.json', 'package-lock.json'], { stdio: 'inherit' });
run('git', ['commit', '-m', 'chore: release patch'], { stdio: 'inherit' });
