import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { REPO_ROOT } from './helpers/repo-model.ts';
import { loadWorkflow, runWorkflowStep } from './helpers/workflow.ts';

// ---------------------------------------------------------------------------
// stamped-tests records a slow check's passing result in git as a stamp, and
// reruns the check only when its input files change. One script does it,
// plugins/stamped-tests/action/stamp.mjs. A session runs that script from the
// plugin and a workflow runs it through the composite action beside it, so
// there is one copy and nothing for a repo to copy in.
//
// Every case here builds a git repo in a temporary folder and runs offline.
// Tracing is off except in the one end-to-end case, which skips where strace
// cannot trace.
// ---------------------------------------------------------------------------

const PLUGIN = 'plugins/stamped-tests';
const SCRIPT = join(REPO_ROOT, PLUGIN, 'action/stamp.mjs');
const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf-8');

// Loaded lazily so a missing script fails each case with its own message.
const lib = () => import(SCRIPT);

type Task = { run: string; inputs: string[]; covered?: string[]; env?: string[]; tools?: string[]; result?: string };

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

const write = (repo: string, path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

const config = (repo: string, tasks: Record<string, Task>) => write(repo, 'stamp.config.json', JSON.stringify({ tasks }, null, 2));

/** A repo with two source files and the given tasks, committed. */
function makeRepo(tasks: Record<string, Task>, files: Record<string, string> = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'stamped-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'someone');
  git(repo, 'config', 'user.email', 'someone@example.com');
  for (const [path, text] of Object.entries({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n', ...files })) write(repo, path, text);
  config(repo, tasks);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  return repo;
}

/** Runs the script in `repo` with a bare environment, so no STAMP_RUNNER leaks in. */
function stamp(repo: string, args: string[], env: Record<string, string> = {}, script = SCRIPT) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: repo, ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const stampOf = (repo: string, task: string) => JSON.parse(readFileSync(join(repo, '.stamps', `${task}.json`), 'utf-8'));
const hasStamp = (repo: string, task: string) => existsSync(join(repo, '.stamps', `${task}.json`));

const PASS: Task = { run: 'cat src/a.txt', inputs: ['src/**'] };

describe('stamp.mjs: fresh, stale and missing', () => {
  test('a task never stamped is missing, and check exits 1', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1);
    assert.match(r.out, /MISSING\s+t/);
  });

  test('a stamped task is fresh, and check exits 0', () => {
    const repo = makeRepo({ t: PASS });
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 0);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /fresh\s+t/);
  });

  test('a stale report names the changed, added and removed files', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    write(repo, 'src/a.txt', 'a2\n');
    write(repo, 'src/new.txt', 'n\n');
    git(repo, 'rm', '-q', 'src/b.txt');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1);
    assert.match(r.out, /STALE\s+t/);
    assert.match(r.out, /changed\s+src\/a\.txt/);
    assert.match(r.out, /added\s+src\/new\.txt/);
    assert.match(r.out, /removed\s+src\/b\.txt/);
  });

  test('check exits 0 only when every task is fresh', () => {
    const repo = makeRepo({ t: PASS, u: { run: 'cat src/b.txt', inputs: ['src/b.txt'] } });
    stamp(repo, ['run', '--no-trace', 't']);
    assert.equal(stamp(repo, ['check']).status, 1);
    stamp(repo, ['run', '--no-trace', 'u']);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a file a "!" pattern excludes can change and the stamp stays fresh', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**', '!src/b.txt'] } });
    stamp(repo, ['run', '--no-trace']);
    write(repo, 'src/b.txt', 'changed\n');
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.ok(!('src/b.txt' in stampOf(repo, 't').files));
  });
});

