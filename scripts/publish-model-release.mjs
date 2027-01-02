#!/usr/bin/env node
// Model release helper: validates a descriptor, verifies a built archive
// against the descriptor's archive digest, optionally fetches and verifies
// the pinned upstream files, and creates an immutable GitHub release asset.
//
// Modes:
//   --dry-run                  print the release plan and exit 0 (default)
//   --download <dir>           fetch every descriptor file at the pinned
//                              revision, verify bytes and SHA-256, write to dir
//   --execute                  run `gh release create` after verification
//
// Immutable tags (`<modelId>-<revision12>`) are never clobbered; `--force`
// is accepted only for `rolling-` tags. The script prints one JSON object and
// never echoes tokens: authentication comes from the ambient `gh` session.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const options = {
    model: null, modelsDir: join(ROOT, 'models'), archive: null, tag: null,
    dryRun: true, execute: false, force: false, download: null, baseUrl: 'https://huggingface.co',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--dry-run') { options.dryRun = true; continue; }
    if (raw === '--execute') { options.execute = true; options.dryRun = false; continue; }
    if (raw === '--force') { options.force = true; continue; }
    const take = () => {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0) throw new Error(`argument ${raw} needs a value`);
      index += 1;
      return value;
    };
    if (raw === '--model') options.model = take();
    else if (raw === '--models-dir') options.modelsDir = resolve(take());
    else if (raw === '--archive') options.archive = resolve(take());
    else if (raw === '--tag') options.tag = take();
    else if (raw === '--download') options.download = resolve(take());
    else if (raw === '--base-url') options.baseUrl = take();
    else throw new Error(`unknown argument ${raw}`);
  }
  return options;
}

function emit(payload, code) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = code;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    emit({ ok: false, code: 'E_MODEL_RELEASE_ARGS', message: error.message }, 2);
    return;
  }
  if (options.model === null) {
    emit({ ok: false, code: 'E_MODEL_RELEASE_ARGS', message: '--model is required' }, 2);
    return;
  }
  let descriptors;
  try {
    const specs = await import(pathToFileURL(join(ROOT, 'packages', 'specs', 'dist', 'index.js')).href);
    const file = join(options.modelsDir, `${options.model}.descriptor.json`);
    descriptors = specs.normalizeModelDescriptor(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    emit({ ok: false, code: 'E_MODEL_RELEASE_CONFIG', message: error.message }, 1);
    return;
  }
  if (options.download !== null) {
    const base = options.baseUrl.replace(/\/+$/, '');
    mkdirSync(options.download, { recursive: true });
    const written = [];
    for (const file of descriptors.files) {
      const url = `${base}/${descriptors.source.repo}/resolve/${descriptors.source.revision}/${file.path}`;
      let bytes;
      try {
        const response = await fetch(url, { redirect: 'follow' });
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        emit({ ok: false, code: 'E_MODEL_RELEASE_DOWNLOAD', message: `download failed for ${file.path}: ${error.message}` }, 1);
        return;
      }
      if (bytes.byteLength !== file.bytes) {
        emit({ ok: false, code: 'E_MODEL_RELEASE_CHECKSUM', message: `byte mismatch for ${file.path}` }, 1);
        return;
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== file.sha256) {
        emit({ ok: false, code: 'E_MODEL_RELEASE_CHECKSUM', message: `SHA-256 mismatch for ${file.path}` }, 1);
        return;
      }
      const target = join(options.download, ...file.path.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      written.push({ path: file.path, bytes: file.bytes, sha256: file.sha256 });
    }
    emit({ ok: true, mode: 'download', modelId: descriptors.modelId, files: written }, 0);
    return;
  }
  let archiveDigest = null;
  let archiveBytes = null;
  if (options.archive !== null) {
    let bytes;
    try {
      bytes = readFileSync(options.archive);
    } catch (error) {
      emit({ ok: false, code: 'E_MODEL_RELEASE_CONFIG', message: `archive could not be read: ${error.message}` }, 1);
      return;
    }
    archiveBytes = bytes.byteLength;
    archiveDigest = createHash('sha256').update(bytes).digest('hex');
    if (descriptors.archive !== undefined) {
      if (archiveBytes !== descriptors.archive.bytes) {
        emit({ ok: false, code: 'E_MODEL_RELEASE_CHECKSUM', message: `archive byte count ${archiveBytes} != ${descriptors.archive.bytes}` }, 1);
        return;
      }
      if (archiveDigest !== descriptors.archive.sha256) {
        emit({ ok: false, code: 'E_MODEL_RELEASE_CHECKSUM', message: 'archive SHA-256 does not match the descriptor' }, 1);
        return;
      }
    }
  }
  const tag = options.tag ?? `${descriptors.modelId}-${descriptors.source.revision.slice(0, 12)}`;
  const rolling = tag.startsWith('rolling-');
  if (options.force && !rolling) {
    emit({ ok: false, code: 'E_MODEL_RELEASE_TAG', message: 'immutable release tags cannot be forced; use a rolling- tag' }, 1);
    return;
  }
  const assets = options.archive === null ? [] : [options.archive];
  const command = ['release', 'create', tag, ...assets, '--title', `${descriptors.modelId} ${descriptors.source.revision.slice(0, 12)}`];
  if (options.force && rolling) command.push('--clobber');
  const plan = {
    ok: true,
    mode: options.dryRun ? 'dry-run' : 'execute',
    modelId: descriptors.modelId,
    revision: descriptors.source.revision,
    tag,
    immutable: !rolling,
    force: options.force,
    archiveVerified: options.archive !== null && descriptors.archive !== undefined,
    archiveSha256: archiveDigest,
    archiveBytes,
    assets,
    command: ['gh', ...command],
  };
  if (options.dryRun) {
    emit(plan, 0);
    return;
  }
  if (assets.length === 0) {
    emit({ ok: false, code: 'E_MODEL_RELEASE_CONFIG', message: '--archive is required with --execute' }, 1);
    return;
  }
  const result = spawnSync('gh', command, { encoding: 'utf8' });
  if (result.status !== 0) {
    emit({ ...plan, ok: false, code: 'E_MODEL_RELEASE_FAILED', message: (result.stderr || result.stdout || 'gh failed').trim() }, 1);
    return;
  }
  emit({ ...plan, ok: true, stdout: (result.stdout || '').trim() }, 0);
}

await main();
