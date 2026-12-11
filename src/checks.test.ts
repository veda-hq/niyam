import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { parse } from 'yaml';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}

const CHECKS = readFileSync(new URL('../.github/workflows/checks.yml', import.meta.url), 'utf8');
const jobs = (parse(CHECKS) as { jobs: Record<string, { steps: Step[] }> }).jobs;
/** shared-guard.yml, read in the tests that need it. */
const sharedGuard = (): string => readFileSync(new URL('../.github/workflows/shared-guard.yml', import.meta.url), 'utf8');
const CALLER = 'example-org/example-app/.github/workflows/niyam.yml@refs/heads/main';
/** The release each job runs, as checks.yml spells it: niyam-ref, else main. */
const REF = "inputs.niyam-ref || 'main'";

describe('checks.yml', () => {
  it("runs every job's CLI from the workflow's own commit, the ref only where GitHub has no job.workflow_sha", () => {
    const checkouts = Object.entries(jobs).flatMap(([name, job]) => job.steps.filter((step) => step.with?.path === '.niyam').map((step) => [name, step] as const));
    assert.ok(checkouts.length >= 7, 'each job that runs the CLI, and Settings, checks it out');
    for (const [name, step] of checkouts) {
      assert.equal(step.with?.repository, "${{ job.workflow_repository || 'veda-hq/niyam' }}", name);
      assert.equal(step.with?.ref, `\${{ job.workflow_sha || ${REF} }}`, name);
    }
    assert.doesNotMatch(CHECKS, /path: \.process-rules|\.process-rules\//, 'checked out under .niyam since P-56');
    for (const [name, job] of Object.entries(jobs)) {
      for (const step of job.steps.filter((one) => one.run?.includes('src/cli.ts'))) assert.match(step.run ?? '', /^node \.niyam\/src\/cli\.ts /, name);
    }
  });

  it("moves the board once Work rules passes for a pull request from the repository, with the board app's token where the caller passes its secrets", () => {
    type Job = { if: string; needs?: string; permissions: Record<string, string>; env: Record<string, string>; steps: (Step & { id?: string; if?: string; env?: Record<string, string>; 'continue-on-error'?: boolean })[] };
    const started = jobs.started as unknown as Job;
    const workRules = jobs['work-rules'] as unknown as Job;
    // P-73: after Work rules, on every event it runs on, so a slice that passes later still moves, and a re-run of a failed Work rules runs it too.
    assert.equal(started.needs, 'work-rules');
    assert.equal(started.if.replace(/\s+/g, ' ').trim(), `${workRules.if} && github.event.pull_request.head.repo.full_name == github.repository`);
    assert.equal(workRules.if, "github.event_name == 'pull_request' && github.event.action != 'closed'");
    assert.deepEqual(started.permissions, { contents: 'read', issues: 'read', 'pull-requests': 'read' }, 'read-only, as the caller that runs on pull requests grants');
    const secrets = (parse(CHECKS) as { on: { workflow_call: { secrets: Record<string, { required: boolean }> } } }).on.workflow_call.secrets;
    for (const name of ['NIYAM_BOARD_APP_ID', 'NIYAM_BOARD_APP_KEY']) assert.equal(secrets[name]?.required, false, `${name} is optional, so callers from before it still run`);
    const token = started.steps.find((step) => step.id === 'board');
    assert.match(token?.uses ?? '', /^actions\/create-github-app-token@[0-9a-f]{40}$/, 'pinned to a full commit sha');
    assert.equal(started.env.BOARD_APP_ID, '${{ secrets.NIYAM_BOARD_APP_ID }}');
    assert.equal(token?.if, "env.BOARD_APP_ID != ''", 'made only where the caller passes the secrets');
    assert.equal(token?.['continue-on-error'], true, 'a token GitHub will not make fails nothing');
    assert.deepEqual(token?.with, {
      'client-id': '${{ secrets.NIYAM_BOARD_APP_ID }}',
      'private-key': '${{ secrets.NIYAM_BOARD_APP_KEY }}',
      'permission-organization-projects': 'write',
      'permission-issues': 'read',
    });
    const run = started.steps.find((step) => step.run?.includes('pr-started'));
    assert.deepEqual(run?.env, { GH_TOKEN: '${{ github.token }}', NIYAM_BOARD_TOKEN: '${{ steps.board.outputs.token }}' });
    // The app's key is used by the token step alone.
    assert.equal(CHECKS.match(/secrets\.NIYAM_BOARD_APP_KEY/g)?.length, 1);
  });

  it('runs the hourly sweep as one job, Hourly, each step even if an earlier one failed, and keeps every other name (#784)', () => {
    type Job = { name: string; if?: string; permissions?: unknown; concurrency?: unknown; 'timeout-minutes': number; steps: (Step & { if?: string; env?: Record<string, string> })[] };
    const all = jobs as unknown as Record<string, Job>;
    const hourly = "github.event_name == 'schedule' && github.event.schedule == '41 * * * *'";
    const ifs = Object.fromEntries(['settings', 'needs-owner', 'issue-type', 'work-done', 'hourly'].map((key) => [key, all[key]?.if?.replace(/\s+/g, ' ').trim()]));
    assert.deepEqual(ifs, {
      settings: "github.event_name != 'schedule' || github.event.schedule != '41 * * * *'",
      'needs-owner':
        "github.event_name == 'issue_comment' || github.event_name == 'pull_request_review_comment' || github.event_name == 'workflow_dispatch' || (github.event_name == 'issues' && (github.event.action == 'labeled' || github.event.action == 'reopened'))",
      'issue-type': "github.event_name == 'issues' && (github.event.action == 'opened' || github.event.action == 'reopened')",
      'work-done': "github.event_name == 'workflow_dispatch'",
      hourly,
    });
    // No other job runs on the hourly cron: the weekly job leaves it out, and the pull request jobs run on pull requests alone.
    for (const [key, job] of Object.entries(all)) if (key !== 'hourly' && key !== 'settings') assert.doesNotMatch(job.if ?? '', /== '41 \* \* \* \*'/, key);
    const job = all.hourly as Job;
    assert.equal(job.name, 'Hourly');
    assert.equal(job.permissions, undefined, "the caller's permissions: the client's niyam-asks job grants issues and pull-requests write");
    assert.deepEqual(job.concurrency, all['work-done']?.concurrency);
    assert.deepEqual(job.concurrency, { group: 'niyam-work-done-${{ github.repository }}', 'cancel-in-progress': false });
    assert.equal(job['timeout-minutes'], 10);
    assert.deepEqual(
      job.steps.filter((step) => step.run).map((step) => [step.name, step.if, step.run, step.env]),
      [
        ['Needs you', '${{ !cancelled() }}', 'node .niyam/src/cli.ts needs-owner', { GH_TOKEN: '${{ github.token }}' }],
        ['Issue type', '${{ !cancelled() }}', 'node .niyam/src/cli.ts issue-type', { GH_TOKEN: '${{ github.token }}' }],
        ['Work item done', '${{ !cancelled() }}', 'node .niyam/src/cli.ts work-done', { GH_TOKEN: '${{ github.token }}' }],
      ],
    );
    assert.deepEqual(
      job.steps.slice(0, 3).map((step) => step.uses?.replace(/@.*/, '')),
      ['actions/checkout', 'actions/checkout', 'actions/setup-node'],
      'the default branch, the CLI and Node, as the three jobs check out',
    );
    assert.deepEqual(
      Object.values(all).map((one) => one.name),
      ['Settings', 'PR identity', 'Work rules', 'Design frames', 'Slice done', 'Slice started', 'Decisions, weekly', 'Needs you', 'Issue type', 'Work item done', 'Hourly'],
      'no job or required check but Hourly is new or renamed',
    );
  });

  it('runs every job, the shared Guard\'s judge too, on the runner the caller names, else ubuntu-latest (#783)', () => {
    for (const [file, text] of [
      ['checks.yml', CHECKS],
      ['shared-guard.yml', sharedGuard()],
    ] as const) {
      const doc = parse(text) as { on: { workflow_call: { inputs: Record<string, unknown> } }; jobs: Record<string, { 'runs-on': string }> };
      assert.deepEqual(doc.on.workflow_call.inputs.runner, { description: `The runner label ${file === 'checks.yml' ? 'every job here runs' : 'the judge runs'} on`, type: 'string', default: 'ubuntu-latest' }, file);
      for (const [name, job] of Object.entries(doc.jobs)) assert.equal(job['runs-on'], '${{ inputs.runner }}', `${file}: ${name}`);
      assert.doesNotMatch(text, /^\s*runs-on: (?!\$\{\{ inputs\.runner \}\}$)/m, `${file}: no job runs on a runner of its own`);
    }
    assert.equal(Object.keys(jobs).length, 11, 'every job of checks.yml is held above');
  });

  it('takes niyam-ref and runner alone, and keeps the decisions job on the key every release shares (P-57)', () => {
    const inputs = (parse(CHECKS) as { on: { workflow_call: { inputs: Record<string, { type: string; default: string }> } } }).on.workflow_call.inputs;
    assert.deepEqual(Object.keys(inputs), ['niyam-ref', 'runner']);
    assert.deepEqual([inputs['niyam-ref']?.type, inputs['niyam-ref']?.default], ['string', ''], 'unset is empty, so main is taken');
    const env = jobs.settings?.steps.find((step) => step.name === 'Check niyam-ref names the release that runs') as Step & { env?: Record<string, string> };
    assert.equal(env.env?.REF, `\${{ ${REF} }}`);
    assert.match(CHECKS, /^ {6}group: niyam-decisions-\$\{\{ github\.repository \}\}$/m);
    assert.equal(CHECKS.match(/process-rules|PROCESS_RULES/g), null, 'no old name left');
  });

  // actionlint resolves a local reusable workflow's inputs, so callers passing each input lint clean and one
  // passing an input checks.yml does not declare is refused, as GitHub refuses the run. CI lints checks.yml itself.
  const actionlint = spawnSync('actionlint', ['-version'], { encoding: 'utf8' }).status === 0;
  it('lints clean for a caller passing niyam-ref, or the runner to the checks and the shared Guard, and refuses one passing another, the name before P-56 too, with actionlint', { skip: !actionlint && 'actionlint is not installed' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'niyam-lint-'));
    try {
      spawnSync('git', ['init', '-q', dir]);
      mkdirSync(join(dir, '.github/workflows'), { recursive: true });
      writeFileSync(join(dir, '.github/workflows/checks.yml'), CHECKS);
      writeFileSync(join(dir, '.github/actionlint.yaml'), readFileSync(new URL('../.github/actionlint.yaml', import.meta.url), 'utf8'));
      for (const input of ['niyam-ref', 'process-rules-ref', 'other-ref']) {
        writeFileSync(join(dir, `.github/workflows/${input}.yml`), `name: niyam\non: pull_request\njobs:\n  niyam:\n    name: niyam\n    uses: ./.github/workflows/checks.yml\n    with:\n      ${input}: v1.2.3\n`);
      }
      // The runner as onboard passes it, to the checks and to the shared Guard (#783).
      const runner = "      runner: ${{ vars.NIYAM_RUNNER || 'ubuntu-latest' }}\n";
      writeFileSync(join(dir, '.github/workflows/runner.yml'), `name: niyam\non: pull_request\njobs:\n  niyam:\n    name: niyam\n    uses: ./.github/workflows/checks.yml\n    with:\n      niyam-ref: v1.2.3\n${runner}`);
      writeFileSync(join(dir, '.github/workflows/shared-guard.yml'), sharedGuard());
      writeFileSync(join(dir, '.github/workflows/guard.yml'), `name: guard\non: pull_request_target\njobs:\n  niyam-guard:\n    name: niyam-guard\n    uses: ./.github/workflows/shared-guard.yml\n    with:\n${runner}`);
      const result = spawnSync('actionlint', ['-format', '{{json .}}'], { cwd: dir, encoding: 'utf8' });
      const errors = (JSON.parse(result.stdout || '[]') as { filepath: string; message: string }[]).map((error) => `${error.filepath.replace(/^.*\.github\/workflows\//, '')}: ${error.message}`);
      assert.equal(errors.length, 2, errors.join('\n'));
      assert.match(errors.find((error) => error.startsWith('other-ref.yml')) ?? '', /^other-ref\.yml: input "other-ref" is not defined/);
      assert.match(errors.find((error) => error.startsWith('process-rules-ref.yml')) ?? '', /^process-rules-ref\.yml: input "process-rules-ref" is not defined/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("Settings' file check, which reads .github/niyam.json alone (P-57)", () => {
    const script = jobs.settings?.steps.find((step) => step.name === 'Check .github/niyam.json')?.run ?? '';
    const repoWith = (files: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), 'niyam-settings-'));
      mkdirSync(join(dir, '.github'));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, '.github', name), text);
      const result = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } });
      rmSync(dir, { recursive: true, force: true });
      return result;
    };

    it('reads .github/niyam.json, whatever else is there', () => {
      const pair = (owner: string) => `{"owner": "${owner}", "agent": "ExampleBot"}`;
      const result = repoWith({ 'niyam.json': pair('new-owner'), 'process-rules.json': pair('old-owner') });
      assert.equal(result.status, 0, result.stdout);
      assert.equal(result.stdout.trim(), 'niyam: owner new-owner approves; agent ExampleBot builds.');
    });

    it('fails without it, the file before niyam not read, and names it when it is wrong', () => {
      for (const files of [{}, { 'process-rules.json': '{"owner": "old-owner", "agent": "ExampleBot"}' }]) {
        const missing = repoWith(files);
        assert.equal(missing.status, 1);
        assert.equal(missing.stdout.trim(), '::error file=.github/niyam.json::.github/niyam.json is missing; run niyam onboard');
      }
      const wrong = repoWith({ 'niyam.json': '[]' });
      assert.equal(wrong.status, 1);
      assert.match(wrong.stdout, /^::error file=\.github\/niyam\.json::/);
    });
  });

  describe("Settings' niyam-ref check", () => {
    const script = jobs.settings?.steps.find((step) => step.name === 'Check niyam-ref names the release that runs')?.run ?? '';
    const dir = mkdtempSync(join(tmpdir(), 'niyam-checks-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const cli = join(dir, '.niyam');
    mkdirSync(cli);
    writeFileSync(join(cli, 'package.json'), '{"version": "0.5.33"}\n');
    const git = (...args: string[]) => spawnSync('git', ['-C', cli, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'release');
    const sha = git('rev-parse', 'HEAD').stdout.trim();
    const run = (ref: string, own = sha, server = 'https://github.com') =>
      spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, REF: ref, CALLER, OWN_SHA: own, SERVER: server } });

    it('passes a ref that names the release that runs, by version or by commit', () => {
      for (const ref of ['v0.5.33', sha]) {
        const result = run(ref);
        assert.equal(result.status, 0, `${ref}: ${result.stdout}${result.stderr}`);
        assert.equal(result.stdout.trim(), `niyam: niyam-ref ${ref} is the release that runs, v0.5.33 (${sha}).`);
      }
    });

    it('fails a ref Dependabot left behind, naming the caller file and both fixes', () => {
      for (const ref of ['v0.5.19', 'f'.repeat(40)]) {
        const result = run(ref);
        assert.equal(result.status, 1, ref);
        assert.equal(
          result.stdout.trim(),
          `::error file=.github/workflows/niyam.yml::niyam-ref is ${ref}, but this workflow runs the shared checks at v0.5.33. Dependabot and Renovate move only a job's uses: line. Run niyam onboard with v0.5.33, which moves every pin, or set niyam-ref: v0.5.33 on every job.`,
        );
      }
    });

    it('warns on github.com when GitHub gives no job.workflow_sha, as the CLI then came from the ref itself', () => {
      const result = run('v0.5.33', '');
      assert.equal(result.status, 0);
      assert.match(result.stdout, /^::warning::GitHub gave no job\.workflow_sha, so the checks run the CLI at niyam-ref v0\.5\.33, which may not be their own release\.\n/);
      assert.doesNotMatch(run('v0.5.33', '', 'https://ghe.example.com').stdout, /::warning::/);
      assert.doesNotMatch(run('v0.5.33').stdout, /::warning::/);
    });

    it('lets a branch through, saying which release runs, though it looks like a version or a commit', () => {
      for (const ref of ['main', 'v2-preview', 'v0.5.33-rc', 'deadbeef', sha.slice(0, 12)]) {
        const result = run(ref);
        assert.equal(result.status, 0, ref);
        assert.equal(result.stdout.trim(), `niyam: niyam-ref is the branch ${ref}; these checks run v0.5.33 (${sha}).`);
      }
    });
  });
});
