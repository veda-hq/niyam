import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Call, FakeSys, REQUEST_FAILED, capture, requestFails } from './fake.test.ts';
import { guardCaller } from './guard-caller.ts';
import { ISSUE_TYPES } from './issue-types.ts';
import { FOLDER_PREFIX, REVOKE, folderRoot, leftBehind, ownerStep, ownerStepArgs, stepScope } from './owner-step.ts';
import { run } from './run.ts';
import type { ExecResult } from './types.ts';

const OWNER = 'example-owner';
const SECRET = 'gho_throwaway_secret';
/** The token a second approval, `gh auth refresh`, leaves in the folder. */
const REFRESHED = 'gho_refreshed_secret';
const ROOT = '/var/folders/xy/T';
const DIR = `${ROOT}/${FOLDER_PREFIX}1`;

type Reply = { status: number; json?: unknown } | ((body: unknown) => { status: number; json?: unknown });

/**
 * A Mac where the owner signs in to gh in the browser, and GitHub answers `gh api` from `replies`,
 * naming `scopes` for the sign-in's token and `refreshed` for the one a second approval leaves.
 */
function world(replies: Record<string, Reply> = {}, scopes = 'admin:org, gist, read:org, repo', refreshed = scopes): { sys: FakeSys; api: Call[] } {
  const sys = new FakeSys();
  sys.ghToken = SECRET;
  const api: Call[] = [];
  const routes: Record<string, Reply> = { 'GET user': { status: 200, json: { login: OWNER } }, ...replies };
  sys.execOverride = (call): ExecResult | undefined => {
    if (call.command === 'getconf') return { code: 0, stdout: `${ROOT}/\n`, stderr: '' };
    if (call.command !== 'gh' || call.args[0] !== 'api') return undefined;
    api.push(call);
    const at = call.args.indexOf('--method');
    const method = at === -1 ? 'GET' : (call.args[at + 1] as string);
    const route = routes[`${method} ${call.args[1]}`] ?? { status: 404, json: { message: 'Not Found' } };
    const { status, json } = typeof route === 'function' ? route(call.input === undefined ? undefined : JSON.parse(call.input)) : route;
    const body = json === undefined ? '' : JSON.stringify(json);
    const held = sys.files.get(`${call.env?.GH_CONFIG_DIR}/hosts.yml`) ?? '';
    const granted = held.includes(`oauth_token: ${REFRESHED}`) ? refreshed : scopes;
    const head = call.args.includes('--include') ? `HTTP/2.0 ${status} OK\r\nX-Oauth-Scopes: ${granted}\r\nContent-Type: application/json\r\n\r\n` : '';
    return status < 400 ? { code: 0, stdout: `${head}${body}`, stderr: '' } : { code: 1, stdout: `${head}${body}`, stderr: `gh: ${(json as { message?: string })?.message ?? 'failed'} (HTTP ${status})\n` };
  };
  sys.answers = ['yes'];
  return { sys, api };
}

const ADMIN = { status: 200, json: { role: 'admin', state: 'active' } };
const types = (enabled: Record<string, boolean>): { status: number; json: unknown } => ({
  status: 200,
  json: ISSUE_TYPES.filter((type) => type.name in enabled).map((type, at) => ({ id: at + 1, ...type, is_enabled: enabled[type.name] })),
});

/** What a run must never do with the token: put it in a command's arguments, its output, or a file outside the throwaway folder. */
function noLeak(sys: FakeSys, out: string[], err: string[]): void {
  for (const secret of [SECRET, REFRESHED]) {
    for (const call of sys.calls) assert.ok(!JSON.stringify({ args: call.args, env: call.env, input: call.input }).includes(secret), `token in a command's arguments, environment or input: ${call.command}`);
    for (const line of [...out, ...err]) assert.ok(!line.includes(secret), `token printed: ${line}`);
    for (const [path, data] of sys.files) if (data.includes(secret)) assert.ok(path.startsWith(`${DIR}/`), `token written to ${path}`);
  }
}

/**
 * The throwaway folder deleted, never `gh auth logout` (it deletes gh's keychain entries whatever
 * GH_CONFIG_DIR says), and the revoke link the last line.
 */
function cleaned(sys: FakeSys, out: string[]): void {
  assert.ok(sys.removed.includes(DIR));
  assert.ok(![...sys.files.keys()].some((path) => path.startsWith(`${DIR}/`)));
  assert.ok(!sys.calls.some((call) => call.command === 'gh' && call.args[0] === 'auth' && !['login', 'refresh'].includes(call.args[1] as string)));
  assert.equal(out.at(-1), `The GitHub CLI token stays valid on GitHub until you revoke it: ${REVOKE}`);
  assert.equal(sys.interrupts.length, 0);
}

/** `sys`'s gh answering `gh api <path>`, a read, as given here: its own stdout, stderr and exit code. */
function rawly(sys: FakeSys, path: string, reply: ExecResult | (() => ExecResult)): void {
  const inner = sys.execOverride;
  sys.execOverride = (call) => (call.command === 'gh' && call.args[0] === 'api' && call.args[1] === path && !call.args.includes('--method') ? (typeof reply === 'function' ? reply() : reply) : inner(call));
}

/** Each command run from now on, with the names of the options it was given. */
function optionsOf(sys: FakeSys): { command: string; keys: string[] }[] {
  const seen: { command: string; keys: string[] }[] = [];
  const exec = sys.exec.bind(sys);
  sys.exec = (command, args, options = {}) => {
    seen.push({ command, keys: Object.keys(options) });
    return exec(command, args, options);
  };
  return seen;
}

/** A route that answers `first` the first time and `later` every time after. */
function once(first: Reply, later: Reply): Reply {
  let asked = 0;
  return (body) => {
    const reply = asked++ === 0 ? first : later;
    return typeof reply === 'function' ? reply(body) : reply;
  };
}

/** What a run printed after the sign-in's own lines: from "signed in as", or from the first result when it stopped before. */
const afterSignIn = (out: string[]): string[] => out.slice(Math.max(0, out.findIndex((line) => /^ {2}signed in as |^[✓✗] /.test(line))));

const REVOKED = 'The GitHub CLI token stays valid on GitHub until you revoke it: https://github.com/settings/applications';
const HEADER = ['-H', 'X-GitHub-Api-Version: 2022-11-28'];