describe("stamp.mjs: a task's own definition is part of its hash", () => {
  const other: Task = { run: 'cat src/b.txt', inputs: ['src/b.txt'] };
  const changes: Record<string, Partial<Task>> = {
    run: { run: 'cat src/a.txt src/a.txt' },
    inputs: { inputs: ['src/**', 'docs/**'] },
    covered: { covered: ['vendor/**'] },
    env: { env: ['SOME_NAME'] },
    tools: { tools: ['echo v2'] },
  };
  for (const [field, change] of Object.entries(changes)) {
    test(`a change to "${field}" makes that task stale and leaves the other fresh`, () => {
      const repo = makeRepo({ t: PASS, other });
      stamp(repo, ['run', '--no-trace']);
      config(repo, { t: { ...PASS, ...change }, other });
      const r = stamp(repo, ['check']);
      assert.match(r.out, /STALE\s+t/);
      assert.match(r.out, /fresh\s+other/);
    });
  }

  test('an env value changes the hash, and the stamp does not hold the value', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    stamp(repo, ['run', '--no-trace'], { MODEL: 'secret-model-one' });
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-one' }).status, 0);
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-two' }).status, 1);
    assert.ok(!readFileSync(join(repo, '.stamps/t.json'), 'utf-8').includes('secret-model-one'));
  });

  test("a tool's output is recorded, and a change to it is named as drift", () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['cat tool-version'] } }, { 'tool-version': '1.0\n' });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stampOf(repo, 't').tools['cat tool-version'], '1.0');
    write(repo, 'tool-version', '2.0\n');
    assert.match(stamp(repo, ['check']).out, /tool\s+cat tool-version: 1\.0 -> 2\.0/);
  });

  test('the format version is in the hash and the stamp, so raising it makes every stamp stale', async () => {
    const { FORMAT } = await lib();
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stampOf(repo, 't').format, FORMAT);
    const source = readFileSync(SCRIPT, 'utf-8');
    const line = `export const FORMAT = ${FORMAT};`;
    assert.ok(source.includes(line), `the script has no line "${line}"`);
    const raised = join(mkdtempSync(join(tmpdir(), 'stamped-script-')), 'stamp.mjs');
    writeFileSync(raised, source.replace(line, `export const FORMAT = ${FORMAT + 1};`));
    assert.equal(stamp(repo, ['check'], {}, raised).status, 1);
  });
});

