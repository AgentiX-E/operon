import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, isResource2SkillDomain, normalizeResource2SkillCapabilities,
  normalizeResource2SkillIndex, normalizeResource2SkillSmokeFixture, resource2SkillCapabilitiesPath,
  resource2SkillIndexPath, resource2SkillSmokeFixturePath,
} from '../dist/index.js';

// Fixtures mirror the official microsoft/Resource2Skill files (retrieved 2026-12-25):
//   skills_library/web/index.json   { updated_at, total, skills: [{ skill_id, skill_name, category, ... }] }
//   skills_library/excel/index.json skills rows may carry `detail_path: null` and a `tier` label
//   skills_library/reaper/index.json is a bare JSON array with no stamp or total
//   domains/web/capabilities.json   { domain, verbs, tier_to_verbs, reference_only_supported, notes }
//   domains/web/smoke_fixtures/_default.json { kwargs, expected_artifacts, timeout_sec }
const INDEX = {
  updated_at: '2026-04-22T09:21:06.443469',
  total: 3,
  skills: [
    {
      skill_id: 'beginner_webpage_scaffolding_foundationa_bbc197d4',
      skill_name: 'Beginner Webpage Scaffolding & Foundational Styling',
      category: 'form_ui',
      source_video: 'https://www.youtube.com/watch?v=9z8FP8ear2Y',
      source_title: 'HTML/CSS For Beginners ',
      channel: 'Marighoul',
      detail_path: 'form_ui/beginner_webpage_scaffolding_foundationa_bbc197d4/skill.json',
    },
    {
      skill_id: 'css_card_grid_animation',
      skill_name: 'CSS Card Grid Animation',
      category: 'card_layout',
      detail_path: 'card_layout/css_card_grid_animation/skill.json',
      tier: 'component',
    },
    {
      skill_id: 'header_band',
      skill_name: 'Header Band',
      category: 'layout',
      detail_path: null,
      source_video: null,
      tier: 'component',
    },
  ],
};
const REAPER_INDEX = [
  {
    skill_id: 'stock_plugin_vocal_mixing_hierarchy_bus__57010766',
    skill_name: 'Stock Plugin Vocal Mixing Hierarchy (Bus, Lead, & Background Routing)',
    category: 'mixing',
    source_video: 'https://www.youtube.com/watch?v=Za5ReP8N7yQ',
    detail_path: 'mixing/stock_plugin_vocal_mixing_hierarchy_bus__57010766/skill.json',
  },
];
const CAPABILITIES = {
  domain: 'web',
  verbs: [
    'init_workspace',
    'write_project_file',
    'apply_component_into_workspace',
    'init_site_from_archetype',
  ],
  tier_to_verbs: {
    T1: [],
    T2: [],
    T3: ['apply_component_into_workspace'],
    T4: ['apply_component_into_workspace'],
    T5: ['init_site_from_archetype'],
  },
  reference_only_supported: true,
  notes: 'T1/T2 are reference-only (design tokens / CSS snippets).',
};
const SMOKE = {
  _comment: 'Default smoke fixture for Web skills.',
  kwargs: {},
  expected_artifacts: [],
  timeout_sec: 10,
};

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

test('normalizes the Resource2Skill skill index, capabilities and smoke fixture', () => {
  const index = normalizeResource2SkillIndex('web', INDEX);
  assert.equal(index.suite, 'resource2skill');
  assert.equal(index.domain, 'web');
  assert.equal(index.total, 3);
  assert.equal(index.updatedAt, '2026-04-22T09:21:06.443469');
  assert.equal(index.skills.length, 3);
  assert.equal(index.skills[0]!.skillId, 'beginner_webpage_scaffolding_foundationa_bbc197d4');
  assert.equal(index.skills[0]!.sourceVideo, 'https://www.youtube.com/watch?v=9z8FP8ear2Y');
  assert.equal(index.skills[0]!.tier, null);
  assert.equal(index.skills[1]!.sourceVideo, null);
  assert.equal(index.skills[1]!.tier, 'component');
  assert.equal(index.skills[2]!.detailPath, null);
  assert.equal(index.skills[2]!.sourceVideo, null);
  assert.match(index.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(index.skills), true);
  assert.equal(Object.isFrozen(index.skills[0]), true);

  // The reaper catalogue is a bare array with neither total nor updated_at.
  const reaper = normalizeResource2SkillIndex('reaper', REAPER_INDEX);
  assert.equal(reaper.total, 1);
  assert.equal(reaper.updatedAt, null);
  assert.equal(reaper.skills[0]!.skillId, 'stock_plugin_vocal_mixing_hierarchy_bus__57010766');

  const capabilities = normalizeResource2SkillCapabilities('web', CAPABILITIES);
  assert.equal(capabilities.domain, 'web');
  assert.equal(capabilities.verbs.length, 4);
  assert.deepEqual([...capabilities.tierToVerbs.T3!], ['apply_component_into_workspace']);
  assert.equal(capabilities.referenceOnlySupported, true);
  assert.match(capabilities.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(capabilities.tierToVerbs), true);

  const fixture = normalizeResource2SkillSmokeFixture('web', SMOKE);
  assert.equal(fixture.domain, 'web');
  assert.equal(fixture.timeoutSec, 10);
  assert.deepEqual(fixture.kwargs, {});
  assert.deepEqual([...fixture.expectedArtifacts], []);
  assert.match(fixture.digest, /^[0-9a-f]{64}$/);

  const nested = normalizeResource2SkillSmokeFixture('web', {
    kwargs: { options: { depth: 2, flags: [true, null, 'x'], ratio: 0.5 }, title: 'ok' },
    expected_artifacts: ['out/page.html'],
    timeout_sec: 1.5,
  });
  assert.deepEqual(nested.kwargs, { options: { depth: 2, flags: [true, null, 'x'], ratio: 0.5 }, title: 'ok' });

  assert.equal(isResource2SkillDomain('blender'), true);
  assert.equal(isResource2SkillDomain('photoshop'), false);
  assert.equal(isResource2SkillDomain(3), false);
  assert.equal(resource2SkillIndexPath('web'), 'skills_library/web/index.json');
  assert.equal(resource2SkillCapabilitiesPath('ppt'), 'domains/ppt/capabilities.json');
  assert.equal(resource2SkillSmokeFixturePath('excel'), 'domains/excel/smoke_fixtures/_default.json');
});

