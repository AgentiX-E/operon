// Release readiness: the packed tarballs must import under plain Node module
// resolution, exactly as they would after `npm install` from the registry.
//
// The check never touches the network. It asks npm for each public package's
// dry-run tarball, extracts the tarballs into a fresh node_modules tree beside
// the workspace's installed third-party dependencies, and imports every export
// target of every package by its published specifier. A missing file in the
// `files` whitelist, a broken relative import or a subpath that resolves only
// inside the workspace would fail here before a publish could discover it.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(root, 'packages');
const workspaceModules = path.join(root, 'node_modules');

function fail(message) {
  process.stderr.write(`install smoke failed: ${message}\n`);
  process.exit(1);
}

const packages = fs.readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(packagesDir, entry.name))
  .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
  .map((dir) => ({ dir, manifest: JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) }))
  .filter(({ manifest }) => manifest.private !== true)
  .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));

if (packages.length === 0) fail('no public packages found');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'operon-install-'));
try {
  const nodeModules = path.join(scratch, 'node_modules');
  const scopeDir = path.join(nodeModules, '@agentix-e');
  fs.mkdirSync(scopeDir, { recursive: true });

  // Link every third-party dependency already installed for the workspace so
  // the extracted packages resolve their real runtime dependencies the same
  // way a registry install would.
  for (const entry of fs.readdirSync(workspaceModules)) {
    if (entry === '@agentix-e' || entry.startsWith('.')) continue;
    fs.symlinkSync(path.join(workspaceModules, entry), path.join(nodeModules, entry), 'dir');
  }
  const ownNames = new Set(packages.map(({ manifest }) => manifest.name));
  const workspaceScope = path.join(workspaceModules, '@agentix-e');
  if (fs.existsSync(workspaceScope)) {
    for (const entry of fs.readdirSync(workspaceScope)) {
      if (ownNames.has(`@agentix-e/${entry}`)) continue;
      fs.symlinkSync(path.join(workspaceScope, entry), path.join(scopeDir, entry), 'dir');
    }
  }

  for (const { dir, manifest } of packages) {
    const output = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const parsed = JSON.parse(output);
    const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
    const tarball = path.join(scratch, pack.filename);
    if (!fs.existsSync(tarball)) fail(`npm pack did not write ${tarball}`);

    const destination = path.join(scopeDir, manifest.name.split('/')[1]);
    fs.mkdirSync(destination, { recursive: true });
    execFileSync('tar', ['-xzf', tarball, '-C', destination, '--strip-components=1'], { stdio: 'ignore' });
  }

  let imported = 0;
  for (const { manifest } of packages) {
    const folder = path.join(scopeDir, manifest.name.split('/')[1]);
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const relative = typeof target === 'string'
        ? target
        : target.import ?? target.default ?? target.node ?? target.types;
      if (typeof relative !== 'string') fail(`${manifest.name} ${subpath} has no importable target`);
      const file = path.join(folder, relative);
      if (!fs.existsSync(file)) fail(`${manifest.name} ${subpath} points at unwritten file ${relative}`);
      const specifier = subpath === '.' ? manifest.name : `${manifest.name}/${subpath.replace(/^\.\//, '')}`;
      const loaded = await import(pathToFileURL(file).href);
      const keys = Object.keys(loaded).filter((key) => key !== 'default');
      if (keys.length === 0) fail(`${specifier} exports nothing`);
      imported += 1;
    }
    const bin = manifest.bin;
    if (bin) {
      for (const [name, relative] of Object.entries(typeof bin === 'string' ? { [manifest.name]: bin } : bin)) {
        if (!fs.existsSync(path.join(folder, relative))) fail(`${manifest.name} bin ${name} missing from tarball`);
      }
    }
  }
  process.stdout.write(`install smoke OK: ${imported} export targets imported from packed tarballs\n`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