describe('stamp.mjs: when a stamp is not written', () => {
  test('a task that exits non-zero gets no stamp, and run exits 1', () => {
    const repo = makeRepo({ t: { run: 'exit 3', inputs: ['src/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1);
    assert.match(r.out, /FAILED\s+t\s+\(exit 3\)/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a task that writes to one of its own inputs gets no stamp, and the output names the file', () => {
    const repo = makeRepo({ t: { run: 'echo more >> src/a.txt', inputs: ['src/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNSTABLE\s+t/);
    assert.match(r.out, /changed\s+src\/a\.txt/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a fresh task is skipped, not rerun', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-trace']);
    stamp(repo, ['run', '--no-trace']);
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\n');
  });

  test("a result file's contents are copied into the stamp", () => {
    const repo = makeRepo({ t: { run: `echo '{"score": 0.9}' > result.json`, inputs: ['src/**'], result: 'result.json' } });
    stamp(repo, ['run', '--no-trace']);
    assert.deepEqual(stampOf(repo, 't').result, { score: 0.9 });
  });
});

describe('stamp.mjs: audit', () => {
  test('fails when a fresh stamp says pass and the rerun fails, and writes nothing', () => {
    const repo = makeRepo({ t: { run: 'test ! -e flaky', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-trace']);
    const before = readFileSync(join(repo, '.stamps/t.json'), 'utf-8');
    assert.equal(stamp(repo, ['audit']).status, 0);
    write(repo, 'flaky', '');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 1);
    assert.match(r.out, /DISAGREE\s+t/);
    assert.equal(readFileSync(join(repo, '.stamps/t.json'), 'utf-8'), before);
  });
});

describe('stamp.mjs: who wrote the stamp', () => {
  const stamped = () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    return repo;
  };
  const commitAs = (repo: string, name: string) =>
    git(repo, '-c', `user.name=${name}`, '-c', `user.email=${name}@example.com`, 'commit', '-q', '-am', 'stamps', '--allow-empty');

  test('check --require-traced rejects a stamp written without a trace', () => {
    const repo = stamped();
    assert.equal(stampOf(repo, 't').traced, false);
    const r = stamp(repo, ['check', '--require-traced']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNTRACED\s+t/);
  });

  test('check --require-author accepts a stamp the named author committed last', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'stamp-bot');
    assert.equal(stamp(repo, ['check', '--require-author=stamp-bot']).status, 0);
  });

  test('it rejects a stamp another author committed last, naming both', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'someone');
    const r = stamp(repo, ['check', '--require-author=stamp-bot']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNTRUSTED\s+t/);
    assert.match(r.out, /someone/);
    assert.match(r.out, /stamp-bot/);
  });

  test('it rejects a stamp with uncommitted changes', () => {
    const repo = stamped();
    const r = stamp(repo, ['check', '--require-author=stamp-bot']);
    assert.equal(r.status, 1);
    assert.match(r.out, /uncommitted/);
  });

  test('it refuses to run in a shallow clone, where the last author cannot be known', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'stamp-bot');
    const shallow = join(mkdtempSync(join(tmpdir(), 'stamped-shallow-')), 'clone');
    git(tmpdir(), 'clone', '-q', '--depth', '1', `file://${repo}`, shallow);
    const r = stamp(shallow, ['check', '--require-author=stamp-bot']);
    assert.equal(r.status, 2);
    assert.match(r.out, /full history/);
  });

  test('a named runner reruns a fresh stamp another runner wrote, and records its own name', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stampOf(repo, 't').runner, 'local');
    stamp(repo, ['run', '--no-trace'], { STAMP_RUNNER: 'ci' });
    assert.equal(stampOf(repo, 't').runner, 'ci');
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\nran\n');
    stamp(repo, ['run', '--no-trace'], { STAMP_RUNNER: 'ci' });
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\nran\n', 'its own stamp is fresh, so it does not run again');
  });
});

describe('stamp.mjs: the trace parser', () => {
  const ROOT = '/repo';
  const parse = async (...lines: string[]) => (await lib()).parseTrace(lines.join('\n'), ROOT);
  const open = (pid: number, path: string, flags = 'O_RDONLY|O_CLOEXEC', result = `3<${ROOT}/${path}>`) =>
    `${pid} openat(AT_FDCWD<${ROOT}>, "${path}", ${flags}) = ${result}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';

  test('a successful read-only open inside the repo is a read', async () => {
    const t = await parse(open(100, 'src/a.txt'));
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('an open with a write flag is a write, and a later read of that file is not a read', async () => {
    const t = await parse(open(100, 'out.txt', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open(100, 'out.txt'));
    assert.deepEqual([...t.writes], ['out.txt']);
    assert.deepEqual([...t.reads], []);
  });

  test('an ENOENT from an open or a stat call is a probe', async () => {
    const t = await parse(
      open(100, 'missing.cfg', 'O_RDONLY', ENOENT),
      `100 newfstatat(AT_FDCWD<${ROOT}>, "probe.json", 0x7ffc1, 0) = ${ENOENT}`,
      `100 access("${ROOT}/other.rc", R_OK) = ${ENOENT}`,
    );
    assert.deepEqual([...t.probes].sort(), ['missing.cfg', 'other.rc', 'probe.json']);
    assert.deepEqual([...t.reads], []);
  });

  test('an unfinished call and its resumed line join into one call', async () => {
    const t = await parse(
      `101 openat(AT_FDCWD<${ROOT}>, "src/b.txt", O_RDONLY <unfinished ...>`,
      open(100, 'src/a.txt'),
      `101 <... openat resumed>) = 4<${ROOT}/src/b.txt>`,
    );
    assert.deepEqual([...t.reads].sort(), ['src/a.txt', 'src/b.txt']);
  });

  test('a relative path resolves against the directory strace prints for AT_FDCWD', async () => {
    const t = await parse(`100 openat(AT_FDCWD<${ROOT}/sub>, "../src/a.txt", O_RDONLY) = 3`);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('with no directory printed, it resolves against a preceding chdir, which a forked child inherits', async () => {
    const t = await parse(
      `100 chdir("${ROOT}/sub") = 0`,
      '100 open("c.txt", O_RDONLY) = 3',
      '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD) = 200',
      '200 open("d.txt", O_RDONLY) = 3',
    );
    assert.deepEqual([...t.reads].sort(), ['sub/c.txt', 'sub/d.txt']);
  });

  test('a successful execve of a repo file is a read', async () => {
    const t = await parse(`100 execve("${ROOT}/bin/tool", ["tool"], 0x7ffd /* 5 vars */) = 0`);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('paths outside the repo and under .git/ or .stamps/ are ignored, and an open of a directory is no read', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "/etc/passwd", O_RDONLY) = 3`,
      open(100, '.git/HEAD'),
      open(100, '.stamps/t.json'),
      open(100, 'src', 'O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY'),
    );
    assert.deepEqual([...t.reads], []);
    assert.equal(t.external, 1);
  });
});