describe('owner-step arguments', () => {
  it('reads each step', () => {
    assert.deepEqual(ownerStepArgs(['issue-types', 'veda-hq']), { step: 'issue-types', org: 'veda-hq' });
    assert.deepEqual(ownerStepArgs(['label', 'veda-hq/niyam', '#240', 'add', 'approved']), { step: 'label', repo: 'veda-hq/niyam', number: 240, action: 'add', label: 'approved' });
    assert.deepEqual(ownerStepArgs(['required-checks', 'veda-hq/niyam', 'main']), { step: 'required-checks', repo: 'veda-hq/niyam', ruleset: 'main', checks: [] });
    assert.deepEqual(ownerStepArgs(['required-checks', 'veda-hq/niyam', 'main', '--check', 'veda-checks / Checks', '--check', 'Guard', '--check', 'Guard']), {
      step: 'required-checks',
      repo: 'veda-hq/niyam',
      ruleset: 'main',
      checks: ['veda-checks / Checks', 'Guard'],
    });
    assert.equal(stepScope({ step: 'issue-types', org: 'x' }), 'admin:org');
    assert.equal(stepScope({ step: 'required-checks', repo: 'a/b', ruleset: 'main', checks: [] }), 'repo');
  });

  it('refuses anything else as bad usage, before any sign-in', async () => {
    const bad: [string[], RegExp][] = [
      [[], /takes one of: issue-types <org>/],
      [['tea'], /no step "tea"/],
      [['issue-types'], /takes one argument/],
      [['issue-types', 'not/an-org'], /organisation's login/],
      [['label', 'veda-hq/niyam', '7', 'add'], /takes 4 arguments/],
      [['label', 'niyam', '7', 'add', 'approved'], /owner\/name, not "niyam"/],
      [['label', 'veda-hq/niyam', 'x7', 'add', 'approved'], /number, not "x7"/],
      [['label', 'veda-hq/niyam', '7', 'toggle', 'approved'], /add or remove/],
      [['label', 'veda-hq/niyam', '7', 'add', 'bug'], /approved and do-not-merge alone/],
      [['required-checks', 'veda-hq/niyam', ' '], /ruleset id or name/],
      [['required-checks', 'veda-hq/niyam'], /takes a repository and a ruleset before any --check: required-checks <owner\/repo> <ruleset id or name> \[--check <name>\]…/],
      [['required-checks', 'veda-hq/niyam', '--check', 'Guard'], /takes a repository and a ruleset before any --check/],
      [['required-checks', 'veda-hq/niyam', '--check'], /takes a repository and a ruleset before any --check/],
      [['required-checks', 'veda-hq/niyam', 'main', '--check'], /needs a check name after --check/],
      [['required-checks', 'veda-hq/niyam', 'main', '--check', ' '], /needs a check name after --check/],
      [['required-checks', 'veda-hq/niyam', 'main', '--check', '--check'], /needs a check name after --check/],
      [['required-checks', 'veda-hq/niyam', 'main', '--force'], /takes only --check <name> after the ruleset, not "--force"/],
      [['required-checks', 'veda-hq/niyam', 'main', 'Guard'], /takes only --check <name> after the ruleset, not "Guard"/],
    ];
    for (const [args, why] of bad) {
      const { sys } = world();
      const { io, err } = capture();
      assert.equal(await run(['owner-step', ...args], io, () => sys), 2, args.join(' '));
      assert.match(err.join('\n'), why);
      assert.equal(sys.temps.length, 0);
    }
  });

  it('says exactly what is wrong, with the usage line of the step', () => {
    const usage =
      'owner-step takes one of: issue-types <org>; label <owner/repo> <number> <add|remove> <approved|do-not-merge>; required-checks <owner/repo> <ruleset id or name> [--check <name>]…';
    const cases: [string[], string][] = [
      [[], usage],
      [['tea'], `owner-step has no step "tea"; ${usage}`],
      [['issue-types'], 'owner-step issue-types takes one argument: issue-types <org>'],
      [['label', 'veda-hq/niyam', '7'], 'owner-step label takes 4 arguments: label <owner/repo> <number> <add|remove> <approved|do-not-merge>'],
      [['label', 'veda-hq/niyam', '7x', 'add', 'approved'], 'owner-step label needs an issue or pull request number, not "7x"'],
      [['label', '-bad/app', '7', 'add', 'approved'], 'owner-step label needs a repository as owner/name, not "-bad/app"'],
      [['label', 'veda-hq/niyam/x', '7', 'add', 'approved'], 'owner-step label needs a repository as owner/name, not "veda-hq/niyam/x"'],
      [['required-checks', 'veda-hq/niyam', ' '], 'owner-step required-checks needs a ruleset id or name'],
      [['required-checks', '--check', 'Guard', 'main'], 'owner-step required-checks takes a repository and a ruleset before any --check: required-checks <owner/repo> <ruleset id or name> [--check <name>]…'],
    ];
    for (const [args, message] of cases) assert.throws(() => ownerStepArgs(args), { message }, args.join(' '));
  });

  it('takes one-letter logins and owners, and names the page that revokes the token', () => {
    assert.deepEqual(ownerStepArgs(['issue-types', 'x']), { step: 'issue-types', org: 'x' });
    assert.deepEqual(ownerStepArgs(['label', 'x/y', '7', 'remove', 'do-not-merge']), { step: 'label', repo: 'x/y', number: 7, action: 'remove', label: 'do-not-merge' });
    assert.equal(REVOKE, 'https://github.com/settings/applications');
  });
});

describe('owner-step', () => {
  it('refuses in an agent session, and without a terminal, before any folder or sign-in', async () => {
    for (const env of [{ NIYAM_AGENT: 'ExampleBot' }, { CLAUDECODE: '1' }]) {
      const { sys } = world();
      sys.env = env;
      const { io, err } = capture();
      assert.equal(await run(['owner-step', 'issue-types', 'veda-hq'], io, () => sys), 1);
      assert.match(err.join('\n'), /your own terminal, not in an agent session/);
      assert.equal(sys.temps.length, 0);
      assert.equal(sys.calls.length, 0);
    }
    const { sys } = world();
    sys.tty = false;
    const { io, err } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
    assert.match(err.join('\n'), /no terminal to ask in/);
    assert.equal(sys.temps.length, 0);
  });

  it('adds the issue types an organisation lacks, enables the disabled ones, in a throwaway gh signed out after', async () => {
    let listed = types({ 'Work item': true, State: false, Decision: true, Brief: true });
    const { sys, api } = world({
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET orgs/veda-hq/issue-types': () => listed,
      'POST orgs/veda-hq/issue-types': (body) => {
        listed = { status: 200, json: [...(listed.json as object[]), { id: 9, ...(body as object) }] };
        return { status: 201, json: body };
      },
      'PUT orgs/veda-hq/issue-types/2': (body) => {
        listed = { status: 200, json: (listed.json as { id: number }[]).map((type) => (type.id === 2 ? { ...type, ...(body as object) } : type)) };
        return { status: 200, json: body };
      },
    });
    sys.env = { GH_TOKEN: 'ghp_agent', TMPDIR: '/elsewhere', PATH: '/usr/bin' };
    const { io, out, err } = capture();
    assert.equal(await run(['owner-step', 'issue-types', 'veda-hq'], io, () => sys), 0);
    const login = sys.calls.find((call) => call.args[1] === 'login');
    assert.deepEqual(login?.args, ['auth', 'login', '-h', 'github.com', '-p', 'https', '--skip-ssh-key', '-w', '-s', 'admin:org', '--insecure-storage']);
    for (const call of sys.calls.filter((one) => one.command === 'gh')) {
      assert.equal(call.env?.GH_CONFIG_DIR, DIR);
      assert.equal(call.env?.GH_PAGER, 'cat');
      assert.equal(call.env?.GH_TOKEN, undefined);
      assert.equal(call.env?.GIT_CONFIG_GLOBAL, `${DIR}/gitconfig`);
    }
    const text = out.join('\n');
    assert.match(text, /one-time code 1881-F156 \(copied\)/);
    assert.match(text, /signed in as example-owner/);
    assert.match(text, /owner-step will make these 2 changes:\n {4}add the issue type Slice \(green\) to veda-hq: .*\n {4}enable the issue type State in veda-hq, now disabled/);
    assert.deepEqual(sys.chosen, ['Make these changes?']);
    assert.ok(text.indexOf('owner-step will') < text.indexOf('✓ veda-hq has the issue type Slice'));
    assert.match(text, /✓ veda-hq has the issue type State, enabled/);
    assert.match(text, /✓ deleted the throwaway gh folder and the token in it/);
    assert.deepEqual(
      api.filter((call) => call.args.includes('--method')).map((call) => `${call.args[call.args.indexOf('--method') + 1]} ${call.args[1]}`),
      ['POST orgs/veda-hq/issue-types', 'PUT orgs/veda-hq/issue-types/2'],
    );
    cleaned(sys, out);
    noLeak(sys, out, err);
  });

  it("pins the folder's own token for every gh call when the keychain holds the owner's own login (#755)", async () => {
    const all = Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true]));
    const { sys, api } = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(all) });
    sys.ghKeychainToken = 'gho_keychain';
    const held: string[] = [];
    const inner = sys.execOverride;
    sys.execOverride = (call) => {
      if (call.args[0] === 'api') held.push(sys.files.get(`${DIR}/hosts.yml`) ?? '');
      return inner(call);
    };
    const { io, out, err } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 0, out.join('\n'));
    assert.equal(held.length, api.length);
    // gh reads the host's own oauth_token before the keychain (go-gh's TokenFromEnvOrConfig).
    for (const hosts of held) assert.match(hosts, new RegExp(`^github\\.com:\\n {4}oauth_token: ${SECRET}\\n`));
    noLeak(sys, out, err);
    cleaned(sys, out);
  });

  it('changes nothing when the organisation has every type, nor before the yes, nor after a no', async () => {
    const all = Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true]));
    const { sys, api } = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(all) });
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 0);
    assert.match(out.join('\n'), /✓ nothing to change: veda-hq has every work model issue type, enabled/);
    assert.deepEqual(sys.chosen, []);
    assert.ok(!api.some((call) => call.args.includes('--method')));
    cleaned(sys, out);

    const no = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types({}) });
    no.sys.answers = ['no'];
    const said = capture();
    assert.equal(await ownerStep(no.sys, said.io, ['issue-types', 'veda-hq']), 0);
    assert.match(said.out.join('\n'), /make these 5 changes[\s\S]*✓ nothing changed: you said no/);
    assert.ok(!no.api.some((call) => call.args.includes('--method')));
    cleaned(no.sys, said.out);
  });

  it('refuses a login that is not an owner, changing nothing', async () => {
    const { sys, api } = world({ 'GET user/memberships/orgs/veda-hq': { status: 200, json: { role: 'member', state: 'active' } }, 'GET orgs/veda-hq/issue-types': types({}) });
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
    assert.match(out.join('\n'), /✗ example-owner is not an owner of the organisation veda-hq; sign in to github.com in the browser as the owner/);
    assert.ok(!api.some((call) => call.args[1] === 'orgs/veda-hq/issue-types'));
    cleaned(sys, out);
  });

  it('fails a sign-in that did not finish, left no token in the folder, or lacks the scope', async () => {
    const declined = world();
    declined.sys.ghToken = undefined;
    const first = capture();
    assert.equal(await ownerStep(declined.sys, first.io, ['issue-types', 'veda-hq']), 1);
    assert.match(first.out.join('\n'), /✗ the GitHub sign-in in the browser did not finish, so nothing changed[\s\S]*✓ deleted the throwaway gh folder/);
    assert.equal(declined.api.length, 0);
    cleaned(declined.sys, first.out);

    // gh said it finished, but its token is not in the folder: gh would read the keychain's, so nothing is asked.
    const elsewhere = world();
    const login = elsewhere.sys.execOverride;
    elsewhere.sys.execOverride = (call) => (call.args[1] === 'login' ? { code: 0, stdout: '', stderr: '' } : login(call));
    const second = capture();
    assert.equal(await ownerStep(elsewhere.sys, second.io, ['issue-types', 'veda-hq']), 1);
    assert.match(second.out.join('\n'), /✗ the GitHub sign-in in the browser did not finish/);
    assert.equal(elsewhere.api.length, 0);

    const narrow = world({}, 'gist, read:org, repo');
    const third = capture();
    assert.equal(await ownerStep(narrow.sys, third.io, ['issue-types', 'veda-hq']), 1);
    assert.match(third.out.join('\n'), /✗ the sign-in did not grant admin:org, so nothing changed/);
    cleaned(narrow.sys, third.out);

    const refused = world({ 'GET user': { status: 401, json: { message: 'Bad credentials' } } });
    const fourth = capture();
    assert.equal(await ownerStep(refused.sys, fourth.io, ['issue-types', 'veda-hq']), 1);
    assert.match(fourth.out.join('\n'), /✗ GitHub did not accept the sign-in \(gh: Bad credentials \(HTTP 401\)\)/);
  });

  describe('when GitHub leaves out the scope gh asked for (#749)', () => {
    const DEVICE = 'https://github.com/login/device';
    const LOGIN = 'auth login -h github.com -p https --skip-ssh-key -w -s admin:org --insecure-storage';
    // --insecure-storage keeps the token in the folder: without it gh 2.105.0 saves it to the keychain.
    const REFRESH = 'auth refresh -h github.com -s admin:org --insecure-storage';
    const NOT_GRANTED = ['✗ the sign-in did not grant admin:org, so nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED];
    /** GitHub's first token keeps an earlier grant's scopes, as on 2026-12-02; a second approval's has `refreshed`. */
    function narrowing(replies: Record<string, Reply> = {}, refreshed = 'admin:org, gist, read:org, repo, workflow'): ReturnType<typeof world> {
      const all = types(Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true])));
      const made = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': all, ...replies }, 'gist, read:org, repo, workflow', refreshed);
      made.sys.ghRefreshToken = REFRESHED;
      return made;
    }
    /** Each gh call, as its arguments, an API call as its path alone. */
    const ghCalls = (sys: FakeSys): string[] => sys.calls.filter((call) => call.command === 'gh').map((call) => (call.args[0] === 'api' ? `api ${call.args[1]}` : call.args.join(' ')));

    it('asks for it once more with gh auth refresh in the same folder, the token kept there, and reads the token again', async () => {
      const { sys } = narrowing();
      const options = optionsOf(sys);
      const { io, out, err } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 0, out.join('\n'));
      assert.deepEqual(ghCalls(sys), [LOGIN, 'api user', REFRESH, 'api user', 'api user/memberships/orgs/veda-hq', 'api orgs/veda-hq/issue-types']);
      assert.deepEqual(
        options.filter((one) => one.command === 'gh').map((one) => one.keys.join(' ')),
        ['env interactive', 'env timeoutMs', 'env interactive', 'env timeoutMs', 'env timeoutMs', 'env timeoutMs'],
      );
      for (const call of sys.calls.filter((one) => one.command === 'gh')) assert.deepEqual([call.env?.GH_CONFIG_DIR, call.env?.GH_TOKEN], [DIR, undefined], call.args.join(' '));
      assert.deepEqual(out.slice(3), [
        '  one-time code 1881-F156 (copied)',
        `  approve it at ${DEVICE}`,
        '  GitHub left out admin:org; approve once more to add it',
        '  one-time code 1881-F156 (copied)',
        `  approve it at ${DEVICE}`,
        '  signed in as example-owner',
        ...afterSignIn(out).slice(1),
      ]);
      assert.deepEqual(sys.opened, [DEVICE, DEVICE]);
      noLeak(sys, out, err);
      cleaned(sys, out);
    });

    it('stops as before when the second approval does not finish, reading no token after it', async () => {
      const { sys } = narrowing();
      sys.ghRefreshToken = undefined;
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
      assert.deepEqual(ghCalls(sys), [LOGIN, 'api user', REFRESH]);
      assert.deepEqual(afterSignIn(out), NOT_GRANTED);
      cleaned(sys, out);
    });

    it('reads nothing when the second approval left its token outside the folder, as in the keychain', async () => {
      const { sys } = narrowing();
      const inner = sys.execOverride;
      sys.execOverride = (call) => {
        if (call.args[1] !== 'refresh') return inner(call);
        // What gh does with the keychain: the token goes there, and out of the folder's file.
        sys.files.set(`${DIR}/hosts.yml`, 'github.com:\n    user: example-owner\n');
        return { code: 0, stdout: '', stderr: '' };
      };
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
      assert.deepEqual(ghCalls(sys), [LOGIN, 'api user', REFRESH]);
      assert.deepEqual(afterSignIn(out), ['✗ the sign-in did not grant admin:org, so nothing changed', '✓ deleted the throwaway gh folder', REVOKED]);
    });

    it('asks once, and stops when the second approval still lacks the scope', async () => {
      const { sys } = narrowing({}, 'gist, read:org, repo, workflow');
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
      assert.deepEqual(ghCalls(sys), [LOGIN, 'api user', REFRESH, 'api user']);
      assert.deepEqual(afterSignIn(out), NOT_GRANTED);
      cleaned(sys, out);
    });

    it('says when GitHub will not take the token from the second approval', async () => {
      const { sys } = narrowing({ 'GET user': once({ status: 200, json: { login: OWNER } }, { status: 401, json: { message: 'Bad credentials' } }) });
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
      assert.deepEqual(ghCalls(sys), [LOGIN, 'api user', REFRESH, 'api user']);
      assert.match(out.join('\n'), /✗ GitHub did not accept the sign-in \(gh: Bad credentials \(HTTP 401\)\), so nothing changed/);
    });

    it('stops at a Ctrl-C that comes as the second approval finishes, asking GitHub nothing more', async () => {
      const { sys } = narrowing();
      const inner = sys.execOverride;
      sys.execOverride = (call) => {
        if (call.args[1] !== 'refresh') return inner(call);
        sys.interrupt();
        sys.files.set(`${DIR}/hosts.yml`, `github.com:\n    oauth_token: ${REFRESHED}\n`);
        return { code: 0, stdout: '', stderr: '' };
      };
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 130);
      assert.deepEqual(ghCalls(sys), [LOGIN, 'api user', REFRESH]);
      assert.deepEqual(afterSignIn(out), ['✗ stopped by Ctrl-C; nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);
    });
  });

  it('cleans up at a Ctrl-C during the sign-in, and stops before the next change at one during a change', async () => {
    const during = world();
    const login = during.sys.execOverride;
    during.sys.execOverride = (call) => {
      if (call.args[1] !== 'login') return login(call);
      during.sys.files.set(`${DIR}/hosts.yml`, `github.com:\n    oauth_token: ${SECRET}\n`);
      during.sys.interrupt();
      return { code: 130, stdout: '', stderr: '' };
    };
    const first = capture();
    assert.equal(await ownerStep(during.sys, first.io, ['issue-types', 'veda-hq']), 130);
    assert.match(first.out.join('\n'), /✗ stopped by Ctrl-C; nothing changed\n✓ deleted the throwaway gh folder and the token in it/);
    cleaned(during.sys, first.out);
    assert.equal(during.sys.removed.filter((path) => path === DIR).length, 1);

    const { sys, api } = world({
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET orgs/veda-hq/issue-types': types({}),
      'POST orgs/veda-hq/issue-types': () => {
        sys.interrupt();
        return { status: 201, json: {} };
      },
    });
    const second = capture();
    assert.equal(await ownerStep(sys, second.io, ['issue-types', 'veda-hq']), 130);
    const text = second.out.join('\n');
    assert.match(text, /✗ add the issue type Work item .*: stopped by Ctrl-C; check it on GitHub/);
    assert.match(text, /✗ add the issue type Slice .*: not done, stopped by Ctrl-C/);
    assert.equal(api.filter((call) => call.args.includes('POST')).length, 1);
    cleaned(sys, second.out);

    // As in a terminal: the Ctrl-C kills the gh call, and its handler runs once the event loop does.
    const killed = world({
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET orgs/veda-hq/issue-types': types({}),
      'POST orgs/veda-hq/issue-types': () => {
        pending = true;
        return { status: 500, json: { message: 'signal: interrupt' } };
      },
    });
    let pending = false;
    killed.sys.sleep = () => {
      if (pending) killed.sys.interrupt();
      pending = false;
      return Promise.resolve();
    };
    const late = capture();
    assert.equal(await ownerStep(killed.sys, late.io, ['issue-types', 'veda-hq']), 130);
    assert.match(late.out.join('\n'), /✗ add the issue type Work item .*: stopped by Ctrl-C; check it on GitHub\n✗ add the issue type Slice .*: not done, stopped by Ctrl-C/);
    assert.equal(killed.api.filter((call) => call.args.includes('POST')).length, 1);
    cleaned(killed.sys, late.out);

    const atYes = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types({}) });
    atYes.sys.choose = () => {
      atYes.sys.interrupt();
      return Promise.resolve(true);
    };
    const third = capture();
    assert.equal(await ownerStep(atYes.sys, third.io, ['issue-types', 'veda-hq']), 130);
    assert.ok(!atYes.api.some((call) => call.args.includes('--method')));
  });

  it('marks a change GitHub did not make ✗, and says when the folder could not be deleted', async () => {
    const { sys } = world({
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET orgs/veda-hq/issue-types': types({}),
      'POST orgs/veda-hq/issue-types': { status: 422, json: { message: 'Validation Failed' } },
    });
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
    assert.match(out.join('\n'), /✗ add the issue type Work item .*: adding Work item: gh: Validation Failed \(HTTP 422\)/);

    const stuck = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true]))) });
    const exists = stuck.sys.exists.bind(stuck.sys);
    stuck.sys.exists = (path) => path === DIR || exists(path);
    const second = capture();
    assert.equal(await ownerStep(stuck.sys, second.io, ['issue-types', 'veda-hq']), 1);
    assert.match(second.out.join('\n'), new RegExp(`✗ could not delete the throwaway gh folder ${DIR}, which holds the token → rm -rf ${DIR}`));

    const throws = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true]))) });
    throws.sys.remove = () => {
      throw new Error('EPERM');
    };
    const third = capture();
    assert.equal(await ownerStep(throws.sys, third.io, ['issue-types', 'veda-hq']), 1);
    assert.match(third.out.join('\n'), /✗ could not delete the throwaway gh folder/);
  });

  it('adds a label to an organisation repository’s issue, as one of its owners', async () => {
    let labels = [{ name: 'bug' }];
    const { sys, api } = world({
      'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } },
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET repos/veda-hq/niyam/labels/approved': { status: 200, json: { name: 'approved' } },
      'GET repos/veda-hq/niyam/issues/240': () => ({ status: 200, json: { title: 'P-51 owner-step', labels } }),
      'POST repos/veda-hq/niyam/issues/240/labels': (body) => {
        labels = [...labels, ...(body as { labels: string[] }).labels.map((name) => ({ name }))];
        return { status: 200, json: labels };
      },
    }, 'gist, read:org, repo');
    const { io, out, err } = capture();
    assert.equal(await ownerStep(sys, io, ['label', 'veda-hq/niyam', '240', 'add', 'approved']), 0);
    assert.deepEqual(sys.calls.find((call) => call.args[1] === 'login')?.args.slice(-3), ['-s', 'repo', '--insecure-storage']);
    const text = out.join('\n');
    assert.match(text, /owner-step will make this change:\n {4}add the label approved to veda-hq\/niyam#240 "P-51 owner-step"/);
    assert.deepEqual(sys.chosen, ['Make this change?']);
    assert.match(text, /✓ veda-hq\/niyam#240 has the label approved/);
    assert.equal(api.find((call) => call.args.includes('POST'))?.input, JSON.stringify({ labels: ['approved'] }));
    cleaned(sys, out);
    noLeak(sys, out, err);
  });

  it('takes a label off a user’s repository as that user, and checks it is gone', async () => {
    let labels = [{ name: 'do-not-merge' }];
    const replies = (owner: string): Record<string, Reply> => ({
      'GET repos/example-owner/app': { status: 200, json: { owner: { login: owner, type: 'User' } } },
      'GET repos/example-owner/app/labels/do-not-merge': { status: 200, json: {} },
      'GET repos/example-owner/app/issues/3': () => ({ status: 200, json: { labels } }),
      'DELETE repos/example-owner/app/issues/3/labels/do-not-merge': () => {
        labels = [];
        return { status: 200, json: [] };
      },
    });
    const { sys } = world(replies('Example-Owner'), 'repo');
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['label', 'example-owner/app', '3', 'remove', 'do-not-merge']), 0);
    assert.match(out.join('\n'), /take the label do-not-merge off example-owner\/app#3\n[\s\S]*✓ example-owner\/app#3 no longer has the label do-not-merge/);

    // Gone already: nothing to change.
    const again = world(replies('example-owner'), 'repo');
    const second = capture();
    assert.equal(await ownerStep(again.sys, second.io, ['label', 'example-owner/app', '3', 'remove', 'do-not-merge']), 0);
    assert.match(second.out.join('\n'), /✓ nothing to change: example-owner\/app#3 does not have the label do-not-merge/);

    labels = [{ name: 'do-not-merge' }];
    const other = world(replies('someone-else'), 'repo');
    const third = capture();
    assert.equal(await ownerStep(other.sys, third.io, ['label', 'example-owner/app', '3', 'remove', 'do-not-merge']), 1);
    assert.match(third.out.join('\n'), /✗ example-owner\/app is someone-else's, not example-owner's/);
  });

  it('refuses a label the repository lacks, and says when the label does not stick', async () => {
    const repo = { 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } }, 'GET user/memberships/orgs/veda-hq': ADMIN };
    const { sys } = world(repo, 'repo');
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
    assert.match(out.join('\n'), /✗ veda-hq\/niyam has no label approved, and owner-step makes none; niyam onboard does/);

    const flaky = world({ ...repo, 'GET repos/veda-hq/niyam/labels/approved': { status: 502, json: { message: 'Bad Gateway' } } }, 'repo');
    const second = capture();
    assert.equal(await ownerStep(flaky.sys, second.io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
    assert.match(second.out.join('\n'), /✗ reading veda-hq\/niyam's label approved: gh: Bad Gateway \(HTTP 502\)/);

    const ignored = world({
      ...repo,
      'GET repos/veda-hq/niyam/labels/approved': { status: 200, json: {} },
      'GET repos/veda-hq/niyam/issues/9': { status: 200, json: { title: 7, labels: [{}] } },
      'POST repos/veda-hq/niyam/issues/9/labels': { status: 200, json: [] },
    }, 'repo');
    const third = capture();
    assert.equal(await ownerStep(ignored.sys, third.io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
    assert.match(third.out.join('\n'), /✗ add the label approved to veda-hq\/niyam#9: GitHub shows veda-hq\/niyam#9 without approved afterwards/);

    const nobody = world({ 'GET repos/veda-hq/niyam': { status: 200, json: {} } }, 'repo');
    const fourth = capture();
    assert.equal(await ownerStep(nobody.sys, fourth.io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
    assert.match(fourth.out.join('\n'), /✗ GitHub did not say who owns veda-hq\/niyam/);
  });

  it('says exactly what it does, and asks gh exactly so, in the throwaway folder alone', async () => {
    let listed = types({ 'Work item': true, State: false, Decision: true, Brief: true });
    const { sys, api } = world({
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET orgs/veda-hq/issue-types': () => listed,
      'POST orgs/veda-hq/issue-types': (body) => {
        listed = { status: 200, json: [...(listed.json as object[]), { id: 9, ...(body as object) }] };
        return { status: 201, json: body };
      },
      'PUT orgs/veda-hq/issue-types/2': (body) => {
        listed = { status: 200, json: (listed.json as { id: number }[]).map((type) => (type.id === 2 ? { ...type, ...(body as object) } : type)) };
        return { status: 200, json: body };
      },
    });
    sys.env = { PATH: '/usr/bin', GH_TOKEN: 'ghp_agent' };
    const options = optionsOf(sys);
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 0);
    const slice = ISSUE_TYPES.find((type) => type.name === 'Slice') ?? assert.fail('no Slice');
    const state = ISSUE_TYPES.find((type) => type.name === 'State') ?? assert.fail('no State');
    assert.deepEqual(out.slice(0, 3), [
      "owner-step issue-types: the work model's issue types in veda-hq",
      "  One browser sign-in to a throwaway gh (scopes admin:org, beside gh's own), its folder deleted afterwards.",
      '  Nothing changes until you say yes.',
    ]);
    assert.deepEqual(afterSignIn(out), [
      '  signed in as example-owner',
      '  owner-step will make these 2 changes:',
      `    add the issue type Slice (green) to veda-hq: ${slice.description}`,
      '    enable the issue type State in veda-hq, now disabled',
      '✓ veda-hq has the issue type Slice, enabled',
      '✓ veda-hq has the issue type State, enabled',
      '✓ deleted the throwaway gh folder and the token in it',
      REVOKED,
    ]);
    assert.deepEqual(
      api.map((call) => [call.args, call.input === undefined ? undefined : JSON.parse(call.input)]),
      [
        [['api', 'user', ...HEADER, '--include'], undefined],
        [['api', 'user/memberships/orgs/veda-hq', ...HEADER], undefined],
        [['api', 'orgs/veda-hq/issue-types', ...HEADER], undefined],
        [['api', 'orgs/veda-hq/issue-types', ...HEADER, '--method', 'POST', '--input', '-'], { ...slice, is_enabled: true }],
        [['api', 'orgs/veda-hq/issue-types', ...HEADER], undefined],
        [['api', 'orgs/veda-hq/issue-types/2', ...HEADER, '--method', 'PUT', '--input', '-'], { name: 'State', description: state.description, color: state.color, is_enabled: true }],
        [['api', 'orgs/veda-hq/issue-types', ...HEADER], undefined],
      ],
    );
    const env = {
      PATH: '/usr/bin',
      GH_CONFIG_DIR: DIR,
      GH_PAGER: 'cat',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GH_ENTERPRISE_TOKEN: undefined,
      GITHUB_ENTERPRISE_TOKEN: undefined,
      GH_HOST: undefined,
      GIT_CONFIG_GLOBAL: `${DIR}/gitconfig`,
    };
    for (const call of sys.calls.filter((one) => one.command === 'gh')) assert.deepEqual(call.env, env, call.args.join(' '));
    assert.ok(api.every((call) => call.timeoutMs === 60_000));
    // gh reads a body only where there is one.
    assert.deepEqual(
      options.filter((one) => one.command === 'gh').map((one) => one.keys.join(' ')),
      ['env interactive', 'env timeoutMs', 'env timeoutMs', 'env timeoutMs', 'env timeoutMs input', 'env timeoutMs', 'env timeoutMs input', 'env timeoutMs'],
    );
    assert.deepEqual(
      sys.calls.filter((call) => call.command === 'getconf').map((call) => [call.args, call.timeoutMs]),
      [[['DARWIN_USER_TEMP_DIR'], 5_000]],
    );
  });

  it('reads headers gh prints with bare line feeds, and the scopes only from them', async () => {
    const all = types(Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true])));
    const lf = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': all });
    rawly(lf.sys, 'user', { code: 0, stdout: 'HTTP/2.0 200 OK\nX-Oauth-Scopes: admin:org, gist\n\n{"login":"example-owner"}', stderr: '' });
    const first = capture();
    assert.equal(await ownerStep(lf.sys, first.io, ['issue-types', 'veda-hq']), 0, first.out.join('\n'));
    assert.match(first.out.join('\n'), /signed in as example-owner/);

    const bio = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': all });
    rawly(bio.sys, 'user', { code: 0, stdout: 'HTTP/2.0 200 OK\r\nX-Oauth-Scopes: gist\r\n\r\n{"login":"example-owner","bio":"x-oauth-scopes: admin:org, gist"}', stderr: '' });
    const second = capture();
    assert.equal(await ownerStep(bio.sys, second.io, ['issue-types', 'veda-hq']), 1);
    assert.deepEqual(afterSignIn(second.out), ['✗ the sign-in did not grant admin:org, so nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);

    // A body with a blank line in it, from a call that asked for no headers, is still the body.
    const spaced = world({ 'GET orgs/veda-hq/issue-types': all });
    rawly(spaced.sys, 'user/memberships/orgs/veda-hq', { code: 0, stdout: '{"role": "admin",\n\n"state": "active"}', stderr: '' });
    const third = capture();
    assert.equal(await ownerStep(spaced.sys, third.io, ['issue-types', 'veda-hq']), 0, third.out.join('\n'));
  });

  it("says what gh said about a call that failed, else gh's exit code", async () => {
    const repo = { 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } }, 'GET user/memberships/orgs/veda-hq': ADMIN };
    for (const [reply, said] of [
      [{ code: 1, stdout: '', stderr: '\n  gh: boom\nmore\n' }, 'gh: boom'],
      [{ code: 1, stdout: '{"message": 42}', stderr: '' }, 'gh exit 1'],
      [{ code: 1, stdout: '{"message": ""}', stderr: '' }, 'gh exit 1'],
      [{ code: 1, stdout: '{"message": "Server Error"}', stderr: '' }, 'Server Error'],
    ] as [ExecResult, string][]) {
      const { sys } = world(repo, 'repo');
      rawly(sys, 'repos/veda-hq/niyam/labels/approved', reply);
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
      assert.deepEqual(afterSignIn(out).slice(1, 2), [`✗ reading veda-hq/niyam's label approved: ${said}`], said);
    }
  });

  it('fails a sign-in GitHub answers with no login, or that gh says failed, asking GitHub nothing more', async () => {
    for (const [user, why] of [
      [{ status: 200 }, 'gh exit 0'],
      [{ status: 200, json: { login: 5 } }, 'gh exit 0'],
    ] as [Reply, string][]) {
      const { sys, api } = world({ 'GET user': user });
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
      assert.deepEqual(afterSignIn(out), [`✗ GitHub did not accept the sign-in (${why}), so nothing changed`, '✓ deleted the throwaway gh folder and the token in it', REVOKED]);
      assert.equal(api.length, 1);
    }
    // gh exited 1, though the token is in the folder.
    const failed = world();
    const login = failed.sys.execOverride;
    failed.sys.execOverride = (call) => {
      if (call.args[1] !== 'login') return login(call);
      failed.sys.files.set(`${DIR}/hosts.yml`, `github.com:\n    oauth_token: ${SECRET}\n`);
      return { code: 1, stdout: '', stderr: '' };
    };
    const said = capture();
    assert.equal(await ownerStep(failed.sys, said.io, ['issue-types', 'veda-hq']), 1);
    assert.deepEqual(afterSignIn(said.out), ['✗ the GitHub sign-in in the browser did not finish, so nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);
    assert.equal(failed.api.length, 0);
  });

  it('asks once more when GitHub answers request_failed, unless a Ctrl-C comes in the wait (#766)', async () => {
    const logins = (sys: FakeSys): number => sys.calls.filter((call) => call.args[1] === 'login').length;
    const enabled = Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true]));
    const { sys } = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(enabled) });
    requestFails(sys, 'login');
    const again = capture();
    assert.equal(await ownerStep(sys, again.io, ['issue-types', 'veda-hq']), 0);
    assert.equal(logins(sys), 2);
    const retried = [`  ${REQUEST_FAILED}`, '  GitHub could not start the sign-in; trying once more', '  one-time code 1881-F156 (copied)'];
    assert.ok(again.out.join('\n').includes(retried.join('\n')), again.out.join('\n'));

    const stopped = world();
    requestFails(stopped.sys, 'login');
    stopped.sys.sleep = () => {
      stopped.sys.interrupt();
      return Promise.resolve();
    };
    const { io, out } = capture();
    assert.equal(await ownerStep(stopped.sys, io, ['issue-types', 'veda-hq']), 130);
    assert.equal(logins(stopped.sys), 1);
    assert.deepEqual(afterSignIn(out), ['✗ stopped by Ctrl-C; nothing changed', '✓ deleted the throwaway gh folder', REVOKED]);
  });

  it('stops at a Ctrl-C that comes as the sign-in finishes, deleting the folder at once, and asks GitHub nothing', async () => {
    const { sys, api } = world();
    const login = sys.execOverride;
    let deletedAtOnce = false;
    sys.execOverride = (call) => {
      if (call.args[1] !== 'login') return login(call);
      sys.files.set(`${DIR}/hosts.yml`, `github.com:\n    oauth_token: ${SECRET}\n`);
      sys.interrupt();
      deletedAtOnce = sys.removed.includes(DIR);
      sys.files.set(`${DIR}/hosts.yml`, `github.com:\n    oauth_token: ${SECRET}\n`);
      return { code: 0, stdout: '', stderr: '' };
    };
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 130);
    assert.ok(deletedAtOnce, "the Ctrl-C's handler deletes the folder itself");
    assert.equal(api.length, 0);
    assert.deepEqual(afterSignIn(out), ['✗ stopped by Ctrl-C; nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);
  });

  it('exits 130 for a Ctrl-C during a call that then fails, and for one whose folder could not be deleted', async () => {
    const refusing = (made: () => FakeSys): Reply => () => {
      made().interrupt();
      return { status: 401, json: { message: 'Bad credentials' } };
    };
    const during: ReturnType<typeof world> = world({ 'GET user': refusing(() => during.sys) });
    const first = capture();
    assert.equal(await ownerStep(during.sys, first.io, ['issue-types', 'veda-hq']), 130);
    assert.deepEqual(afterSignIn(first.out), ['✗ stopped by Ctrl-C; nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);

    const stuck: ReturnType<typeof world> = world({ 'GET user': refusing(() => stuck.sys) });
    const exists = stuck.sys.exists.bind(stuck.sys);
    stuck.sys.exists = (path) => path === DIR || exists(path);
    const second = capture();
    assert.equal(await ownerStep(stuck.sys, second.io, ['issue-types', 'veda-hq']), 130);

    // No token was left in it: the ✗ says only that the folder is there.
    const declined = world();
    declined.sys.ghToken = undefined;
    const kept = declined.sys.exists.bind(declined.sys);
    declined.sys.exists = (path) => path === DIR || kept(path);
    const third = capture();
    assert.equal(await ownerStep(declined.sys, third.io, ['issue-types', 'veda-hq']), 1);
    assert.deepEqual(afterSignIn(third.out), ['✗ the GitHub sign-in in the browser did not finish, so nothing changed', `✗ could not delete the throwaway gh folder ${DIR} → rm -rf ${DIR}`, REVOKED]);
  });

  it('says a Ctrl-C at the yes stopped it before any change', async () => {
    const { sys, api } = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(Object.fromEntries(ISSUE_TYPES.filter((type) => type.name !== 'Brief').map((type) => [type.name, true]))) });
    sys.choose = () => {
      sys.interrupt();
      return Promise.resolve(true);
    };
    const { io, out } = capture();
    assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 130);
    assert.deepEqual(afterSignIn(out).slice(3), ['✗ stopped by Ctrl-C; nothing changed', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);
    assert.ok(!api.some((call) => call.args.includes('--method')));
  });

  it("owns an organisation only as an active admin, and says so of a repository's organisation", async () => {
    for (const membership of [{ status: 200 }, { status: 200, json: { role: 'admin', state: 'pending' } }] as Reply[]) {
      const { sys } = world({ 'GET user/memberships/orgs/veda-hq': membership, 'GET orgs/veda-hq/issue-types': types({}) });
      const { io, out } = capture();
      assert.equal(await ownerStep(sys, io, ['issue-types', 'veda-hq']), 1);
      assert.deepEqual(afterSignIn(out).slice(1, 2), ['✗ example-owner is not an owner of the organisation veda-hq; sign in to github.com in the browser as the owner and run it again. Nothing changed']);
    }
    const member = world({ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } }, 'GET user/memberships/orgs/veda-hq': { status: 200, json: { role: 'member', state: 'active' } } }, 'repo');
    const second = capture();
    assert.equal(await ownerStep(member.sys, second.io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
    assert.deepEqual(afterSignIn(second.out).slice(1, 2), [
      '✗ example-owner is not an owner of the organisation veda-hq, which owns veda-hq/niyam; sign in to github.com in the browser as the owner and run it again. Nothing changed',
    ]);
    const nobody = world({ 'GET repos/veda-hq/niyam': { status: 200 } }, 'repo');
    const third = capture();
    assert.equal(await ownerStep(nobody.sys, third.io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
    assert.match(third.out.join('\n'), /✗ GitHub did not say who owns veda-hq\/niyam;/);
  });

  it('says exactly when there is nothing to change, or a type does not stick, or GitHub refuses one', async () => {
    const names = ISSUE_TYPES.map((type) => type.name).join(', ');
    const all = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(Object.fromEntries(ISSUE_TYPES.map((type) => [type.name, true]))) });
    const first = capture();
    assert.equal(await ownerStep(all.sys, first.io, ['issue-types', 'veda-hq']), 0);
    assert.deepEqual(afterSignIn(first.out), ['  signed in as example-owner', `✓ nothing to change: veda-hq has every work model issue type, enabled: ${names}`, '✓ deleted the throwaway gh folder and the token in it', REVOKED]);

    const others = Object.fromEntries(ISSUE_TYPES.filter((type) => type.name !== 'Brief').map((type) => [type.name, true]));
    const unseen = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types(others), 'POST orgs/veda-hq/issue-types': { status: 201, json: {} } });
    const second = capture();
    assert.equal(await ownerStep(unseen.sys, second.io, ['issue-types', 'veda-hq']), 1);
    const brief = ISSUE_TYPES.find((type) => type.name === 'Brief') ?? assert.fail('no Brief');
    assert.deepEqual(afterSignIn(second.out).slice(3, 4), [`✗ add the issue type Brief (gray) to veda-hq: ${brief.description}: GitHub does not show Brief enabled in veda-hq afterwards`]);

    const refused = world({ 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET orgs/veda-hq/issue-types': types({ ...others, State: false, Brief: true }), 'PUT orgs/veda-hq/issue-types/3': { status: 422, json: { message: 'Validation Failed' } } });
    const third = capture();
    assert.equal(await ownerStep(refused.sys, third.io, ['issue-types', 'veda-hq']), 1);
    assert.deepEqual(afterSignIn(third.out).slice(3, 4), ['✗ enable the issue type State in veda-hq, now disabled: enabling State: gh: Validation Failed (HTTP 422)']);
  });

  it('says exactly what it does to a label, and what GitHub showed when it did not stick', async () => {
    const repo = { 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } }, 'GET user/memberships/orgs/veda-hq': ADMIN, 'GET repos/veda-hq/niyam/labels/approved': { status: 200, json: {} } };
    const has = world({ ...repo, 'GET repos/veda-hq/niyam/issues/240': { status: 200, json: { title: 't', labels: [{ name: 'Approved' }] } } }, 'repo');
    const first = capture();
    assert.equal(await ownerStep(has.sys, first.io, ['label', 'veda-hq/niyam', '240', 'add', 'approved']), 0);
    assert.equal(first.out[0], 'owner-step label: add the label approved to veda-hq/niyam#240');
    assert.deepEqual(afterSignIn(first.out), ['  signed in as example-owner', '✓ nothing to change: veda-hq/niyam#240 has the label approved', '✓ deleted the throwaway gh folder and the token in it', REVOKED]);

    // An issue GitHub gives with no body, or no labels: it has none, and its title is not known.
    for (const issue of [{ status: 200 }, { status: 200, json: { title: 't' } }] as Reply[]) {
      const bare = world({ ...repo, 'GET repos/veda-hq/niyam/issues/9': issue, 'POST repos/veda-hq/niyam/issues/9/labels': { status: 500, json: { message: 'Server Error' } } }, 'repo');
      const said = capture();
      assert.equal(await ownerStep(bare.sys, said.io, ['label', 'veda-hq/niyam', '9', 'add', 'approved']), 1);
      const title = (issue as { json?: { title?: string } }).json?.title;
      const plan = `add the label approved to veda-hq/niyam#9${title ? ` "${title}"` : ''}`;
      assert.deepEqual(afterSignIn(said.out), [
        '  signed in as example-owner',
        '  owner-step will make this change:',
        `    ${plan}`,
        `✗ ${plan}: adding approved: gh: Server Error (HTTP 500)`,
        '✓ deleted the throwaway gh folder and the token in it',
        REVOKED,
      ]);
    }

    const removing = { ...repo, 'GET repos/veda-hq/niyam/labels/do-not-merge': { status: 200, json: {} }, 'GET repos/veda-hq/niyam/issues/3': { status: 200, json: { labels: [{ name: 'do-not-merge' }] } } };
    const stays = world({ ...removing, 'DELETE repos/veda-hq/niyam/issues/3/labels/do-not-merge': { status: 200, json: [] } }, 'repo');
    const second = capture();
    assert.equal(await ownerStep(stays.sys, second.io, ['label', 'veda-hq/niyam', '3', 'remove', 'do-not-merge']), 1);
    assert.equal(second.out[0], 'owner-step label: remove the label do-not-merge off veda-hq/niyam#3');
    assert.deepEqual(afterSignIn(second.out).slice(3, 4), ['✗ take the label do-not-merge off veda-hq/niyam#3: GitHub shows veda-hq/niyam#3 with do-not-merge afterwards']);
    const refused = world({ ...removing, 'DELETE repos/veda-hq/niyam/issues/3/labels/do-not-merge': { status: 403, json: { message: 'Forbidden' } } }, 'repo');
    const third = capture();
    assert.equal(await ownerStep(refused.sys, third.io, ['label', 'veda-hq/niyam', '3', 'remove', 'do-not-merge']), 1);
    assert.deepEqual(afterSignIn(third.out).slice(3, 4), ['✗ take the label do-not-merge off veda-hq/niyam#3: removing do-not-merge: gh: Forbidden (HTTP 403)']);
  });
});

