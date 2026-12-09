import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadWorkflow } from './helpers/workflow.ts';
import { REPO_ROOT } from './helpers/repo-model.ts';

// ---------------------------------------------------------------------------
// Governor serves this repo from .github/governor.json. Governor's config
// check, which the config check workflow calls on each pull request that
// changes the file, runs every rule governor reads it by. These cases hold
// what this repo chose, and keep the check's pin and the file's $schema on
// the same commit of gh-governor, so the editor and the check read one
// schema.
// ---------------------------------------------------------------------------

const readConfig = () => JSON.parse(readFileSync(resolve(REPO_ROOT, '.github/governor.json'), 'utf-8'));
const isOn = (section: unknown) =>
  typeof section === 'object' && section !== null && (section as { enabled?: unknown }).enabled !== false;

test('.github/dispatch.json, the layout governor no longer reads, is gone', () => {
  assert.ok(!existsSync(resolve(REPO_ROOT, '.github/dispatch.json')));
});

test('governor starts sessions in askme, and picks up a mode: afk ticket by claiming it with claimed', () => {
  const config = readConfig();
  assert.equal(config.runsOn?.environment, 'askme');
  assert.ok(isOn(config.pickup), 'pickup is on');
  assert.deepEqual(config.pickup.ready, ['mode: afk']);
  assert.equal(config.pickup.claim, 'claimed');
});

test('summons, PR messages, subscribe messages and sign-off are on', () => {
  const config = readConfig();
  for (const section of ['summons', 'prMessages', 'subscribeMessages', 'signOff']) {
    assert.ok(isOn(config[section]), `${section} is on`);
  }
});

test('the config check runs on a change to governor.json or CLAUDE.md, pinned to the commit $schema names', () => {
  const { workflow } = loadWorkflow(resolve(REPO_ROOT, '.github/workflows/config-check.yml'));
  const paths: string[] = workflow.on.pull_request.paths;
  assert.ok(paths.includes('.github/governor.json'));
  assert.ok(paths.includes('CLAUDE.md'));

  const jobs = Object.values(workflow.jobs as Record<string, { uses?: string; with?: { commit?: string } }>);
  assert.equal(jobs.length, 1);
  const pin = /^t-d-d\/gh-governor\/\.github\/workflows\/config-check\.yml@([0-9a-f]{40})$/.exec(jobs[0].uses ?? '');
  assert.ok(pin, `calls governor's config check at a full commit, not ${jobs[0].uses}`);
  const commit = pin[1];
  assert.equal(jobs[0].with?.commit, commit, 'passes the commit it is pinned to');
  assert.equal(
    readConfig().$schema,
    `https://raw.githubusercontent.com/t-d-d/gh-governor/${commit}/schema/governor.schema.json`,
  );
});

test("CLAUDE.md carries governor's session rules block", () => {
  const text = readFileSync(resolve(REPO_ROOT, 'CLAUDE.md'), 'utf-8');
  const start = '<!-- governor:session-rules v1 -->';
  const end = '<!-- governor:session-rules-end -->';
  assert.equal(text.split(start).length, 2, 'one start marker');
  assert.equal(text.split(end).length, 2, 'one end marker');
  const block = text.slice(text.indexOf(start), text.indexOf(end));
  assert.ok(block.length > 0, 'the start marker comes first');
  assert.deepEqual(
    block.match(/^\d\. /gm),
    ['1. ', '2. ', '3. '],
    'three numbered rules',
  );
});