describe('stamp.mjs: the coverage check', () => {
  const task: Task = { run: 'x', inputs: ['src/**', 'package-lock.json'], covered: ['node_modules/**'] };
  const files = { 'src/a.txt': 'h', 'src/b.txt': 'h', 'package-lock.json': 'h' };
  const trace = (reads: string[], probes: string[] = []) => ({ reads: new Set(reads), writes: new Set<string>(), probes: new Set(probes), external: 0 });

  test('a read outside inputs and covered blocks the stamp', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt', 'node_modules/dep/index.js', 'lib/helper.js']));
    assert.deepEqual(cov.undeclared, ['lib/helper.js']);
    assert.equal(blocksStamp(cov, { strict: false }), true);
  });

  test('a read of a covered file does not', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt', 'node_modules/dep/index.js']));
    assert.deepEqual(cov.undeclared, []);
    assert.equal(blocksStamp(cov, { strict: false }), false);
  });

  test('a probe outside both is reported, and blocks the stamp only under --strict', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt'], ['.toolrc', 'src/maybe.txt', 'node_modules/x/package.json']));
    assert.deepEqual(cov.probes, ['.toolrc'], 'a probe a glob would match is no hole: creating that file changes the hash');
    assert.equal(blocksStamp(cov, { strict: false }), false);
    assert.equal(blocksStamp(cov, { strict: true }), true);
  });

  test('an input that was never read is reported and does not block', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt']));
    assert.deepEqual(cov.unused.sort(), ['package-lock.json', 'src/b.txt']);
    assert.equal(blocksStamp(cov, { strict: true }), false);
  });
});

