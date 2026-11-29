import { describe, expect, it } from 'vitest';
import {
  ReleasePolicyError,
  compareSemver,
  findSupersededStages,
  isPrerelease,
  parseDistTags,
  parseSemver,
  parseStageList,
  planApproval,
  renderStepCommand,
  selectStageDistTag,
  verifyDistTags,
} from '../scripts/release-policy.mjs';

const ID_19 = '11111111-1111-4111-8111-111111111119';
const ID_20_0 = 'aa8d5d2a-4246-4a91-a79c-7743ab4f86be';
const ID_20_1 = '8ae9ac0e-d598-4955-9ccd-bb0e889bc821';
const ID_21_RC = '22222222-2222-4222-8222-222222222221';

describe('release-policy semver, dist-tag selection, and npm stage approval gate', () => {
  it('parses SemVer 2.0.0 and orders prereleases strictly before stable', () => {
    expect(parseSemver('0.20.1')?.patch).toBe(1);
    expect(parseSemver('1.0.0-rc.1')?.prerelease).toEqual(['rc', 1]);
    expect(parseSemver('v0.20.1')).toBeNull();
    expect(compareSemver('0.20.0', '0.20.1')).toBe(-1);
    expect(compareSemver('0.21.0-rc.1', '0.21.0')).toBe(-1);
    expect(compareSemver('0.21.0-rc.2', '0.21.0-rc.10')).toBe(-1);
    expect(isPrerelease('0.21.0-rc.1')).toBe(true);
    expect(isPrerelease('0.21.0')).toBe(false);
  });

  it('selects explicit dist-tag (prerelease -> next, stable -> latest) and rejects non-monotonic staging', () => {
    const tags = parseDistTags('{"latest":"0.20.1","next":"0.21.0-rc.1"}');
    expect(selectStageDistTag({ version: '0.21.0-rc.2', distTags: tags })).toEqual({
      tag: 'next',
      previous: '0.21.0-rc.1',
    });
    expect(selectStageDistTag({ version: '0.21.0', distTags: tags })).toEqual({
      tag: 'latest',
      previous: '0.20.1',
    });
    expect(() => selectStageDistTag({ version: '0.20.0', distTags: tags })).toThrow(ReleasePolicyError);
    expect(() => selectStageDistTag({ version: '0.20.1', distTags: tags })).toThrow(ReleasePolicyError);
  });

  it('parses strict npm stage list --json and blocks approving an older stage after a newer release', () => {
    const raw = JSON.stringify([
      { id: ID_20_0, packageName: '@sriinnu/fiche', version: '0.20.0', tag: 'latest', status: 'staged' },
      { id: ID_20_1, packageName: '@sriinnu/fiche', version: '0.20.1', tag: 'latest', status: 'staged' },
      { id: ID_21_RC, packageName: '@sriinnu/fiche', version: '0.21.0-rc.1', tag: 'next', status: 'staged' },
    ]);
    const stages = parseStageList(raw, '@sriinnu/fiche');
    expect(stages).toHaveLength(3);

    // Scenario A: 0.20.1 already published as latest; approving 0.20.0 must be refused!
    const rollbackPlan = planApproval({
      packageName: '@sriinnu/fiche',
      version: '0.20.0',
      stages,
      distTags: { latest: '0.20.1' },
    });
    expect(rollbackPlan.ok).toBe(false);
    if (!rollbackPlan.ok) {
      expect(rollbackPlan.reasons.join(' ')).toContain('backwards');
      expect(rollbackPlan.superseded.map((s) => s.version)).toEqual(['0.20.0', '0.20.1']);
    }

    // Scenario B: approving 0.20.0 while higher 0.20.1 is also staged -> refused unless overridden
    const supersededPlan = planApproval({
      packageName: '@sriinnu/fiche',
      version: '0.20.0',
      stages,
      distTags: { latest: '0.19.0' },
    });
    expect(supersededPlan.ok).toBe(false);

    // Scenario C: approving 0.20.0 explicitly --as archive preserves latest: 0.20.1
    const retaggedPlan = planApproval({
      packageName: '@sriinnu/fiche',
      version: '0.20.0',
      stages,
      distTags: { latest: '0.20.1' },
      as: 'archive',
    });
    expect(retaggedPlan.ok).toBe(true);
    if (retaggedPlan.ok) {
      expect(retaggedPlan.steps.map(renderStepCommand)).toEqual([
        `npm stage approve ${ID_20_0}`,
        'npm dist-tag add @sriinnu/fiche@0.20.0 archive',
        'npm dist-tag add @sriinnu/fiche@0.20.1 latest',
      ]);
      expect(retaggedPlan.expectedDistTags).toEqual({ archive: '0.20.0', latest: '0.20.1' });
    }

    // Scenario D: clean advancement to 0.20.1 surfaces superseded 0.20.0 for cleanup
    const cleanPlan = planApproval({
      packageName: '@sriinnu/fiche',
      version: '0.20.1',
      stages,
      distTags: { latest: '0.19.0' },
    });
    expect(cleanPlan.ok).toBe(true);
    if (cleanPlan.ok) {
      expect(cleanPlan.steps).toEqual([{ kind: 'approve', stageId: ID_20_1 }]);
      expect(cleanPlan.superseded.map((s) => s.id)).toEqual([ID_20_0]);
    }
    expect(findSupersededStages(stages, { latest: '0.20.1' }).map((s) => s.id)).toEqual([ID_20_0, ID_20_1]);
  });

  it('verifies post-approval dist-tags and emits exact remediation commands on mismatch', () => {
    const okCheck = verifyDistTags({
      packageName: '@sriinnu/fiche',
      expected: { latest: '0.20.1' },
      actual: { latest: '0.20.1' },
    });
    expect(okCheck.ok).toBe(true);

    const badCheck = verifyDistTags({
      packageName: '@sriinnu/fiche',
      expected: { latest: '0.20.1' },
      actual: { latest: '0.20.0' },
    });
    expect(badCheck.ok).toBe(false);
    expect(badCheck.remediation).toEqual(['npm dist-tag add @sriinnu/fiche@0.20.1 latest']);
    expect(() => parseStageList(`[{"id":"bad","packageName":"@sriinnu/fiche"}]`, '@sriinnu/fiche')).toThrow(
      ReleasePolicyError,
    );
    expect(ID_19).toBeDefined();
  });
});
