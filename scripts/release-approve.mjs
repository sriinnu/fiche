#!/usr/bin/env node
// Interactive/scripted maintainer gate for `npm stage approve`.
// Prevents older staged releases from rolling `dist-tags.latest` backwards,
// offers to reject superseded stages, and asserts `dist-tags` afterwards.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as readline from 'node:readline/promises';
import {
  ReleasePolicyError,
  parseDistTags,
  parseStageList,
  planApproval,
  renderStepCommand,
  verifyDistTags,
} from './release-policy.mjs';

function parseArgs(argv) {
  let version = null;
  let stageId = null;
  let asTag = null;
  let dryRun = false;
  let rejectSuperseded = false;
  let packageName = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') dryRun = true;
    else if (a === '--reject-superseded') rejectSuperseded = true;
    else if (a === '--id') stageId = argv[++i] ?? null;
    else if (a === '--as') asTag = argv[++i] ?? null;
    else if (a === '--package') packageName = argv[++i] ?? null;
    else if (a === '-h' || a === '--help') return { help: true };
    else if (!a.startsWith('-') && version === null) version = a;
    else throw new ReleasePolicyError(`unknown argument: ${a}`);
  }
  return { help: false, version, stageId, asTag, dryRun, rejectSuperseded, packageName };
}

function usage() {
  console.log(`Usage: node scripts/release-approve.mjs [version] [options]

Options:
  --id <uuid>           Disambiguate when multiple stages share a version
  --as <dist-tag>       Approve onto a non-default dist-tag (restores staged tag afterwards)
  --reject-superseded   Reject older superseded staged items after approval (or without [version])
  --dry-run, -n         Print plan & commands without calling approve/reject/dist-tag
  --package <name>      Override package name (defaults to package.json name)`);
}

function runNpm(args, capture = true) {
  return execFileSync('npm', args, {
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
  const packageName = opts.packageName ?? pkg.name;
  const targetVersion = opts.version ?? pkg.version;

  const stageJson = runNpm(['stage', 'list', packageName, '--json']);
  const stages = parseStageList(stageJson, packageName);
  const tagsJson = runNpm(['view', packageName, 'dist-tags', '--json']);
  const distTags = parseDistTags(tagsJson.trim() || '{}');

  console.log(`Package: ${packageName}`);
  console.log(`Published dist-tags: ${JSON.stringify(distTags)}`);
  console.log(`Staged items (${stages.length}):`);
  for (const s of stages) {
    console.log(`  - ${s.version}  id=${s.id}  tag=${s.tag}  status=${s.status}`);
  }

  const plan = planApproval({
    packageName,
    version: targetVersion,
    stageId: opts.stageId,
    stages,
    distTags,
    as: opts.asTag,
  });

  if (!plan.ok) {
    console.error('\nRefusing approval:');
    for (const r of plan.reasons) console.error(`  x ${r}`);
    if (plan.remedies.length > 0) {
      console.error('\nRemedies:');
      for (const rem of plan.remedies) console.error(`  - ${rem}`);
    }
    if (plan.superseded.length > 0) {
      console.error('\nSuperseded staged items safe to reject:');
      for (const s of plan.superseded) console.error(`  npm stage reject ${s.id}   # ${s.version}`);
    }
    process.exit(1);
  }

  if (plan.warnings.length > 0) {
    console.log('\nWarnings:');
    for (const w of plan.warnings) console.log(`  ! ${w}`);
  }
  console.log('\nPlanned commands:');
  for (const step of plan.steps) {
    console.log(`  ${renderStepCommand(step)}`);
  }
  console.log(`Expected dist-tags after completion: ${JSON.stringify(plan.expectedDistTags)}`);

  if (opts.dryRun) {
    if (plan.superseded.length > 0) {
      console.log('\nSuperseded stages (dry-run):');
      for (const s of plan.superseded) console.log(`  npm stage reject ${s.id}   # ${s.version}`);
    }
    return;
  }

  for (const step of plan.steps) {
    if (step.kind === 'approve') {
      runNpm(['stage', 'approve', step.stageId], false);
    } else {
      runNpm(['dist-tag', 'add', step.spec, step.tag], false);
    }
  }

  const afterTagsJson = runNpm(['view', packageName, 'dist-tags', '--json']);
  const actualDistTags = parseDistTags(afterTagsJson.trim() || '{}');
  const check = verifyDistTags({
    packageName,
    expected: plan.expectedDistTags,
    actual: actualDistTags,
  });

  if (!check.ok) {
    console.error('\nWARNING: post-approval dist-tag verification failed:');
    for (const m of check.mismatches) {
      console.error(`  x ${m.tag}: expected ${m.expected}, got ${m.actual}`);
    }
    console.error('Run remediation:');
    for (const cmd of check.remediation) console.error(`  ${cmd}`);
    process.exit(1);
  }
  console.log(`\nVerified dist-tags: ${JSON.stringify(actualDistTags)}`);

  if (plan.superseded.length > 0) {
    let shouldReject = opts.rejectSuperseded;
    if (!shouldReject && process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const list = plan.superseded.map((s) => `${s.version} (${s.id})`).join(', ');
        const ans = await rl.question(`\nReject ${plan.superseded.length} superseded stage(s) [${list}]? [y/N] `);
        shouldReject = /^y(es)?$/i.test(ans.trim());
      } finally {
        rl.close();
      }
    }
    if (shouldReject) {
      for (const s of plan.superseded) {
        console.log(`Rejecting superseded stage ${s.version} (${s.id})...`);
        runNpm(['stage', 'reject', s.id], false);
      }
    } else {
      console.log('\nSuperseded staged items remaining:');
      for (const s of plan.superseded) console.log(`  npm stage reject ${s.id}   # ${s.version}`);
    }
  }
}

main().catch((err) => {
  if (err instanceof ReleasePolicyError) {
    console.error(`[release-approve] ${err.message}`);
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});