describe('stamp.mjs: a traced run, end to end', async () => {
  const { straceAvailable } = await lib().catch(() => ({ straceAvailable: () => false }));
  const skip = existsSync(SCRIPT) && !straceAvailable() ? 'strace is absent or cannot trace here' : false;

  test('an undeclared read blocks the stamp, and declaring it gets a traced stamp', { skip }, () => {
    const reader: Task = { run: 'cat src/a.txt lib/helper.txt', inputs: ['src/**'] };
    const repo = makeRepo({ t: reader }, { 'lib/helper.txt': 'h\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+lib\/helper\.txt/);
    assert.match(blocked.out, /declared but never read[^\n]*\n\s+src\/b\.txt/);
    assert.ok(!hasStamp(repo, 't'));

    config(repo, { t: { ...reader, inputs: ['src/**', 'lib/**'] } });
    const ok = stamp(repo, ['run', '--strict']);
    assert.equal(ok.status, 0, ok.out);
    assert.equal(stampOf(repo, 't').traced, true);
    assert.equal(stamp(repo, ['check', '--require-traced']).status, 0);
  });

  test('a traced run replaces a fresh untraced stamp', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    stamp(repo, ['run']);
    assert.equal(stampOf(repo, 't').traced, true);
  });
});

describe('stamped-tests: the plugin', () => {
  const manifest = () => JSON.parse(read(`${PLUGIN}/.claude-plugin/plugin.json`));
  const SKILL = `${PLUGIN}/skills/stamped-tests/SKILL.md`;
  const filesUnder = (dir: string): string[] =>
    readdirSync(join(REPO_ROOT, dir)).flatMap((name) => {
      const path = `${dir}/${name}`;
      return statSync(join(REPO_ROOT, path)).isDirectory() ? filesUnder(path) : [path];
    });

  test('the manifest is named stamped-tests and carries a version', () => {
    assert.equal(manifest().name, 'stamped-tests');
    assert.match(manifest().version, /^\d+\.\d+\.\d+$/);
  });

  test("the marketplace lists it, pinned to the tag of its manifest's version, so a merge releases that tag", () => {
    // The Tag releases workflow tags only the plugins the marketplace lists.
    const entry = JSON.parse(read('.claude-plugin/marketplace.json')).plugins.find((p: any) => p.name === 'stamped-tests');
    assert.ok(entry, 'the marketplace does not list stamped-tests');
    assert.equal(entry.source.ref, `stamped-tests--v${manifest().version}`);
    assert.ok(entry.description.length > 0);
  });

  test("the skill is named after its folder, and its description is under 320 characters", () => {
    const head = /^---\n([\s\S]*?)\n---\n/.exec(read(SKILL))?.[1] ?? '';
    assert.equal(/^name:\s*(.+)$/m.exec(head)?.[1]?.trim(), 'stamped-tests');
    const description = /^description:\s*(.+)$/m.exec(head)?.[1]?.trim() ?? '';
    assert.ok(description.length > 0 && description.length < 320, `the description is ${description.length} characters`);
  });

  test('the skill names the script by a path that exists from its own folder', () => {
    const path = /`(\.\.\/[^`]*stamp\.mjs)`/.exec(read(SKILL))?.[1];
    assert.ok(path, 'SKILL.md names no relative path to stamp.mjs');
    assert.ok(existsSync(join(REPO_ROOT, dirname(SKILL), path)), `${path} does not exist from the skill's folder`);
  });

  test('every file the skill links to exists', () => {
    for (const [, target] of read(SKILL).matchAll(/`((?:references|assets)\/[^`]+)`/g)) {
      assert.ok(existsSync(join(REPO_ROOT, dirname(SKILL), target!)), `${target} is missing`);
    }
  });

  test('no file tells a repo to copy the script in', () => {
    for (const file of filesUnder(PLUGIN)) {
      assert.doesNotMatch(read(file), /copy[^.\n]*stamp\.mjs|tools\/stamp\.mjs/i, file);
    }
  });

  test('no file has an em dash', () => {
    for (const file of filesUnder(PLUGIN)) assert.ok(!read(file).includes('—'), file);
  });

  test('the README gives the account as a way to load it, links to the comparison, and says tracing needs Linux', () => {
    const readme = read(`${PLUGIN}/README.md`);
    assert.match(readme, /claude\.ai account/);
    assert.doesNotMatch(readme, /does not list/, 'the README still says the marketplace does not list it');
    assert.ok(readme.includes('](../plugin-sources/README.md#the-account-or-a-list)'));
    assert.match(readme, /Linux/);
    assert.match(readme, /untraced/);
    assert.match(readme, /stamp\.config\.json/);
  });
});

describe('stamped-tests: the composite action', () => {
  const ACTION = `${PLUGIN}/action`;
  const action = () => yaml.load(read(`${ACTION}/action.yml`)) as Record<string, any>;
  const step = (name: string) => {
    const found = action().runs.steps.find((s: any) => s.name === name);
    assert.ok(found, `the action has no step named "${name}"`);
    return found;
  };
  const githubOutput = () => join(mkdtempSync(join(tmpdir(), 'stamped-out-')), 'output');

  test('is composite and declares command, args and commit, with commit off by default', () => {
    assert.equal(action().runs.using, 'composite');
    assert.deepEqual(Object.keys(action().inputs).sort(), ['args', 'command', 'commit']);
    assert.equal(action().inputs.command.required, true);
    assert.equal(action().inputs.args.default, '');
    assert.equal(action().inputs.commit.default, 'false');
  });

  test('runs the script that sits beside it, as the ci runner', () => {
    const env = step('Run stamp.mjs').env;
    assert.equal(env.STAMP_SCRIPT, '${{ github.action_path }}/stamp.mjs');
    assert.ok(existsSync(join(REPO_ROOT, ACTION, 'stamp.mjs')));
    assert.equal(env.STAMP_RUNNER, 'ci');
  });

  test('installs strace only for run, and only when it is missing', () => {
    const install = step('Install strace');
    assert.equal(install.if, "inputs.command == 'run'");
    assert.match(install.run, /command -v strace/);
  });

  test('the run step passes the command and args on, and records the exit status without failing', () => {
    const repo = makeRepo({ t: PASS });
    const out = githubOutput();
    const env = { STAMP_SCRIPT: SCRIPT, STAMP_RUNNER: 'ci', STAMP_COMMAND: 'check', STAMP_ARGS: '--require-traced', GITHUB_OUTPUT: out, HOME: repo };
    const stale = runWorkflowStep(step('Run stamp.mjs').run, env, { cwd: repo });
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stdout, /MISSING\s+t/);
    assert.equal(readFileSync(out, 'utf-8'), 'status=1\n');

    const out2 = githubOutput();
    const ran = runWorkflowStep(step('Run stamp.mjs').run, { ...env, STAMP_COMMAND: 'run', STAMP_ARGS: '--no-trace', GITHUB_OUTPUT: out2 }, { cwd: repo });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(readFileSync(out2, 'utf-8'), 'status=0\n');
    assert.equal(stampOf(repo, 't').runner, 'ci');
  });

  test('the run step refuses a command that is not check, run or audit', () => {
    const repo = makeRepo({ t: PASS });
    const r = runWorkflowStep(step('Run stamp.mjs').run, { STAMP_SCRIPT: SCRIPT, STAMP_COMMAND: 'list; rm -rf .', STAMP_ARGS: '', GITHUB_OUTPUT: githubOutput(), HOME: repo }, { cwd: repo });
    assert.equal(r.status, 2);
    assert.ok(existsSync(join(repo, 'src/a.txt')));
  });

  describe('the commit step', () => {
    const cloneWithStamp = () => {
      const origin = makeRepo({ t: PASS });
      const work = join(mkdtempSync(join(tmpdir(), 'stamped-work-')), 'clone');
      git(tmpdir(), 'clone', '-q', `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      stamp(work, ['run', '--no-trace']);
      return { origin, work };
    };
    const commit = (work: string) => runWorkflowStep(step('Commit stamps').run, { HOME: work }, { cwd: work });

    test('runs only when commit is true, and even when the script failed', () => {
      assert.equal(step('Commit stamps').if, "always() && inputs.commit == 'true'");
    });

    test('commits .stamps as stamp-bot, and nothing else, and pushes', () => {
      const { origin, work } = cloneWithStamp();
      write(work, 'src/a.txt', 'an unrelated edit\n');
      const r = commit(work);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(git(origin, 'log', '-1', '--format=%an <%ae>', 'main'), 'stamp-bot <stamp-bot@users.noreply.github.com>');
      assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
    });

    test('commits nothing when no stamp changed', () => {
      const { origin, work } = cloneWithStamp();
      commit(work);
      const head = git(origin, 'rev-parse', 'main');
      const again = commit(work);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(git(origin, 'rev-parse', 'main'), head);
    });

    test('does nothing in a repo with no stamps yet', () => {
      const repo = makeRepo({ t: PASS });
      assert.equal(commit(repo).status, 0);
    });
  });

  test("the last step exits with the script's status", () => {
    const last = action().runs.steps.at(-1);
    assert.equal(last.env.STATUS, '${{ steps.stamp.outputs.status }}');
    assert.equal(step('Run stamp.mjs').id, 'stamp');
    assert.equal(runWorkflowStep(last.run, { STATUS: '1' }).status, 1);
    assert.equal(runWorkflowStep(last.run, { STATUS: '0' }).status, 0);
  });
});

