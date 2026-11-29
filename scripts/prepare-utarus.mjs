import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Utarus 4.2.58 loads the full account state for profile-only requests.
// This backport applies to the installed runtime, including slim deploys.
const directory = fileURLToPath(new URL('../node_modules/utarus/', import.meta.url));
const version = JSON.parse(readFileSync(new URL('../node_modules/utarus/package.json', import.meta.url), 'utf8')).version;
if (version === '4.2.58') {
  const diff = readFileSync(new URL('./utarus-profile-reads.patch', import.meta.url));
  function apply(...flags) {
    const result = spawnSync('patch', ['--force', '--fuzz=0', '-p1', ...flags], { cwd: directory, input: diff, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  }
  if (apply('--dry-run', '--reverse').status !== 0) {
    const check = apply('--dry-run', '--forward');
    if (check.status !== 0) throw new Error(check.stdout + check.stderr);
    const result = apply('--forward');
    if (result.status !== 0) throw new Error(result.stdout + result.stderr);
  }
}