test('Resource2Skill adapters refuse unknown domains and inconsistent catalogs', () => {
  const INPUT = COMPETITOR_SUITE_ERRORS.INPUT;
  const COUNT = COMPETITOR_SUITE_ERRORS.COUNT;
  const DUPLICATE = COMPETITOR_SUITE_ERRORS.DUPLICATE;

  assert.equal(codeOf(() => normalizeResource2SkillIndex('photoshop', INDEX)), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', null)), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', { ...INDEX, updated_at: '' })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', { ...INDEX, total: -1 })), COUNT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', { ...INDEX, skills: {} })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', { ...INDEX, total: 0, skills: [] })), COUNT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', { ...INDEX, total: 4 })), COUNT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', {
    ...INDEX, skills: [null, INDEX.skills[1], INDEX.skills[2]],
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', {
    ...INDEX,
    skills: [{ ...INDEX.skills[0], detail_path: 'typography/wrong/skill.json' }, INDEX.skills[1], INDEX.skills[2]],
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', {
    ...INDEX,
    skills: [{ ...INDEX.skills[0], skill_id: INDEX.skills[1]!.skill_id }, INDEX.skills[1], INDEX.skills[2]],
  })), DUPLICATE);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', {
    ...INDEX,
    skills: [{ ...INDEX.skills[0], source_video: 7 }, INDEX.skills[1], INDEX.skills[2]],
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', {
    ...INDEX,
    skills: [{ ...INDEX.skills[0], detail_path: 7 }, INDEX.skills[1], INDEX.skills[2]],
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('web', {
    ...INDEX,
    skills: [{ ...INDEX.skills[0], tier: 7 }, INDEX.skills[1], INDEX.skills[2]],
  })), INPUT);
  const blank = normalizeResource2SkillIndex('web', {
    ...INDEX,
    skills: [{ ...INDEX.skills[0], source_video: '' }, INDEX.skills[1], INDEX.skills[2]],
  });
  assert.equal(blank.skills[0]!.sourceVideo, null);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('reaper', [])), COUNT);
  assert.equal(codeOf(() => normalizeResource2SkillIndex('reaper', [{ ...REAPER_INDEX[0], category: '' }])), INPUT);

  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('photoshop', CAPABILITIES)), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', null)), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, domain: 'ppt',
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, verbs: 'nope',
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, verbs: [],
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, verbs: ['a', 'a'],
  })), DUPLICATE);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, tier_to_verbs: { T1: [], T2: [], T3: [], T4: [] },
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, tier_to_verbs: { ...CAPABILITIES.tier_to_verbs, T1: ['undeclared'] },
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, reference_only_supported: 'yes',
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillCapabilities('web', {
    ...CAPABILITIES, tier_to_verbs: { ...CAPABILITIES.tier_to_verbs, T1: 'nope' },
  })), INPUT);

  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('photoshop', SMOKE)), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', null)), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', { ...SMOKE, kwargs: [] })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, kwargs: { callback: () => 1 },
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, kwargs: { nested: { bad: () => 1 } },
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, kwargs: { list: [1, () => 1] },
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, kwargs: { undef: undefined },
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, expected_artifacts: 'out.html',
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, timeout_sec: 0,
  })), INPUT);
  assert.equal(codeOf(() => normalizeResource2SkillSmokeFixture('web', {
    ...SMOKE, timeout_sec: Number.NaN,
  })), INPUT);
});