describe('stamped-tests: the example workflow', () => {
  const PATH = `${PLUGIN}/skills/stamped-tests/assets/github-workflow.yml`;
  const load = () => loadWorkflow(join(REPO_ROOT, PATH));
  const version = () => JSON.parse(read(`${PLUGIN}/.claude-plugin/plugin.json`)).version;
  const stampSteps = (job: string) => load().workflow.jobs[job].steps.filter((s: any) => String(s.uses ?? '').includes('stamped-tests/action@'));

  test("every job calls the action at the tag of the manifest's version, and none runs a copied script", () => {
    const uses = `t-d-d/claude-plugins/plugins/stamped-tests/action@stamped-tests--v${version()}`;
    for (const job of ['stamp', 'gate', 'audit']) {
      assert.ok(stampSteps(job).length > 0, `the ${job} job does not call the action`);
      for (const s of stampSteps(job)) assert.equal(s.uses, uses);
    }
    assert.doesNotMatch(load().codeOnly, /node\s+\S*stamp\.mjs/);
  });

  test('stamp runs strictly and commits, gate checks trace and author with full history, audit audits', () => {
    const [run, verify] = stampSteps('stamp');
    assert.deepEqual({ ...run.with }, { command: 'run', args: '--strict', commit: true });
    assert.deepEqual({ ...verify.with }, { command: 'check', args: '--require-traced' });
    const gate = load().workflow.jobs.gate;
    assert.equal(gate.steps.find((s: any) => String(s.uses).startsWith('actions/checkout@')).with['fetch-depth'], 0);
    assert.deepEqual({ ...stampSteps('gate')[0].with }, { command: 'check', args: '--require-traced --require-author=stamp-bot' });
    assert.deepEqual({ ...stampSteps('audit')[0].with }, { command: 'audit' });
  });

  test('stamp checks out the branch itself, with the optional push token, and only it may write', () => {
    const jobs = load().workflow.jobs;
    const checkout = jobs.stamp.steps.find((s: any) => String(s.uses).startsWith('actions/checkout@'));
    assert.equal(checkout.with.ref, '${{ github.head_ref || github.ref_name }}');
    assert.equal(checkout.with.token, '${{ secrets.STAMP_PUSH_TOKEN || github.token }}');
    assert.deepEqual({ ...jobs.stamp.permissions }, { contents: 'write' });
    assert.deepEqual({ ...jobs.gate.permissions }, { contents: 'read' });
    assert.deepEqual({ ...jobs.audit.permissions }, { contents: 'read' });
  });

  test('it keeps the notes on squash merges and fork pull requests', () => {
    assert.match(load().raw, /[Ss]quash/);
    assert.match(load().raw, /fork/);
  });
});