const encoded = (text: string): { status: number; json: unknown } => ({ status: 200, json: { content: Buffer.from(text).toString('base64') } });
/** A client's workflow as onboard writes it, in .github/workflows/niyam.yml: its niyam job, named niyam, calling the shared checks. */
const WORKFLOW = [
  'jobs:',
  '  niyam:',
  '    name: niyam',
  "    if: github.event_name == 'pull_request'",
  '    # the shared checks',
  '    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.6',
  '    with:',
  '      niyam-ref: v0.6.6',
  '',
  '  niyam-weekly:',
  '    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.6',
  '',
].join('\n');
/** The same as onboard wrote it before P-56, under the old ids, which no release reads since P-57. */
const OLD_WORKFLOW = WORKFLOW.replace('  niyam:', '  process-rules:').replace('  niyam-weekly:', '  process-rules-weekly:').replace('niyam-ref:', 'process-rules-ref:');
/** The shared checks at that version, by their jobs' names. */
const SHARED = ['jobs:', '  settings:', '    name: Settings', '  identity:', '    name: PR identity', '  work-rules:', "    name: 'Work rules'", '  design:', '    name: Design frames', ''].join('\n');

describe('owner-step required-checks', () => {
  const settings = (features?: string[]): { status: number; json: unknown } => ({
    status: 200,
    json: { content: Buffer.from(JSON.stringify({ owner: OWNER, agent: 'ExampleBot', ...(features ? { features } : {}) })).toString('base64') },
  });
  const checks = (...contexts: string[]): unknown => ({ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 })) } });
  const rulesWorld = (rules: unknown[], extra: Record<string, Reply> = {}, put?: (body: { rules: unknown[] }) => unknown[]): ReturnType<typeof world> & { now: () => unknown[] } => {
    let now = rules;
    const made = world({
      'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 'main' } },
      'GET user/memberships/orgs/veda-hq': ADMIN,
      'GET repos/veda-hq/niyam/rulesets?includes_parents=false&per_page=100': { status: 200, json: [{ id: 5, name: 'main' }, { id: 6, name: 'release tags' }] },
      'GET repos/veda-hq/niyam/rulesets/5': () => ({ status: 200, json: { id: 5, name: 'main', rules: now } }),
      'PUT repos/veda-hq/niyam/rulesets/5': (body) => {
        now = put ? put(body as { rules: unknown[] }) : (body as { rules: unknown[] }).rules;
        return { status: 200, json: {} };
      },
      'GET repos/veda-hq/niyam/contents/.github/niyam.json': settings(['pr-identity', 'work-rules']),
      'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(WORKFLOW),
      'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': encoded(SHARED),
      ...extra,
    }, 'repo');
    return { ...made, now: () => now };
  };

  it("adds the checks the repository's features turn on, keeping every other check and rule, and shows the before and after", async () => {
    const made = rulesWorld([{ type: 'deletion' }, checks('Typecheck, test, build', 'niyam / PR identity')]);
    const { io, out, err } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'MAIN']), 0);
    const text = out.join('\n');
    assert.match(text, /\.github\/niyam\.json turns on the checks niyam \/ PR identity, niyam \/ Work rules/);
    assert.match(text, /before: Typecheck, test, build, niyam \/ PR identity\n {2}after: {2}Typecheck, test, build, niyam \/ PR identity, niyam \/ Work rules/);
    assert.match(text, /make the ruleset main of veda-hq\/niyam also require niyam \/ Work rules/);
    assert.match(text, /✓ the ruleset main requires Typecheck, test, build, niyam \/ PR identity, niyam \/ Work rules/);
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks('Typecheck, test, build', 'niyam / PR identity', 'niyam / Work rules')]);
    cleaned(made.sys, out);
    noLeak(made.sys, out, err);
  });

  it('adds the rule when the ruleset has none, and finds the ruleset by id', async () => {
    const made = rulesWorld([{ type: 'deletion' }], { 'GET repos/veda-hq/niyam/contents/.github/niyam.json': settings() });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', '5']), 0);
    assert.match(out.join('\n'), /before: none\n {2}after: {2}niyam \/ PR identity, niyam \/ Work rules, niyam \/ Design frames/);
    assert.deepEqual((made.now()[1] as { parameters: { required_status_checks: unknown[] } }).parameters.required_status_checks.length, 3);
  });

  it('reads no settings file, workflow or job id before niyam (P-57)', async () => {
    const settingsBefore = rulesWorld([checks()], {
      'GET repos/veda-hq/niyam/contents/.github/niyam.json': { status: 404, json: { message: 'Not Found' } },
      'GET repos/veda-hq/niyam/contents/.github/process-rules.json': settings(),
    });
    const first = capture();
    assert.equal(await ownerStep(settingsBefore.sys, first.io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
    assert.match(first.out.join('\n'), /✗ veda-hq\/niyam has no \.github\/niyam\.json on its default branch/);
    /** Whether a run asked GitHub for a path before niyam. */
    const askedLegacy = (made: ReturnType<typeof rulesWorld>): boolean => made.api.some((call) => call.args.some((arg) => /process-rules\.(?:json|yml)/.test(arg)));
    assert.equal(askedLegacy(settingsBefore), false, 'the settings file before niyam is not even asked for');
    for (const extra of [
      { 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': { status: 404, json: { message: 'Not Found' } }, 'GET repos/veda-hq/niyam/contents/.github/workflows/process-rules.yml': encoded(OLD_WORKFLOW) },
      { 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(OLD_WORKFLOW) },
    ] as Record<string, Reply>[]) {
      const made = rulesWorld([checks()], extra);
      const said = capture();
      assert.equal(await ownerStep(made.sys, said.io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
      assert.match(said.out.join('\n'), /✗ not adding niyam \/ PR identity: (?:veda-hq\/niyam has no \.github\/workflows\/niyam\.yml on its default branch|\.github\/workflows\/niyam\.yml has no niyam job calling the shared checks)/);
      assert.ok(!made.api.some((call) => call.args.includes('PUT')));
      assert.equal(askedLegacy(made), false, 'the workflow before P-56 is not even asked for');
    }
  });

  it("skips, as ✗, a check the repository's workflow does not run, adding the others", async () => {
    const older = ['jobs:', '  identity:', '    name: PR identity', ''].join('\n');
    const made = rulesWorld([checks()], { 'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': encoded(older) });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
    const text = out.join('\n');
    assert.match(text, /make the ruleset main of veda-hq\/niyam also require niyam \/ PR identity\n/);
    assert.match(text, /✗ not adding niyam \/ Work rules: the shared checks \.github\/workflows\/niyam\.yml calls run no Work rules job, so it would never report and would hold every pull request → niyam onboard there, then run this again/);
    assert.match(text, /✓ the ruleset main requires niyam \/ PR identity/);

    // Its own checks, called by path, as niyam's repository does; a check required already needs no job.
    const own = rulesWorld([checks('niyam / Work rules')], {
      'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(WORKFLOW.replace('veda-hq/niyam/.github/workflows/checks.yml@v0.6.6', './.github/workflows/checks.yml')),
      'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml': encoded(SHARED),
    });
    const second = capture();
    assert.equal(await ownerStep(own.sys, second.io, ['required-checks', 'veda-hq/niyam', 'main']), 0);
    assert.match(second.out.join('\n'), /✓ the ruleset main requires niyam \/ Work rules, niyam \/ PR identity/);

    const cases: [Record<string, Reply>, RegExp][] = [
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': { status: 404, json: { message: 'Not Found' } } }, /veda-hq\/niyam has no \.github\/workflows\/niyam\.yml on its default branch/],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded('jobs:\n  build:\n    runs-on: x\n') }, /\.github\/workflows\/niyam\.yml has no niyam job calling the shared checks/],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded('jobs:\n  niyam:\n    runs-on: x\n') }, /\.github\/workflows\/niyam\.yml has no niyam job calling the shared checks/],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': { status: 404, json: { message: 'Not Found' } } }, /GitHub did not give the shared checks veda-hq\/niyam@v0\.6\.6 that .* calls \(gh: Not Found \(HTTP 404\)\)/],
    ];
    for (const [extra, why] of cases) {
      const one = rulesWorld([checks()], extra);
      const said = capture();
      assert.equal(await ownerStep(one.sys, said.io, ['required-checks', 'veda-hq/niyam', 'main']), 1, String(why));
      assert.match(said.out.join('\n'), new RegExp(`✗ not adding niyam / PR identity: (?:.*)${why.source}`));
      assert.deepEqual(one.sys.chosen, []);
      assert.ok(!one.api.some((call) => call.args.includes('PUT')));
    }
  });

  it('keeps an edit made to the ruleset while the owner read the plan', async () => {
    const made = rulesWorld([checks('niyam / PR identity')]);
    made.sys.choose = () => {
      // Someone adds a rule and a check before the yes.
      const edited = [{ type: 'deletion' }, checks('niyam / PR identity', 'Secret scans')];
      made.sys.execOverride = ((inner) => (call) => (call.args[1] === 'repos/veda-hq/niyam/rulesets/5' && !call.args.includes('PUT') && !putDone ? { code: 0, stdout: JSON.stringify({ id: 5, name: 'main', rules: edited }), stderr: '' } : inner(call)))(made.sys.execOverride);
      return Promise.resolve(true);
    };
    let putDone = false;
    const inner = made.sys.execOverride;
    made.sys.execOverride = (call) => {
      if (call.args.includes('PUT')) putDone = true;
      return inner(call);
    };
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0);
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks('niyam / PR identity', 'Secret scans', 'niyam / Work rules')]);
    assert.match(out.join('\n'), /✓ the ruleset main requires niyam \/ PR identity, Secret scans, niyam \/ Work rules/);
  });

  it('writes nothing after a Ctrl-C that came during the read before the write', async () => {
    const made = rulesWorld([checks('niyam / PR identity')]);
    let reads = 0;
    const inner = made.sys.execOverride;
    made.sys.execOverride = (call) => {
      if (call.args[1] === 'repos/veda-hq/niyam/rulesets/5' && !call.args.includes('PUT')) reads++;
      return inner(call);
    };
    // The handler runs at the next pause: the one after the read before the write.
    made.sys.sleep = () => {
      if (reads === 2) made.sys.interrupt();
      return Promise.resolve();
    };
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 130);
    assert.match(out.join('\n'), /✗ make the ruleset main of veda-hq\/niyam also require niyam \/ Work rules: not done, stopped by Ctrl-C/);
    assert.ok(!made.api.some((call) => call.args.includes('PUT')));
    cleaned(made.sys, out);
  });

  it('changes nothing when every check is required already', async () => {
    const made = rulesWorld([checks('niyam / Work rules', 'niyam / PR identity')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0);
    assert.match(out.join('\n'), /✓ nothing to change: the ruleset main requires every check \.github\/niyam\.json turns on/);
    assert.ok(!made.api.some((call) => call.args.includes('PUT')));
  });

  it('refuses a ruleset it cannot find, settings it cannot read, and a result it cannot confirm', async () => {
    const cases: [ReturnType<typeof rulesWorld>, string, RegExp][] = [
      [rulesWorld([]), 'nightly', /✗ no ruleset of veda-hq\/niyam is "nightly"; its rulesets: main \(5\), release tags \(6\)/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/rulesets?includes_parents=false&per_page=100': { status: 200, json: [{ id: 5, name: 'main' }, { id: 7, name: 'Main' }] } }), 'main', /✗ more than one ruleset/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/rulesets?includes_parents=false&per_page=100': { status: 200, json: null } }), 'main', /its rulesets: none/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/rulesets/5': { status: 200, json: { name: 'main' } } }), 'main', /✗ GitHub did not give the ruleset main's rules/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/contents/.github/niyam.json': { status: 404, json: {} } }), 'main', /✗ veda-hq\/niyam has no \.github\/niyam\.json on its default branch/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/contents/.github/niyam.json': { status: 200, json: {} } }), 'main', /✗ GitHub did not give veda-hq\/niyam's \.github\/niyam\.json/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/contents/.github/niyam.json': { status: 502, json: { message: 'Bad Gateway' } } }), 'main', /✗ reading veda-hq\/niyam's \.github\/niyam\.json: gh: Bad Gateway/],
      [rulesWorld([], { 'GET repos/veda-hq/niyam/contents/.github/niyam.json': encoded('{') }), 'main', /✗ veda-hq\/niyam's \.github\/niyam\.json is not JSON/],
      [rulesWorld([checks()], {}, (body) => body.rules.map(() => checks())), 'main', /✗ make the ruleset .*: GitHub shows the ruleset without niyam \/ PR identity, niyam \/ Work rules afterwards/],
      [rulesWorld([{ type: 'deletion' }, checks()], {}, (body) => body.rules.slice(1)), 'main', /GitHub shows the ruleset's other rules changed afterwards; check it at https:\/\/github\.com\/veda-hq\/niyam\/rules\/5/],
    ];
    for (const [made, ruleset, why] of cases) {
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', ruleset]), 1, String(why));
      assert.match(out.join('\n'), why);
      cleaned(made.sys, out);
    }
  });

  it('requires each check before P-53 under its niyam name in its place, its app kept, and drops one no job runs, showing it in the plan (P-57)', async () => {
    const made = rulesWorld([{ type: 'deletion' }, checks('Typecheck, test, build', 'process-rules / Work rules', 'process-rules / Old job')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
    const text = out.join('\n');
    assert.match(text, /make the ruleset main of veda-hq\/niyam require niyam \/ Work rules in place of process-rules \/ Work rules, and drop process-rules \/ Old job, which no workflow reports since P-53, and also require niyam \/ PR identity/);
    assert.match(text, /before: Typecheck, test, build, process-rules \/ Work rules, process-rules \/ Old job\n {2}after: {2}Typecheck, test, build, niyam \/ Work rules, niyam \/ PR identity/);
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks('Typecheck, test, build', 'niyam / Work rules', 'niyam / PR identity')]);
    assert.ok(!made.api.some((call) => call.args.some((arg) => arg.includes('branches/'))), 'no onboard branch asked for');
  });

  it('drops a check before P-53 beside its niyam one, and with every check required otherwise, still writes', async () => {
    const made = rulesWorld([checks('niyam / PR identity', 'process-rules / PR identity', 'niyam / Work rules')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
    assert.match(out.join('\n'), /make the ruleset main of veda-hq\/niyam require niyam \/ PR identity in place of process-rules \/ PR identity/);
    assert.deepEqual(made.now(), [checks('niyam / PR identity', 'niyam / Work rules')]);
  });

  it('drops a check before P-53 when the workflow cannot be read, and refuses a result that still requires it', async () => {
    const unread = rulesWorld([checks('niyam / PR identity', 'niyam / Work rules', 'process-rules / Work rules')], {
      'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': { status: 404, json: { message: 'Not Found' } },
    });
    const first = capture();
    assert.equal(await ownerStep(unread.sys, first.io, ['required-checks', 'veda-hq/niyam', 'main']), 0, first.out.join('\n'));
    assert.deepEqual(unread.now(), [checks('niyam / PR identity', 'niyam / Work rules')]);
    const kept = rulesWorld([checks('process-rules / PR identity')], {}, (body) => [...body.rules.map(() => checks('process-rules / PR identity', 'niyam / PR identity', 'niyam / Work rules'))]);
    const second = capture();
    assert.equal(await ownerStep(kept.sys, second.io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
    assert.match(second.out.join('\n'), /GitHub shows the ruleset still requiring process-rules \/ PR identity afterwards/);
  });


  it('reads a workflow committed with CRLF line endings as the same workflow', async () => {
    const made = rulesWorld([checks('niyam / PR identity')], { 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(WORKFLOW.replaceAll('\n', '\r\n')) });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
    assert.deepEqual(made.now(), [checks('niyam / PR identity', 'niyam / Work rules')]);
  });

  const notAdding = (check: string, why: string): string => `✗ not adding ${check}: ${why}, so it would never report and would hold every pull request → niyam onboard there, then run this again`;

  it("finds the job's call to the shared checks only on a line of its own, however it is spaced", async () => {
    const commented = WORKFLOW.replace('    uses: veda-hq', '    # uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.5\n    uses: veda-hq');
    for (const workflow of [commented, WORKFLOW.replace('uses: veda-hq', 'uses:  veda-hq')]) {
      const made = rulesWorld([checks()], { 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(workflow) });
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
      assert.deepEqual(made.now(), [checks('niyam / PR identity', 'niyam / Work rules')]);
    }
  });

  it('says exactly why the shared checks could not be read', async () => {
    const own = './.github/workflows/checks.yml';
    const cases: [Record<string, Reply>, string][] = [
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': { status: 200 } }, 'GitHub did not give the shared checks veda-hq/niyam@v0.6.6 that .github/workflows/niyam.yml calls (gh exit 0)'],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': { status: 200, json: {} } }, 'GitHub did not give the shared checks veda-hq/niyam@v0.6.6 that .github/workflows/niyam.yml calls (gh exit 0)'],
      [
        { 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(WORKFLOW.replace('veda-hq/niyam/.github/workflows/checks.yml@v0.6.6', own)) },
        'GitHub did not give the shared checks veda-hq/niyam that .github/workflows/niyam.yml calls (gh: Not Found (HTTP 404))',
      ],
    ];
    for (const [extra, why] of cases) {
      const made = rulesWorld([checks()], extra);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 1, why);
      assert.ok(out.includes(notAdding('niyam / PR identity', why)), out.join('\n'));
    }
  });

  it("reads the shared checks' job names, and only theirs", async () => {
    const stepNamed = ['jobs:', '  identity:', '    name: PR identity', '    steps:', '      - uses: ./x', '        name: Work rules', ''].join('\n');
    const made = rulesWorld([checks()], { 'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': encoded(stepNamed) });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
    assert.ok(out.includes(notAdding('niyam / Work rules', 'the shared checks .github/workflows/niyam.yml calls run no Work rules job')), out.join('\n'));

    const tight = rulesWorld([checks()], { 'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': encoded(SHARED.replace("name: 'Work rules'", "name:'Work rules'")) });
    const second = capture();
    assert.equal(await ownerStep(tight.sys, second.io, ['required-checks', 'veda-hq/niyam', 'main']), 0, second.out.join('\n'));
  });

  it("refuses settings or a ruleset GitHub gives with no body, and finds a ruleset among nameless ones", async () => {
    for (const [extra, why] of [
      [{ 'GET repos/veda-hq/niyam/contents/.github/niyam.json': { status: 200 } }, "✗ GitHub did not give veda-hq/niyam's .github/niyam.json"],
      [{ 'GET repos/veda-hq/niyam/rulesets/5': { status: 200 } }, "✗ GitHub did not give the ruleset main's rules"],
    ] as [Record<string, Reply>, string][]) {
      const made = rulesWorld([], extra);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
      assert.ok(out.includes(why), out.join('\n'));
    }
    const nameless = rulesWorld([checks('niyam / PR identity', 'niyam / Work rules')], { 'GET repos/veda-hq/niyam/rulesets?includes_parents=false&per_page=100': { status: 200, json: [{ id: 6 }, { id: 5, name: 'main' }] } });
    const { io, out } = capture();
    assert.equal(await ownerStep(nameless.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
  });

  it('fills a status-checks rule that lists no checks, keeping its other parameters, and writes a new one in full', async () => {
    const added = [{ context: 'niyam / PR identity', integration_id: 15368 }, { context: 'niyam / Work rules', integration_id: 15368 }];
    for (const [rule, parameters] of [
      [{ type: 'required_status_checks' }, {}],
      [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true } }, { strict_required_status_checks_policy: true }],
    ] as [unknown, object][]) {
      const made = rulesWorld([{ type: 'deletion' }, rule]);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
      assert.ok(out.includes('  before: none'), out.join('\n'));
      assert.deepEqual(made.now(), [{ type: 'deletion' }, { type: 'required_status_checks', parameters: { ...parameters, required_status_checks: added } }]);
    }
    const none = rulesWorld([{ type: 'deletion' }]);
    const { io, out } = capture();
    assert.equal(await ownerStep(none.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
    assert.equal(out[0], "owner-step required-checks: the required checks of veda-hq/niyam's ruleset main");
    assert.deepEqual(none.now(), [{ type: 'deletion' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: added } }]);
  });

  it('says exactly that nothing changes, reading no workflow it does not need', async () => {
    const made = rulesWorld([checks('niyam / Work rules', 'niyam / PR identity')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0);
    assert.ok(out.includes('✓ nothing to change: the ruleset main requires every check .github/niyam.json turns on'), out.join('\n'));
    assert.ok(!made.api.some((call) => /workflows\/(?:niyam|checks)\.yml/.test(call.args[1] ?? '')));
  });

  it('puts a check before P-53 in its place where the workflow runs its job, though every feature check is required', async () => {
    const made = rulesWorld([checks('niyam / PR identity', 'niyam / Work rules', 'process-rules / Design frames')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, ['required-checks', 'veda-hq/niyam', 'main']), 0, out.join('\n'));
    assert.ok(out.includes('    make the ruleset main of veda-hq/niyam require niyam / Design frames in place of process-rules / Design frames'), out.join('\n'));
    assert.deepEqual(made.now(), [checks('niyam / PR identity', 'niyam / Work rules', 'niyam / Design frames')]);
  });

  it('says what GitHub said when it refused the write, and every check a result still requires', async () => {
    const refused = rulesWorld([checks('niyam / PR identity')], { 'PUT repos/veda-hq/niyam/rulesets/5': { status: 422, json: { message: 'Validation Failed' } } });
    const first = capture();
    assert.equal(await ownerStep(refused.sys, first.io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
    assert.ok(first.out.includes('✗ make the ruleset main of veda-hq/niyam also require niyam / Work rules: updating the ruleset main: gh: Validation Failed (HTTP 422)'), first.out.join('\n'));

    const both = ['process-rules / PR identity', 'process-rules / Work rules'];
    const kept = rulesWorld([checks(...both)], {}, () => [checks(...both, 'niyam / PR identity', 'niyam / Work rules')]);
    const second = capture();
    assert.equal(await ownerStep(kept.sys, second.io, ['required-checks', 'veda-hq/niyam', 'main']), 1);
    assert.match(second.out.join('\n'), /GitHub shows the ruleset still requiring process-rules \/ PR identity, process-rules \/ Work rules afterwards/);
  });
});

describe('owner-step folders', () => {
  it("are in macOS's temporary folder for the user, else TMPDIR, else /tmp", () => {
    const { sys } = world();
    assert.equal(folderRoot(sys), ROOT);
    sys.platform = 'linux';
    sys.env = { TMPDIR: '/var/tmp/' };
    assert.equal(folderRoot(sys), '/var/tmp');
    sys.env = {};
    assert.equal(folderRoot(sys), '/tmp');
    sys.env = { TMPDIR: '' };
    assert.equal(folderRoot(sys), '/tmp');
    sys.env = { TMPDIR: '/var/tmp//' };
    assert.equal(folderRoot(sys), '/var/tmp');
  });

  it('hold a token when gh wrote one, however it spaced it', () => {
    const { sys } = world();
    sys.files.set(`${ROOT}/${FOLDER_PREFIX}ab/hosts.yml`, 'github.com:\n    oauth_token:gho_x\n');
    sys.files.set(`${ROOT}/${FOLDER_PREFIX}cd/hosts.yml`, 'github.com:\n    oauth_token:\n');
    assert.deepEqual(
      leftBehind(sys).map((found) => found.text),
      [`an owner-step folder left behind holds a GitHub token: ${ROOT}/${FOLDER_PREFIX}ab`, `an owner-step folder left behind: ${ROOT}/${FOLDER_PREFIX}cd`],
    );
  });

  it('left behind are doctor ▲s, saying when one still holds a token and never what it is', () => {
    const { sys } = world();
    assert.deepEqual(leftBehind(sys), []);
    sys.files.set(`${ROOT}/${FOLDER_PREFIX}ab/hosts.yml`, `github.com:\n    oauth_token: ${SECRET}\n`);
    sys.files.set(`${ROOT}/${FOLDER_PREFIX}cd/gitconfig`, '');
    sys.files.set(`${ROOT}/process-rules-ef/hosts.yml`, 'oauth_token: x');
    const found = leftBehind(sys);
    assert.deepEqual(found, [
      { mark: '▲', text: `an owner-step folder left behind holds a GitHub token: ${ROOT}/${FOLDER_PREFIX}ab`, fix: `with no owner-step running, rm -rf ${ROOT}/${FOLDER_PREFIX}ab, then revoke the GitHub CLI token at ${REVOKE}` },
      { mark: '▲', text: `an owner-step folder left behind: ${ROOT}/${FOLDER_PREFIX}cd`, fix: `with no owner-step running, rm -rf ${ROOT}/${FOLDER_PREFIX}cd` },
    ]);
    assert.ok(!JSON.stringify(found).includes(SECRET));
  });
});

describe('owner-step required-checks --check', () => {
  const settings = { status: 200, json: { content: Buffer.from(JSON.stringify({ owner: OWNER, agent: 'ExampleBot', features: ['pr-identity'] })).toString('base64') } };
  const checks = (...list: (string | [string, number])[]): unknown => ({
    type: 'required_status_checks',
    parameters: { strict_required_status_checks_policy: false, required_status_checks: list.map((one) => (typeof one === 'string' ? { context: one, integration_id: 15368 } : { context: one[0], integration_id: one[1] })) },
  });
  const PULLS = 'GET repos/veda-hq/niyam/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=30';
  const runsAt = (sha: string, name: string): string => `GET repos/veda-hq/niyam/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`;
  /** Pull requests closed into main: #9 closed unmerged, the newest; #8 the last merged; #7 merged before it. */
  const pulls = {
    status: 200,
    json: [
      { number: 9, merged_at: null, head: { sha: 'nine' } },
      { number: 7, merged_at: '2026-11-13T10:00:00Z', head: { sha: 'seven' } },
      { number: 8, merged_at: '2026-11-14T10:00:00Z', head: { sha: 'eight' } },
    ],
  };
  const run = (name: string, conclusion: string | null, app = { id: 15368, name: 'GitHub Actions' }, started_at?: string): unknown => ({ name, conclusion, app, ...(started_at ? { started_at } : {}) });
  const ACTIONS = { id: 15368, name: 'GitHub Actions' };
  const ran = (...runs: unknown[]): { status: number; json: unknown } => ({ status: 200, json: { total_count: runs.length, check_runs: runs } });
  const VEDA = 'veda-checks / Checks';
  const setUp = (rules: unknown[], extra: Record<string, Reply> = {}): ReturnType<typeof world> & { now: () => unknown[] } => {
    let now = rules;
    const made = world(
      {
        'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 'main' } },
        'GET user/memberships/orgs/veda-hq': ADMIN,
        'GET repos/veda-hq/niyam/rulesets?includes_parents=false&per_page=100': { status: 200, json: [{ id: 5, name: 'main' }] },
        'GET repos/veda-hq/niyam/rulesets/5': () => ({ status: 200, json: { id: 5, name: 'main', rules: now } }),
        'PUT repos/veda-hq/niyam/rulesets/5': (body) => {
          now = (body as { rules: unknown[] }).rules;
          return { status: 200, json: {} };
        },
        'GET repos/veda-hq/niyam/contents/.github/niyam.json': settings,
        'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(WORKFLOW),
        'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': encoded(SHARED),
        [PULLS]: pulls,
        ...extra,
      },
      'repo',
    );
    return { ...made, now: () => now };
  };
  const step = (...names: string[]): string[] => ['required-checks', 'veda-hq/niyam', 'main', ...names.flatMap((name) => ['--check', name])];

  it('adds a named check that passed on the head of the last merged pull request, with the app that reported it, beside the feature checks', async () => {
    const made = setUp([{ type: 'deletion' }, checks('Secret scans')], { [runsAt('eight', VEDA)]: ran(run(VEDA, 'success')), [runsAt('eight', 'Lint')]: ran(run('Lint', 'success', { id: 42, name: 'Example CI' })) });
    const { io, out, err } = capture();
    assert.equal(await ownerStep(made.sys, io, step(VEDA, 'Lint')), 0, out.join('\n'));
    const text = out.join('\n');
    assert.match(text, /owner-step required-checks: the required checks of veda-hq\/niyam's ruleset main, with veda-checks \/ Checks, Lint/);
    assert.match(text, /veda-checks \/ Checks passed on veda-hq\/niyam#8, reported by GitHub Actions; a check that runs only for some paths would hold a pull request it skips/);
    assert.match(text, /Lint passed on veda-hq\/niyam#8, reported by Example CI/);
    assert.match(text, /after: {2}Secret scans, niyam \/ PR identity, veda-checks \/ Checks, Lint/);
    assert.match(text, /make the ruleset main of veda-hq\/niyam also require niyam \/ PR identity, veda-checks \/ Checks, Lint/);
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks('Secret scans', 'niyam / PR identity', VEDA, ['Lint', 42])]);
    assert.ok(!made.api.some((call) => call.args[1]?.includes('/commits/seven/') || call.args[1]?.includes('/commits/nine/')), 'only the last merged pull request is read');
    cleaned(made.sys, out);
    noLeak(made.sys, out, err);
  });

  it('refuses, as ✗, a named check with no proof that pull requests run it and pass, adding none of them', async () => {
    const cases: [Record<string, Reply>, RegExp][] = [
      [{ [runsAt('eight', VEDA)]: ran() }, /no check named veda-checks \/ Checks ran on veda-hq\/niyam#8, the last pull request merged into main/],
      [{ [runsAt('eight', VEDA)]: ran(run('veda-checks / Checks and more', 'success')) }, /no check named veda-checks \/ Checks ran on veda-hq\/niyam#8, the last pull request merged into main/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'failure'), run(VEDA, null)) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(failure, not finished\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success'), run(VEDA, 'failure')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(success, failure\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success', { id: 'x', name: 'Odd' } as never)) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(success\)/],
      // A cancelled run no later success replaced: one that started after the success, from another app, or with no start.
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success', ACTIONS, '2026-11-15T10:01:46Z'), run(VEDA, 'cancelled', ACTIONS, '2026-11-15T10:02:01Z')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(success, cancelled\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'cancelled', ACTIONS, '2026-11-15T10:01:46Z')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(cancelled\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success', ACTIONS, '2026-11-15T10:02:01Z'), run(VEDA, 'cancelled', { id: 99, name: 'Lookalike' }, '2026-11-15T10:01:46Z')) }, /more than one app reported veda-checks \/ Checks on veda-hq\/niyam#8, the last pull request merged into main, and a ruleset requires one app's/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success', ACTIONS, '2026-11-15T10:02:01Z'), run(VEDA, 'cancelled')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(success, cancelled\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success'), run(VEDA, 'success', { id: 99, name: 'Lookalike' })) }, /more than one app reported veda-checks \/ Checks on veda-hq\/niyam#8, the last pull request merged into main, and a ruleset requires one app's/],
      [{ [runsAt('eight', VEDA)]: { status: 502, json: { message: 'Bad Gateway' } } }, /GitHub did not give the checks of veda-hq\/niyam#8, the last pull request merged into main \(gh: Bad Gateway \(HTTP 502\)\)/],
      [{ [PULLS]: { status: 200, json: [{ number: 9, merged_at: null, head: { sha: 'nine' } }] } }, /no pull request merged into main is among veda-hq\/niyam's 30 most recently updated/],
      [{ [PULLS]: { status: 502, json: { message: 'Bad Gateway' } } }, /GitHub did not list veda-hq\/niyam's pull requests \(gh: Bad Gateway \(HTTP 502\)\)/],
      [{ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } } }, /GitHub did not say veda-hq\/niyam's default branch/],
      // A later failure, or cancelled before a later failure: neither is a success that replaced it.
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'failure', ACTIONS, '2026-11-15T10:01:46Z'), run(VEDA, 'success', ACTIONS, '2026-11-15T10:02:01Z')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(failure, success\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'cancelled', ACTIONS, '2026-11-15T10:01:46Z'), run(VEDA, 'failure', ACTIONS, '2026-11-15T10:02:01Z')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(cancelled, failure\)/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success', ACTIONS, '2026-11-15T10:01:46Z'), run(VEDA, 'cancelled', ACTIONS, '2026-11-15T10:01:46Z')) }, /veda-checks \/ Checks did not pass on veda-hq\/niyam#8, the last pull request merged into main \(success, cancelled\)/],
      // A run GitHub gives with no app is another app's.
      [{ [runsAt('eight', VEDA)]: ran({ name: VEDA, conclusion: 'success', started_at: '2026-11-15T10:02:01Z' }, run(VEDA, 'cancelled', ACTIONS, '2026-11-15T10:01:46Z')) }, /more than one app reported veda-checks \/ Checks on veda-hq\/niyam#8, the last pull request merged into main, and a ruleset requires one app's/],
      [{ [runsAt('eight', VEDA)]: ran(run(VEDA, 'success', ACTIONS, '2026-11-15T10:01:46Z'), { name: VEDA, conclusion: 'cancelled', started_at: '2026-11-15T10:02:01Z' }) }, /more than one app reported veda-checks \/ Checks on veda-hq\/niyam#8, the last pull request merged into main, and a ruleset requires one app's/],
      // Pull requests GitHub lists without a number, a head, or the head's sha.
      [{ [PULLS]: { status: 200, json: [{ merged_at: '2026-11-14T10:00:00Z', head: { sha: 'eight' } }] } }, /no pull request merged into main is among veda-hq\/niyam's 30 most recently updated/],
      [{ [PULLS]: { status: 200, json: [{ number: 8, merged_at: '2026-11-14T10:00:00Z', head: {} }] } }, /no pull request merged into main is among veda-hq\/niyam's 30 most recently updated/],
      [{ [PULLS]: { status: 200, json: [{ number: 8, merged_at: '2026-11-14T10:00:00Z' }] } }, /no pull request merged into main is among veda-hq\/niyam's 30 most recently updated/],
      // A default branch that is no name, or no body at all once the owner is known.
      [{ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 5 } } }, /GitHub did not say veda-hq\/niyam's default branch/],
      [{ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: '' } } }, /GitHub did not say veda-hq\/niyam's default branch/],
      [{ 'GET repos/veda-hq/niyam': once({ status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 'main' } }, { status: 200 }) }, /GitHub did not say veda-hq\/niyam's default branch/],
    ];
    for (const [extra, why] of cases) {
      const made = setUp([checks('niyam / PR identity')], extra);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, step(VEDA)), 1, String(why));
      const text = out.join('\n');
      assert.match(text, new RegExp(`✗ not adding veda-checks / Checks: ${why.source}, so it is not known to report on every pull request; requiring it could hold them all → check its name, merge a pull request it passes on, then run this again`));
      assert.ok(!made.api.some((call) => call.args.includes('PUT')), String(why));
      assert.deepEqual(made.sys.chosen, []);
      cleaned(made.sys, out);
    }
  });

  it('leaves out a cancelled run a later success replaced, as a cancel-in-progress workflow leaves one (#358)', async () => {
    // Guard on #353: the opened run was cancelled when the edited run started, which passed.
    const made = setUp([checks('niyam / PR identity')], {
      [runsAt('eight', 'Guard')]: ran(run('Guard', 'success', ACTIONS, '2026-11-15T10:02:01Z'), run('Guard', 'cancelled', ACTIONS, '2026-11-15T10:01:46Z')),
    });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step('Guard')), 0, out.join('\n'));
    assert.match(out.join('\n'), /Guard passed on veda-hq\/niyam#8, reported by GitHub Actions/);
    assert.deepEqual(made.now(), [checks('niyam / PR identity', 'Guard')]);
  });

  it('adds the named checks that pass and refuses the others, exiting 1', async () => {
    const made = setUp([checks('niyam / PR identity')], { [runsAt('eight', VEDA)]: ran(run(VEDA, 'success')), [runsAt('eight', 'Guard')]: ran() });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step(VEDA, 'Guard')), 1);
    assert.match(out.join('\n'), /✗ not adding Guard: no check named Guard ran on/);
    assert.deepEqual(made.now(), [checks('niyam / PR identity', VEDA)]);
  });

  it('asks no proof for a named check required already, or one a feature turns on', async () => {
    const made = setUp([checks('niyam / PR identity', VEDA)]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step(VEDA, 'niyam / PR identity')), 0, out.join('\n'));
    assert.ok(out.includes('✓ nothing to change: the ruleset main requires every check .github/niyam.json turns on, and veda-checks / Checks'), out.join('\n'));
    assert.ok(!made.api.some((call) => call.args[1]?.includes('/pulls') || call.args[1]?.includes('/check-runs')));
  });

  it('names an app GitHub gives no name for by its id', async () => {
    const made = setUp([checks('niyam / PR identity')], { [runsAt('eight', 'Lint')]: ran(run('Lint', 'success', { id: 42 } as never)) });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step('Lint')), 0, out.join('\n'));
    assert.ok(out.includes('  Lint passed on veda-hq/niyam#8, reported by app 42; a check that runs only for some paths would hold a pull request it skips'), out.join('\n'));
  });

  it('asks proof for a named check before P-53 that the ruleset requires, since it never reports', async () => {
    const made = setUp([checks('niyam / PR identity', 'process-rules / Old')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step('process-rules / Old')), 1, out.join('\n'));
    assert.match(out.join('\n'), /✗ not adding process-rules \/ Old: GitHub did not give the checks of veda-hq\/niyam#8/);
  });
});

