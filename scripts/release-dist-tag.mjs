#!/usr/bin/env node
// Select and validate the npm dist-tag for `npm stage publish --tag` in CI.
// Prereleases go to `next`; stable releases go to `latest`; non-monotonic
// versions fail loudly instead of silently staging a rollback on `latest`.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ReleasePolicyError,
  parseDistTags,
  selectStageDistTag,
} from './release-policy.mjs';

function readPackageDefaults() {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
  return { name: pkg.name, version: pkg.version };
}

function main() {
  const defaults = readPackageDefaults();
  const packageName = process.argv[2] || defaults.name;
  const version = process.argv[3] || defaults.version;

  let rawTags = '{}';
  try {
    rawTags = execFileSync('npm', ['view', packageName, 'dist-tags', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = String(err?.stderr ?? err?.message ?? '');
    if (!/\bE404\b|404 Not Found/i.test(stderr)) {
      console.error(`[release-dist-tag] failed to read dist-tags for ${packageName}: ${stderr.trim()}`);
      process.exit(1);
    }
  }

  const trimmed = rawTags.trim() || '{}';
  const distTags = parseDistTags(trimmed);
  const { tag, previous } = selectStageDistTag({ version, distTags });
  if (previous) {
    console.error(`[release-dist-tag] ${packageName}@${version} -> dist-tag "${tag}" (advances from ${previous})`);
  } else {
    console.error(`[release-dist-tag] ${packageName}@${version} -> dist-tag "${tag}" (new tag)`);
  }
  process.stdout.write(`${tag}\n`);
}

try {
  main();
} catch (err) {
  if (err instanceof ReleasePolicyError) {
    console.error(`[release-dist-tag] ${err.message}`);
    process.exit(1);
  }
  throw err;
}
