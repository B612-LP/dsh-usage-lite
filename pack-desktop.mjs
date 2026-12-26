// Give every desktop release its own ESM module URLs, including relative imports.
// Re-enabling a bundle alone does not evict the previous Host module graph.
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = import.meta.dirname;
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const release = `host-${pkg.version}`;
const dest = resolve(process.argv[2] ?? join(homedir(), '.dsh/local-releases', `usage-lite-${pkg.version}`));
await mkdir(dest, { recursive: true });
const stage = await mkdtemp(join(dest, 'build-'));
await mkdir(join(stage, release));
for (const file of [...pkg.files, 'README.md']) {
  const folder = file.endsWith('.mjs') ? join(stage, release) : stage;
  if (file === 'cordis.patch.yml') {
    // Local desktop tarballs only. A bare specifier can resolve to the checkout
    // in the Host's working directory instead of the installed profile package.
    const entry = pathToFileURL(join(stage, release, 'index.mjs'));
    const patch = await readFile(join(root, file), 'utf8');
    // A changed module URL on the same Cordis row can leave its old fiber
    // running. A release-specific row lets profile reconciliation drain that
    // fiber and mount the new one in the same install, without a disable step.
    const row = `usage-lite-${pkg.version.replaceAll('.', '-')}`;
    if (!patch.includes('id: usage-lite\n') || !patch.includes('"dsh-usage-lite"')) throw new Error('Unexpected usage-lite patch');
    await writeFile(join(stage, file), patch.replace('id: usage-lite\n', `id: ${row}\n`)
      .replace('"dsh-usage-lite"', JSON.stringify(entry.href)));
  } else await copyFile(join(root, file), join(folder, file));
}
pkg.files = [release, 'client.js', 'cordis.patch.yml'];
pkg.main = pkg.exports['.'] = `./${release}/index.mjs`;
await writeFile(join(stage, 'package.json'), JSON.stringify(pkg, null, 2));
execFileSync('npm', ['pack', '--pack-destination', dest], { cwd: stage, stdio: 'inherit' });