describe("owner-step required-checks, the shared Guard's check (#471)", () => {
  const JUDGE = 'niyam-guard / judge';
  const CALLER = guardCaller('main', '0.6.6');
  const ACTIONS = { id: 15368, name: 'GitHub Actions' };
  const LOOKALIKE = { id: 99, name: 'Lookalike' };
  const checks = (...list: (string | [string, number])[]): unknown => ({
    type: 'required_status_checks',
    parameters: { strict_required_status_checks_policy: false, required_status_checks: list.map((one) => (typeof one === 'string' ? { context: one, integration_id: 15368 } : { context: one[0], integration_id: one[1] })) },
  });
  const run = (conclusion: string | null, app: { id: number; name: string } = ACTIONS): unknown => ({ name: JUDGE, conclusion, app });
  const ran = (...runs: unknown[]): { status: number; json: unknown } => ({ status: 200, json: { total_count: runs.length, check_runs: runs } });
  const judged = (repo: string): string => `GET repos/${repo}/commits/eight/check-runs?check_name=${encodeURIComponent(JUDGE)}&filter=latest&per_page=100`;
  const callerAt = (repo: string): string => `GET repos/${repo}/contents/.github/workflows/niyam-guard.yml`;
  /** `repo` as onboard leaves it with pr-identity and the caller on main at v0.6.6, whose check passed from GitHub Actions on #8, the last pull request merged. */
  const setUp = (
    repo: string,
    rules: unknown[],
    extra: Record<string, Reply> = {},
    put?: (body: { rules: unknown[] }) => unknown[],
  ): ReturnType<typeof world> & { now: () => unknown[]; set: (rules: unknown[]) => void } => {
    let now = rules;
    const made = world(
      {
        [`GET repos/${repo}`]: { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 'main', private: true } },
        'GET user/memberships/orgs/veda-hq': ADMIN,
        [`GET repos/${repo}/rulesets?includes_parents=false&per_page=100`]: { status: 200, json: [{ id: 5, name: 'main' }] },
        [`GET repos/${repo}/rulesets/5`]: () => ({ status: 200, json: { id: 5, name: 'main', rules: now } }),
        [`PUT repos/${repo}/rulesets/5`]: (body) => {
          now = put ? put(body as { rules: unknown[] }) : (body as { rules: unknown[] }).rules;
          return { status: 200, json: {} };
        },
        [`GET repos/${repo}/contents/.github/niyam.json`]: encoded(JSON.stringify({ owner: OWNER, agent: 'ExampleBot', features: ['pr-identity'] })),
        [`GET repos/${repo}/contents/.github/workflows/niyam.yml`]: encoded(WORKFLOW),
        'GET repos/veda-hq/niyam/contents/.github/workflows/checks.yml?ref=v0.6.6': encoded(SHARED),
        [callerAt(repo)]: encoded(CALLER),
        [`GET repos/${repo}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=30`]: { status: 200, json: [{ number: 8, merged_at: '2026-11-14T10:00:00Z', head: { sha: 'eight' } }] },
        [judged(repo)]: ran(run('success')),
        ...extra,
      },
      'repo',
    );
    return {
      ...made,
      now: () => now,
      set: (rules) => {
        now = rules;
      },
    };
  };
  const step = (repo: string, ...names: string[]): string[] => ['required-checks', repo, 'main', ...names.flatMap((name) => ['--check', name])];
  const wrote = (made: ReturnType<typeof world>): boolean => made.api.some((call) => call.args.includes('PUT'));

  it("requires it from GitHub Actions once it passed on the last merged pull request, keeping a client's own Guard", async () => {
    const made = setUp('veda-hq/app', [{ type: 'deletion' }, checks('Guard', 'niyam / PR identity')], { [callerAt('veda-hq/app')]: encoded(CALLER.replaceAll('\n', '\r\n')) });
    const { io, out, err } = capture();
    assert.equal(await ownerStep(made.sys, io, step('veda-hq/app')), 0, out.join('\n'));
    const text = out.join('\n');
    assert.match(text, /niyam-guard \/ judge passed on veda-hq\/app#8, reported by GitHub Actions; \.github\/workflows\/niyam-guard\.yml runs it on pull requests into main alone, so a ruleset that also targets other branches would hold theirs/);
    assert.match(text, /before: Guard, niyam \/ PR identity\n {2}after: {2}Guard, niyam \/ PR identity, niyam-guard \/ judge/);
    assert.match(text, /make the ruleset main of veda-hq\/app also require niyam-guard \/ judge\n/);
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks('Guard', 'niyam / PR identity', JUDGE)]);
    cleaned(made.sys, out);
    noLeak(made.sys, out, err);
  });

  it("puts it in Guard's place in niyam's ruleset, from GitHub Actions, and drops Guard beside it when both are required", async () => {
    const made = setUp('veda-hq/niyam', [{ type: 'deletion' }, checks(['Guard', 42], 'niyam / PR identity')]);
    const first = capture();
    assert.equal(await ownerStep(made.sys, first.io, step('veda-hq/niyam')), 0, first.out.join('\n'));
    const text = first.out.join('\n');
    assert.match(text, /make the ruleset main of veda-hq\/niyam require niyam-guard \/ judge in place of Guard\n/);
    assert.match(text, /before: Guard, niyam \/ PR identity\n {2}after: {2}niyam-guard \/ judge, niyam \/ PR identity/);
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks(JUDGE, 'niyam / PR identity')]);

    const both = setUp('veda-hq/niyam', [checks('Guard', 'niyam / PR identity', JUDGE)]);
    const second = capture();
    assert.equal(await ownerStep(both.sys, second.io, step('veda-hq/niyam')), 0, second.out.join('\n'));
    assert.match(second.out.join('\n'), /require niyam-guard \/ judge in place of Guard/);
    assert.deepEqual(both.now(), [checks(JUDGE, 'niyam / PR identity')]);
  });

  it("asks no proof when it is required already and there is no Guard of niyam's to swap, nor when there is no caller", async () => {
    for (const [repo, rules, extra] of [
      ['veda-hq/niyam', [checks('niyam / PR identity', JUDGE)], {}],
      ['veda-hq/app', [checks('Guard', 'niyam / PR identity', JUDGE)], {}],
      ['veda-hq/niyam', [checks('Guard', 'niyam / PR identity')], { [callerAt('veda-hq/niyam')]: { status: 404, json: { message: 'Not Found' } } }],
    ] as [string, unknown[], Record<string, Reply>][]) {
      const made = setUp(repo, rules, extra);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, step(repo)), 0, out.join('\n'));
      assert.match(out.join('\n'), /✓ nothing to change/);
      assert.ok(!made.api.some((call) => call.args[1]?.includes('/pulls') || call.args[1]?.includes('/check-runs')), repo);
      assert.ok(!wrote(made));
    }
  });

  it('keeps Guard and requires nothing new, as ✗ saying why, until it has passed from GitHub Actions', async () => {
    const first = "Guard runs from the default branch's copy of its caller, so it first reports on the pull request after the one that adds it";
    const cases: [Record<string, Reply>, RegExp][] = [
      [{ [judged('veda-hq/niyam')]: ran() }, new RegExp(`no check named niyam-guard / judge ran on veda-hq/niyam#8, the last pull request merged into main; ${first} → merge a pull request it passes on, then run this again`)],
      [{ [judged('veda-hq/niyam')]: ran(run('failure')) }, /niyam-guard \/ judge did not pass on veda-hq\/niyam#8, the last pull request merged into main \(failure\)/],
      [{ [judged('veda-hq/niyam')]: ran(run('success', LOOKALIKE)) }, /niyam-guard \/ judge on veda-hq\/niyam#8 was reported by Lookalike, not GitHub Actions; Guard runs/],
      [{ [judged('veda-hq/niyam')]: ran(run('success'), run('success', LOOKALIKE)) }, /more than one app reported niyam-guard \/ judge on veda-hq\/niyam#8/],
      [{ [callerAt('veda-hq/niyam')]: encoded(`${CALLER}    with:\n      extra: yes\n`) }, /\.github\/workflows\/niyam-guard\.yml on the default branch is not the shared Guard's caller as onboard writes it → rename or delete a \.github\/workflows\/niyam-guard\.yml onboard did not write, then niyam onboard --add work-rules there/],
      [{ [callerAt('veda-hq/niyam')]: encoded(guardCaller('main', '0.6.5')) }, /\.github\/workflows\/niyam-guard\.yml calls the shared Guard at v0\.6\.5, but \.github\/workflows\/niyam\.yml pins v0\.6\.6 → niyam onboard --add work-rules there, merge its pull request, then run this again/],
      [{ [callerAt('veda-hq/niyam')]: encoded(guardCaller('trunk', '0.6.6')) }, /runs on pull requests into trunk, not the default branch main/],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded('jobs: {}\n') }, /\.github\/workflows\/niyam\.yml on the default branch pins no release/],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': encoded(WORKFLOW.replace('niyam-ref: v0.6.6', 'niyam-ref: v0.6.7')) }, /pins more than one release/],
      [{ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' } } } }, /GitHub did not say veda-hq\/niyam's default branch → run this again/],
      [{ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 5 } } }, /GitHub did not say veda-hq\/niyam's default branch → run this again/],
      [{ 'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: '' } } }, /GitHub did not say veda-hq\/niyam's default branch → run this again/],
      [
        { 'GET repos/veda-hq/niyam': once({ status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 'main' } }, { status: 200 }) },
        /GitHub did not say veda-hq\/niyam's default branch → run this again/,
      ],
      [{ 'GET repos/veda-hq/niyam/contents/.github/workflows/niyam.yml': { status: 404, json: { message: 'Not Found' } } }, /\.github\/workflows\/niyam\.yml on the default branch pins no release, so the caller's is not known to be the one/],
    ];
    for (const [extra, why] of cases) {
      const rules = [checks('Guard', 'niyam / PR identity')];
      const made = setUp('veda-hq/niyam', rules, extra);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, step('veda-hq/niyam')), 1, String(why));
      const text = out.join('\n');
      assert.doesNotMatch(text, /nothing to change/, String(why));
      assert.match(text, new RegExp(`✗ not requiring niyam-guard / judge: (?:.*)${why.source}`));
      assert.ok(!wrote(made), String(why));
      assert.deepEqual(made.now(), rules);
      cleaned(made.sys, out);
    }
    // Required already beside Guard: Guard stays, and the ✗ says so.
    const both = setUp('veda-hq/niyam', [checks('Guard', 'niyam / PR identity', JUDGE)], { [judged('veda-hq/niyam')]: ran() });
    const said = capture();
    assert.equal(await ownerStep(both.sys, said.io, step('veda-hq/niyam')), 1);
    assert.match(said.out.join('\n'), /✗ keeping Guard, not niyam-guard \/ judge in its place: no check named niyam-guard \/ judge ran/);
    assert.ok(!wrote(both));
  });

  it('names the policy a public repository needs for pull_request_target', async () => {
    for (const shown of [{ private: false, visibility: 'public' }, { private: false }, { visibility: 'public' }]) {
      const made = setUp('veda-hq/niyam', [checks('niyam / PR identity')], {
        'GET repos/veda-hq/niyam': { status: 200, json: { owner: { login: 'veda-hq', type: 'Organization' }, default_branch: 'main', ...shown } },
        [judged('veda-hq/niyam')]: ran(),
      });
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, step('veda-hq/niyam')), 1);
      assert.match(
        out.join('\n'),
        /so it first reports on the pull request after the one that adds it, and from 2026-12-02 GitHub runs it in a public repository only once a policy allows pull_request_target → Once for veda-hq\/niyam: allow pull_request_target for \.github\/workflows\/niyam-guard\.yml in a new policy under Settings → Actions → Policies, at https:\/\/github\.com\/veda-hq\/niyam\/settings\/actions, .* Then merge a pull request it passes on, then run this again/,
        JSON.stringify(shown),
      );
    }
  });

  it('takes no --check proof for it, which any one app gives, and names a missing caller when asked for', async () => {
    const lookalike = setUp('veda-hq/niyam', [checks('niyam / PR identity')], { [judged('veda-hq/niyam')]: ran(run('success', LOOKALIKE)) });
    const first = capture();
    assert.equal(await ownerStep(lookalike.sys, first.io, step('veda-hq/niyam', JUDGE)), 1);
    assert.match(first.out.join('\n'), /✗ not requiring niyam-guard \/ judge: niyam-guard \/ judge on veda-hq\/niyam#8 was reported by Lookalike, not GitHub Actions/);
    assert.doesNotMatch(first.out.join('\n'), /not adding niyam-guard/);
    assert.ok(!wrote(lookalike));

    const none = setUp('veda-hq/niyam', [checks('niyam / PR identity')], { [callerAt('veda-hq/niyam')]: { status: 404, json: { message: 'Not Found' } }, [judged('veda-hq/niyam')]: ran(run('success', LOOKALIKE)) });
    const second = capture();
    assert.equal(await ownerStep(none.sys, second.io, step('veda-hq/niyam', JUDGE)), 1);
    assert.match(second.out.join('\n'), /✗ not requiring niyam-guard \/ judge: veda-hq\/niyam has no \.github\/workflows\/niyam-guard\.yml on its default branch, so nothing runs it → niyam onboard --add work-rules there, merge its pull request, then run this again/, 'onboard writes it only with work-rules on (#810)');
    assert.ok(!wrote(none));

    const listed = setUp('veda-hq/niyam', [checks('niyam / PR identity')], {
      [callerAt('veda-hq/niyam')]: { status: 404, json: { message: 'Not Found' } },
      'GET repos/veda-hq/niyam/contents/.github/niyam.json': encoded(JSON.stringify({ owner: OWNER, agent: 'ExampleBot', features: ['pr-identity', 'work-rules'] })),
    });
    const on = capture();
    assert.equal(await ownerStep(listed.sys, on.io, step('veda-hq/niyam', JUDGE)), 1);
    assert.match(on.out.join('\n'), /so nothing runs it → niyam onboard there, merge its pull request, then run this again/);

    const asked = setUp('veda-hq/niyam', [checks('niyam / PR identity')]);
    const third = capture();
    assert.equal(await ownerStep(asked.sys, third.io, step('veda-hq/niyam', JUDGE)), 0, third.out.join('\n'));
    assert.deepEqual(asked.now(), [checks('niyam / PR identity', JUDGE)]);
  });

  it('stops at a caller GitHub will not give, changing nothing', async () => {
    const made = setUp('veda-hq/niyam', [checks('Guard', 'niyam / PR identity')], { [callerAt('veda-hq/niyam')]: { status: 502, json: { message: 'Bad Gateway' } } });
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step('veda-hq/niyam')), 1);
    assert.match(out.join('\n'), /✗ reading veda-hq\/niyam's \.github\/workflows\/niyam-guard\.yml: gh: Bad Gateway/);
    assert.ok(!wrote(made));
    cleaned(made.sys, out);
  });

  it('swaps a Guard added while the owner read the plan, keeping the edit', async () => {
    const made = setUp('veda-hq/niyam', [checks('Guard', 'niyam / PR identity')]);
    made.sys.choose = () => {
      made.set([{ type: 'deletion' }, checks('Guard', 'niyam / PR identity', 'Secret scans')]);
      return Promise.resolve(true);
    };
    const { io, out } = capture();
    assert.equal(await ownerStep(made.sys, io, step('veda-hq/niyam')), 0, out.join('\n'));
    assert.deepEqual(made.now(), [{ type: 'deletion' }, checks(JUDGE, 'niyam / PR identity', 'Secret scans')]);
  });

  it('binds it to GitHub Actions where the ruleset requires it already from another app, or any, on the same proof', async () => {
    for (const [loose, from] of [
      [{ context: JUDGE, integration_id: 99 }, 'app 99'],
      [{ context: JUDGE }, 'any app'],
    ] as const) {
      const rules = (judge: unknown): unknown[] => [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'niyam / PR identity', integration_id: 15368 }, judge] } }];
      const made = setUp('veda-hq/app', rules(loose));
      const first = capture();
      assert.equal(await ownerStep(made.sys, first.io, step('veda-hq/app')), 0, first.out.join('\n'));
      assert.match(first.out.join('\n'), new RegExp(`make the ruleset main of veda-hq/app require niyam-guard / judge from GitHub Actions, not ${from}\\n`));
      assert.deepEqual(made.now(), rules({ context: JUDGE, integration_id: 15368 }));

      // No proof: it stays as it is, a ✗ saying so; no caller: a ✗ too, since it is named by the ruleset.
      for (const extra of [{ [judged('veda-hq/app')]: ran(run('success', LOOKALIKE)) }, { [callerAt('veda-hq/app')]: { status: 404, json: { message: 'Not Found' } } }] as Record<string, Reply>[]) {
        const unproven = setUp('veda-hq/app', rules(loose), extra);
        const said = capture();
        assert.equal(await ownerStep(unproven.sys, said.io, step('veda-hq/app')), 1);
        assert.match(said.out.join('\n'), new RegExp(`✗ leaving niyam-guard / judge required from ${from}, not bound to GitHub Actions: `));
        assert.ok(!wrote(unproven));
      }
    }
  });

  it('refuses a result that still requires Guard, lacks its check, or requires it from another app', async () => {
    const cases: [(body: { rules: unknown[] }) => unknown[], RegExp][] = [
      [() => [checks('Guard', JUDGE, 'niyam / PR identity')], /GitHub shows the ruleset still requiring Guard afterwards/],
      [() => [checks('niyam / PR identity')], /GitHub shows the ruleset without niyam-guard \/ judge afterwards/],
      [() => [checks([JUDGE, 99], 'niyam / PR identity')], /GitHub shows the ruleset requiring niyam-guard \/ judge from another app than GitHub Actions afterwards/],
    ];
    for (const [put, why] of cases) {
      const made = setUp('veda-hq/niyam', [checks('Guard', 'niyam / PR identity')], {}, put);
      const { io, out } = capture();
      assert.equal(await ownerStep(made.sys, io, step('veda-hq/niyam')), 1);
      assert.match(out.join('\n'), why);
    }
    // Required already, beside the Guard it takes the place of: a result without it is refused too.
    const both = setUp('veda-hq/niyam', [checks('Guard', 'niyam / PR identity', JUDGE)], {}, () => [checks('niyam / PR identity')]);
    const { io, out } = capture();
    assert.equal(await ownerStep(both.sys, io, step('veda-hq/niyam')), 1);
    assert.match(out.join('\n'), /GitHub shows the ruleset without niyam-guard \/ judge afterwards/);
  });
});
