import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO_ROOT } from './helpers/repo-model.ts';

// ---------------------------------------------------------------------------
// CLAUDE.md holds the rules sessions in this repo missed before: catching up
// to main before a push, and doing work rather than queueing it as a
// suggested task.
// ---------------------------------------------------------------------------

const text = readFileSync(resolve(REPO_ROOT, 'CLAUDE.md'), 'utf-8');

/** The body of the `## <title>` section, up to the next heading of level 2. */
function section(title: string): string {
  const start = text.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `CLAUDE.md has a "${title}" section`);
  const rest = text.slice(start + title.length + 5);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
}

test('"Before pushing" fetches main, merges it, re-runs the tests, then pushes, in that order', () => {
  const body = section('Before pushing');
  const steps = ['git fetch origin main', 'git merge origin/main', 'npm test', 'git push'];
  const at = steps.map((step) => body.indexOf(step));
  for (const [i, step] of steps.entries()) assert.ok(at[i] >= 0, `names \`${step}\``);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'the steps come in order');
});

test('CLAUDE.md says never to queue a suggested task: do the work or open an issue', () => {
  const rule = text.split('\n\n').find((para) => para.includes('spawn_task'));
  assert.ok(rule, 'a paragraph names spawn_task');
  assert.match(rule, /never/i);
  assert.match(rule, /open an issue/i);
});
