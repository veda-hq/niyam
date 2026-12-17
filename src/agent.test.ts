import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  ACCOUNT_WAITS_MS,
  API,
  BASE_ENV,
  NO_SSH,
  NO_TOKEN,
  SETTINGS_PATH,
  account,
  agentFrom,
  agentHere,
  agentIn,
  agentsSetUp,
  anyLogin,
  checkToken,
  either,
  githubSlug,
  hasSettings,
  isLogin,
  isNoToken,
  keyBody,
  keyPairProblem,
  launcherPath,
  launcherScript,
  loadSettings,
  NOT_AGENTS,
  pinnedCloudKeys,
  lockScript,
  noreplyEmail,
  pathsFor,
  publicRead,
  quote,
  rateLimited,
  readToken,
  repoAt,
  sameLogin,
  sessionEnv,
  sessionFileIs,
  sessionNames,
  sessionRecord,
  sessionScript,
  signingKeys,
  tokenInfo,
} from './agent.ts';
import { AGENT, AGENT_ID, CLASSIC, NO_PACKAGES, CLI, FakeSys, HOME, KEY, NODE, NOW, PRIVATE_KEY, PUBLIC_KEY, ROOT, TOKEN } from './fake.test.ts';
import { LOCK_069, SESSION_0610, SESSION_069, SESSION_BEFORE_P50 } from './older-texts.test.ts';
import { KEYCHAIN } from './token-store.ts';

/** A FakeSys whose settings are `settings`, with `machine`'s session file for each of `setUp`. */
function withSettings(settings: object, setUp: string[] = []): FakeSys {
  const sys = new FakeSys();
  sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify(settings));
  for (const agent of setUp) sys.files.set(pathsFor(HOME, agent).session, sessionScript(agent, AGENT_ID, pathsFor(HOME, agent)));
  return sys;
}

describe('the settings file before niyam, which nothing reads (P-57)', () => {
  it('reads .github/niyam.json alone', () => {
    const sys = new FakeSys();
    sys.files.delete(`${ROOT}/${SETTINGS_PATH}`);
    sys.files.set(`${ROOT}/.github/process-rules.json`, '{"owner":"old-owner","agent":"OldBot"}');
    assert.equal(hasSettings(sys, ROOT), false);
    assert.throws(() => loadSettings(sys, ROOT), /^Error: \.github\/niyam\.json not found in /);
    sys.files.set(`${ROOT}/${SETTINGS_PATH}`, '{"owner":"same","agent":"SAME"}');
    assert.equal(hasSettings(sys, ROOT), true);
    assert.throws(() => loadSettings(sys, ROOT), /^Error: \.github\/niyam\.json: same is named as both owner and agent/);
  });
});

describe('loadSettings', () => {
  it('reads owner and agent, each as a list', () => {
    assert.deepEqual(loadSettings(new FakeSys(), ROOT), { owners: ['example-owner'], agents: [AGENT] });
  });

  it('reads lists of owners and agents, and a login listed twice once', () => {
    const sys = withSettings({ owner: ['example-owner', 'Second-Owner', 'EXAMPLE-OWNER'], agent: [AGENT, 'OtherBot'] });
    assert.deepEqual(loadSettings(sys, ROOT), { owners: ['example-owner', 'Second-Owner'], agents: [AGENT, 'OtherBot'] });
  });

  it('reads the Approvals issue the settings name, and none when they name none', () => {
    const sys = withSettings({ owner: 'example-owner', agent: AGENT, approvals: 42 });
    assert.deepEqual(loadSettings(sys, ROOT), { owners: ['example-owner'], agents: [AGENT], approvals: 42 });
    assert.equal('approvals' in loadSettings(new FakeSys(), ROOT), false);
  });

  for (const approvals of ['"42"', '0', '-3', '4.5', 'null', '[42]']) {
    it(`refuses "approvals": ${approvals}`, () => {
      const sys = new FakeSys();
      sys.files.set(`${ROOT}/.github/niyam.json`, `{"owner":"me","agent":"bot","approvals":${approvals}}`);
      assert.throws(() => loadSettings(sys, ROOT), /^Error: \.github\/niyam\.json: "approvals" must be the number of the repository's Approvals issue, such as 42$/);
    });
  }

  it("reads the agents' pinned cloud signing keys, and finds an agent's in any case (#447)", () => {
    const cloudSigningKeys = { examplebot: ['ssh-ed25519 AAAAcloud', 'ssh-ed25519 AAAAnewer=='], OtherBot: [] };
    const settings = loadSettings(withSettings({ owner: 'example-owner', agent: AGENT, cloudSigningKeys }), ROOT);
    assert.deepEqual(settings, { owners: ['example-owner'], agents: [AGENT], cloudSigningKeys });
    assert.deepEqual(pinnedCloudKeys(settings, AGENT), ['ssh-ed25519 AAAAcloud', 'ssh-ed25519 AAAAnewer==']);
    assert.deepEqual(pinnedCloudKeys(settings, 'NoBot'), []);
    assert.deepEqual(pinnedCloudKeys(loadSettings(new FakeSys(), ROOT), AGENT), [], 'none when the settings pin none');
  });

  for (const pins of ['[]', 'null', '"ssh-ed25519 AAAA"', '{"bot":"ssh-ed25519 AAAA"}', '{"bot":["ssh-ed25519 AAAA comment"]}', '{"bot":["AAAA"]}', '{"a b":["ssh-ed25519 AAAA"]}', '{"bot":[7]}']) {
    it(`refuses "cloudSigningKeys": ${pins}`, () => {
      const sys = new FakeSys();
      sys.files.set(`${ROOT}/.github/niyam.json`, `{"owner":"me","agent":"bot","cloudSigningKeys":${pins}}`);
      assert.throws(() => loadSettings(sys, ROOT), /^Error: \.github\/niyam\.json: "cloudSigningKeys" must map each agent's login to a list of OpenSSH public keys, "type body", as niyam onboard writes it$/);
    });
  }

  it('refuses "cloudSigningKeys" that names one agent twice, in any case, so no pin depends on the order (#447)', () => {
    const sys = new FakeSys();
    sys.files.set(`${ROOT}/.github/niyam.json`, '{"owner":"me","agent":"bot","cloudSigningKeys":{"bot":["ssh-ed25519 AAAA"],"Bot":["ssh-ed25519 BBBB"]}}');
    assert.throws(() => loadSettings(sys, ROOT), /^Error: \.github\/niyam\.json: "cloudSigningKeys" names Bot twice, in any case; keep one entry for each agent$/);
  });

  it('says when the file is missing', () => {
    const sys = new FakeSys();
    sys.files.clear();
    assert.throws(() => loadSettings(sys, ROOT), /^Error: \.github\/niyam\.json not found in \/repo$/);
  });

  for (const [raw, message] of [
    ['null', /"owner" must be a GitHub login or a non-empty list of them/],
    ['{"owner":"a b","agent":"x"}', /"owner" must be a GitHub login/],
    ['{"owner":"me","agent":7}', /"agent" must be a GitHub login/],
    ['{"owner":"me","agent":"-bot"}', /"agent" must be a GitHub login/],
    ['{"owner":[],"agent":"bot"}', /"owner" must be a GitHub login or a non-empty list of them/],
    ['{"owner":"me","agent":[]}', /"agent" must be a GitHub login or a non-empty list of them/],
    ['{"owner":["me","a b"],"agent":"bot"}', /"owner" must be a GitHub login/],
    ['{"owner":"me","agent":["bot",7]}', /"agent" must be a GitHub login/],
    ['{"owner":"me","agent":"me"}', /me is named as both owner and agent; they must be different accounts/],
    ['{"owner":"Me","agent":"mE"}', /must be different accounts/],
    ['{"owner":["you","Me"],"agent":["bot","mE"]}', /Me is named as both owner and agent/],
  ] as const) {
    it(`refuses ${raw}`, () => {
      const sys = new FakeSys();
      sys.files.set(`${ROOT}/.github/niyam.json`, raw);
      assert.throws(() => loadSettings(sys, ROOT), message);
    });
  }
});

describe('anyLogin and either', () => {
  it('finds a login in a list, in any case', () => {
    assert.equal(anyLogin(['a', 'B'], 'b'), true);
    assert.equal(anyLogin(['a', 'B'], 'c'), false);
    assert.equal(anyLogin(['a'], undefined), false);
  });

  it('names one, two or more logins', () => {
    assert.equal(either([]), '');
    assert.equal(either(['a']), 'a');
    assert.equal(either(['a', 'b']), 'a or b');
    assert.equal(either(['a', 'b', 'c']), 'a, b or c');
  });
});

describe('agentHere', () => {
  it('takes the one agent listed, set up here or not', () => {
    assert.deepEqual(agentHere(new FakeSys(), [AGENT]), { agent: AGENT });
  });

  it('takes the one of two agents machine set up here, as the list spells it', () => {
    const sys = withSettings({}, ['otherbot', 'ThirdBot']);
    assert.deepEqual(agentsSetUp(sys), ['otherbot', 'ThirdBot']);
    assert.deepEqual(agentHere(sys, [AGENT, 'OtherBot']), { agent: 'OtherBot' });
  });

  it('refuses when none of the agents is set up here', () => {
    const sys = withSettings({}, ['ThirdBot']);
    assert.deepEqual(agentHere(sys, [AGENT, 'OtherBot']), {
      problem: `.github/niyam.json names the agents ${AGENT} or OtherBot, and niyam machine has set up none of them on this machine`,
    });
  });

  it('refuses rather than guess when two of the agents are set up here', () => {
    const sys = withSettings({}, [AGENT, 'OtherBot']);
    const here = agentHere(sys, [AGENT, 'OtherBot']);
    assert.ok('problem' in here);
    assert.match(here.problem, new RegExp(`has set up ${AGENT} and OtherBot on this machine, so which one this session works as cannot be told`));
  });
});

describe('agentFrom', () => {
  it('takes the login named after the command, in or out of a repo', () => {
    const sys = new FakeSys();
    sys.inRepo = false;
    assert.equal(agentFrom(sys, 'OtherBot'), 'OtherBot');
  });

  it('refuses a name that is not a login', () => {
    assert.throws(() => agentFrom(new FakeSys(), '-bot'), /"-bot" is not a GitHub login/);
  });

  it("falls back to the repo's settings", () => {
    assert.equal(agentFrom(new FakeSys(), undefined), AGENT);
  });

  it('with two agents, takes the one set up here, and asks for a name when that cannot be told', () => {
    const settings = { owner: 'example-owner', agent: [AGENT, 'OtherBot'] };
    assert.equal(agentFrom(withSettings(settings, ['OtherBot']), undefined), 'OtherBot');
    assert.throws(() => agentFrom(withSettings(settings), undefined), /set up none of them on this machine; name the agent account after the command/);
  });

  for (const [where, change] of [
    ['outside a repo', (sys: FakeSys) => (sys.inRepo = false)],
    ['in a repo without settings', (sys: FakeSys) => sys.files.clear()],
  ] as const) {
    it(`asks for a name ${where}`, () => {
      const sys = new FakeSys();
      change(sys);
      assert.throws(() => agentFrom(sys, undefined), /name the agent account after the command, or run it in a repo/);
    });
  }
});

describe('repoAt', () => {
  for (const origin of [
    'https://github.com/example-org/example-app.git',
    'git@github.com:example-org/example-app.git',
    'https://github.com/example-org/example-app',
    'https://x-access-token@github.com/example-org/example-app.git',
    'ssh://git@github.com/example-org/example-app.git',
    'ssh://git@ssh.github.com:443/example-org/example-app.git',
  ]) {
    it(`reads the slug from ${origin}`, () => {
      const sys = new FakeSys();
      sys.origin = origin;
      assert.deepEqual(repoAt(sys), { root: ROOT, slug: 'example-org/example-app' });
    });
  }

  it('refuses outside a repository', () => {
    const sys = new FakeSys();
    sys.inRepo = false;
    assert.throws(() => repoAt(sys), /not inside a git repository/);
  });

  for (const origin of [
    'https://gitlab.com/a/b.git',
    'https://evilgithub.com/a/b.git',
    'https://github.com.evil.io/a/b.git',
    'git@evilgithub.com:a/b.git',
  ]) {
    it(`refuses the non-GitHub origin ${origin}`, () => {
      const sys = new FakeSys();
      sys.origin = origin;
      assert.throws(() => repoAt(sys), /origin is not a GitHub repository/);
    });
  }
});

describe('pathsFor and noreplyEmail', () => {
  it('keeps the key in ~/.ssh and the rest in a folder per agent account', () => {
    assert.deepEqual(pathsFor(HOME, AGENT), {
      key: `${HOME}/.ssh/examplebot_signing`,
      dir: `${HOME}/.config/niyam/examplebot`,
      session: `${HOME}/.config/niyam/examplebot/session.sh`,
      gh: `${HOME}/.config/niyam/examplebot/gh`,
    });
    assert.equal(noreplyEmail(AGENT_ID, AGENT), '42+ExampleBot@users.noreply.github.com');
  });
});

describe("this Mac's files under ~/.config/niyam, and no name before niyam read (P-57)", () => {
  const NEW = `${HOME}/.config/niyam`;
  const OLD = `${HOME}/.config/process-rules`;

  it('puts the agent folders, session records, launcher and locked gh folder in the config folder', () => {
    assert.equal(sessionRecord(HOME, 's1'), `${NEW}/sessions/s1.json`);
    assert.equal(sessionRecord(HOME, '../x'), undefined);
    assert.equal(launcherPath(HOME), `${NEW}/bin/niyam`);
    assert.match(lockScript(HOME), new RegExp(`^export GH_CONFIG_DIR='${NEW}/locked/gh'$`, 'm'));
  });

  it("says niyam in the files machine and session-start write, with niyam's placeholder, SSH refusal and variable alone", () => {
    const script = sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT));
    assert.match(script, /^# Written by niyam machine\. Makes this shell act as ExampleBot on GitHub\.$/m);
    assert.match(script, /^export GH_TOKEN="\$\(\/usr\/bin\/security find-generic-password -s niyam -a ExampleBot -w 2>\/dev\/null\)"$/m);
    assert.match(script, /^\[ -n "\$GH_TOKEN" \] \|\| export GH_TOKEN=niyam-no-agent-token$/m);
    assert.match(script, /^export NIYAM_AGENT='ExampleBot'\nexport GH_CONFIG_DIR=/m);
    assert.doesNotMatch(script, /process-rules|PROCESS_RULES/);
    assert.ok(script.includes(`export GIT_SSH_COMMAND='echo '\\''niyam: SSH is off in agent sessions; GitHub goes over HTTPS'\\'' >&2; false'`), script);
    assert.equal(NO_SSH, "echo 'niyam: SSH is off in agent sessions; GitHub goes over HTTPS' >&2; false");
    assert.match(lockScript(HOME), /^# Written by niyam session-start\. GitHub is locked out unless an agent identity below replaces this\.\nexport GH_TOKEN=niyam-no-agent-token\n/);
    assert.notEqual(lockScript(HOME), LOCK_069);
    assert.match(launcherScript('/n/node', '/c/cli.js'), /^#!\/bin\/sh\n# Written by niyam machine: the CLI for hooks/);
    assert.deepEqual([BASE_ENV.GH_TOKEN, BASE_ENV.GITHUB_TOKEN, BASE_ENV.GIT_SSH_COMMAND], [NO_TOKEN, NO_TOKEN, NO_SSH]);
  });

  it("counts niyam's placeholder as no token, and nothing else: the one before P-55 is a token like any other", () => {
    assert.equal(NO_TOKEN, 'niyam-no-agent-token');
    assert.deepEqual([NO_TOKEN, 'process-rules-no-agent-token', 'ghp_good', '', undefined].map(isNoToken), [true, false, false, false, false]);
  });

  it('names the agent by NIYAM_AGENT alone', () => {
    assert.equal(agentIn({ NIYAM_AGENT: AGENT }), AGENT);
    assert.equal(agentIn({ NIYAM_AGENT: AGENT, PROCESS_RULES_AGENT: 'OtherBot' }), AGENT);
    assert.equal(agentIn({ PROCESS_RULES_AGENT: AGENT }), undefined);
    assert.equal(agentIn({ NIYAM_AGENT: '', PROCESS_RULES_AGENT: AGENT }), undefined);
    assert.equal(agentIn({}), undefined);
  });

  it('reads the agent and id from a session file by NIYAM_AGENT alone', () => {
    assert.deepEqual(sessionNames(sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT))), { agent: AGENT, id: AGENT_ID });
    assert.deepEqual(sessionNames(SESSION_0610), { agent: AGENT, id: AGENT_ID });
    const email = "export GIT_AUTHOR_EMAIL='42+ExampleBot@users.noreply.github.com'\n";
    assert.deepEqual(sessionNames(`export NIYAM_AGENT='ExampleBot'\n${email}`), { agent: AGENT, id: AGENT_ID });
    assert.equal(sessionNames(`export PROCESS_RULES_AGENT='ExampleBot'\n${email}`), undefined);
    assert.equal(sessionNames(SESSION_069), undefined);
  });

  it("counts 0.6.10's session file as older, so a session started before machine runs again keeps working; 0.6.9's and older ones as none", () => {
    const now = pathsFor(HOME, AGENT);
    assert.equal(sessionFileIs(sessionScript(AGENT, AGENT_ID, now), AGENT, AGENT_ID, now, KEYCHAIN), 'current');
    assert.equal(sessionFileIs(SESSION_0610, AGENT, AGENT_ID, now, KEYCHAIN), 'older');
    assert.equal(sessionFileIs(SESSION_0610, 'OtherBot', AGENT_ID, now, KEYCHAIN), undefined);
    assert.equal(sessionFileIs(SESSION_0610.replace('false', 'true'), AGENT, AGENT_ID, now, KEYCHAIN), undefined, 'anything else in it');
    const old = { ...now, dir: `${OLD}/examplebot`, session: `${OLD}/examplebot/session.sh`, gh: `${OLD}/examplebot/gh` };
    for (const script of [SESSION_069, SESSION_BEFORE_P50]) {
      assert.equal(sessionFileIs(script, AGENT, AGENT_ID, old, KEYCHAIN), undefined);
      assert.equal(sessionFileIs(script, AGENT, AGENT_ID, now, KEYCHAIN), undefined);
    }
  });

  it('finds the agents set up in the config folder alone, each once', () => {
    const sys = new FakeSys();
    sys.files.set(`${OLD}/examplebot/session.sh`, SESSION_069);
    assert.deepEqual(agentsSetUp(sys), [], 'the old folder is not read');
    sys.files.set(`${NEW}/examplebot/session.sh`, sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT)));
    sys.files.set(`${NEW}/thirdbot/session.sh`, sessionScript('ThirdBot', 44, pathsFor(HOME, 'ThirdBot')));
    assert.deepEqual(agentsSetUp(sys), [AGENT, 'ThirdBot']);
  });
});

describe('sessionScript, sourced by a real shell', () => {
  // An agent no keychain holds, so the script takes the no-token branch everywhere.
  const agent = 'NoSuchAgentZz9';
  const dir = mkdtempSync(join(tmpdir(), 'niyam-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = pathsFor(dir, agent);
  const script = join(dir, 'session.sh');
  writeFileSync(script, sessionScript(agent, 7, paths));

  const shell = (command: string, env: Record<string, string> = {}): string => {
    const result = spawnSync('bash', ['-c', `. '${script}'; ${command}`], {
      encoding: 'utf8',
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, GITHUB_TOKEN: 'owner', ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  it('holds no token and refuses to fall back when the keychain has none', () => {
    assert.doesNotMatch(sessionScript(agent, 7, paths), /github_pat_|ghp_|gho_/);
    assert.equal(shell('printf %s "$GH_TOKEN|${GITHUB_TOKEN-unset}"'), `${NO_TOKEN}|unset`);
  });

  it('commits as the agent, signed with its key', () => {
    assert.equal(
      shell('git var GIT_COMMITTER_IDENT | cut -d" " -f1-2; git var GIT_AUTHOR_IDENT | cut -d" " -f1-2'),
      `${agent} <7+${agent}@users.noreply.github.com>\n`.repeat(2),
    );
    assert.equal(
      shell('git config gpg.format; git config user.signingkey; git config commit.gpgsign'),
      `ssh\n${paths.key}.pub\ntrue\n`,
    );
  });

  it('drops inherited git-config injection and askpass', () => {
    assert.equal(
      shell('printf %s "${GIT_CONFIG_PARAMETERS-unset}|${GIT_CONFIG-unset}|${GIT_ASKPASS-unset}|${SSH_ASKPASS-unset}"', {
        GIT_CONFIG_PARAMETERS: "'credential.helper'='!leak'",
        GIT_CONFIG: '/owner.gitconfig',
        GIT_ASKPASS: '/owner-askpass',
        SSH_ASKPASS: '/owner-askpass',
      }),
      'unset|unset|unset|unset',
    );
    const env = sessionEnv({ GIT_CONFIG_PARAMETERS: 'x', SSH_ASKPASS: 'y' }, 'a', 1, 't', paths);
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
    assert.equal(env.SSH_ASKPASS, undefined);
  });

  it('gives git only the agent token, whatever helpers were set before', () => {
    // A global config whose helpers would hand out the owner's login.
    const global = join(dir, 'owner.gitconfig');
    const leak = '!f() { echo username=owner; echo password=leak; }; f';
    writeFileSync(
      global,
      `[credential]\n\thelper = "${leak}"\n[credential "https://github.com"]\n\thelper = "${leak}"\n`,
    );
    const out = shell(
      `export GH_TOKEN=tok; printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill`,
      { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' },
    );
    assert.equal(out, `protocol=https\nhost=github.com\nusername=${agent}\npassword=tok\n`);
  });

  it('sends SSH GitHub remotes over HTTPS', () => {
    for (const remote of [
      'git@github.com:a/b.git',
      'ssh://git@github.com/a/b.git',
      'ssh://git@github.com:22/a/b.git',
      'ssh://git@ssh.github.com:443/a/b.git',
    ]) {
      assert.equal(shell(`git ls-remote --get-url ${remote}`), 'https://github.com/a/b.git\n', remote);
    }
  });

  it('turns SSH off for any remote left', () => {
    const result = spawnSync('bash', ['-c', `. '${script}'; git ls-remote ssh://git@example.invalid/a/b.git`], {
      encoding: 'utf8',
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SSH is off in agent sessions/);
  });

  it("keeps the agent token, and the owner's askpass, from other hosts", () => {
    // An askpass program the owner configured would otherwise answer git's prompt.
    const askpass = join(dir, 'owner-askpass.sh');
    writeFileSync(askpass, '#!/bin/sh\necho owner-secret\n', { mode: 0o755 });
    const global = join(dir, 'owner-askpass.gitconfig');
    writeFileSync(global, `[core]\n\taskpass = ${askpass}\n`);
    const out = shell(
      `export GH_TOKEN=tok; printf 'protocol=https\\nhost=example.com\\n\\n' | git credential fill 2>&1; echo "exit=$?"`,
      { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' },
    );
    assert.doesNotMatch(out, /password=tok|owner-secret/);
    assert.match(out, /exit=128/);
  });

  it('matches sessionEnv', () => {
    const env = sessionEnv({ GITHUB_TOKEN: 'owner', KEEP: '1' }, agent, 7, 'tok', paths);
    assert.equal(env.GH_TOKEN, 'tok');
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.KEEP, '1');
    assert.deepEqual([env.NIYAM_AGENT, env.PROCESS_RULES_AGENT], [agent, undefined], 'the one name');
    const names = Object.keys(env).filter((name) => /^(GIT_|GH_CONFIG|NIYAM)/.test(name) && env[name] !== undefined);
    for (const name of names) {
      assert.equal(shell(`printf %s "$${name}"`), env[name], name);
    }
  });
});

describe('GitHub reads', () => {
  it("finds an account's id and GitHub's spelling of its login, or says it is missing", async () => {
    assert.deepEqual(await account(new FakeSys(), 'examplebot'), { id: AGENT_ID, login: AGENT });
    await assert.rejects(account(new FakeSys(), 'Nobody'), /no account "Nobody" \(HTTP 404\)/);
  });

  it('asks again when GitHub refuses or fails the account lookup, and says GitHub did not answer when it keeps on', async () => {
    for (const refusal of [403, 429, 502]) {
      const answers = [{ status: refusal, json: { message: 'slow down' } }, { status: 200, json: { id: AGENT_ID, login: AGENT } }];
      const sys = new FakeSys().route('GET', '/users/ExampleBot', () => answers.shift() ?? { status: 500, json: null });
      assert.deepEqual(await account(sys, 'ExampleBot', TOKEN), { id: AGENT_ID, login: AGENT }, `HTTP ${refusal}`);
      assert.deepEqual(sys.slept, [ACCOUNT_WAITS_MS[0]]);
      assert.ok(sys.requests.every((r) => r.token === TOKEN), 'each ask carries the token');
    }
    const refusing = new FakeSys().route('GET', '/users/ExampleBot', { status: 403, json: { message: 'rate limit' } });
    await assert.rejects(account(refusing, 'ExampleBot'), /^Error: GitHub did not answer who account "ExampleBot" is \(HTTP 403\)$/);
    assert.deepEqual(refusing.slept, ACCOUNT_WAITS_MS);
    assert.equal(refusing.requests.length, ACCOUNT_WAITS_MS.length + 1);
    assert.equal(refusing.requests[0]?.token, undefined, 'no token unless one is given');
  });

  it('asks only once when GitHub says the account is missing or the ask is wrong', async () => {
    const missing = new FakeSys().route('GET', '/users/Nobody', { status: 404, json: { message: 'Not Found' } });
    await assert.rejects(account(missing, 'Nobody'), /^Error: GitHub has no account "Nobody" \(HTTP 404\)$/);
    const refused = new FakeSys().route('GET', '/users/ExampleBot', { status: 401, json: { message: 'Bad credentials' } });
    await assert.rejects(account(refused, 'ExampleBot', 'bad'), /did not answer who account "ExampleBot" is \(HTTP 401\)/);
    const garbled = new FakeSys().route('GET', '/users/ExampleBot', { status: 200, json: { login: AGENT } });
    await assert.rejects(account(garbled, 'ExampleBot'), /did not answer who account "ExampleBot" is \(HTTP 200\)/);
    for (const sys of [missing, garbled]) {
      assert.equal(sys.requests.length, 1);
      assert.deepEqual(sys.slept, []);
    }
    // A token GitHub refuses is dropped for one more ask with none, the read being public (#546).
    assert.deepEqual(refused.requests.map((request) => request.token), ['bad', undefined]);
    assert.deepEqual(refused.slept, []);
  });

  it('says at once that a rate limit ran out, with its reset, rather than waiting seconds for it (#546)', async () => {
    const limited = new FakeSys().route('GET', '/users/ExampleBot', {
      status: 403,
      json: { message: 'API rate limit exceeded' },
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1795337721' },
    });
    await assert.rejects(account(limited, 'ExampleBot'), {
      message: `GitHub did not answer who account "ExampleBot" is: GitHub's limit for requests with no token, 60 an hour from this address, has run out until 08:55 UTC (HTTP 403)`,
    });
    assert.equal(limited.requests.length, 1);
    assert.deepEqual(limited.slept, []);
  });

  it('names a rate limit only for a 403 or 429 with none left, and its reset only when GitHub gives one', () => {
    const none = { 'x-ratelimit-remaining': '0' };
    assert.equal(rateLimited({ status: 403, json: null, headers: none }, undefined), "GitHub's limit for requests with no token, 60 an hour from this address, has run out (HTTP 403)");
    assert.equal(rateLimited({ status: 429, json: null, headers: { ...none, 'x-ratelimit-reset': 'soon' } }, 'tok'), "GitHub's rate limit for the token has run out (HTTP 429)");
    assert.equal(rateLimited({ status: 403, json: null, headers: { 'x-ratelimit-remaining': '1' } }, undefined), undefined);
    assert.equal(rateLimited({ status: 403, json: null }, undefined), undefined);
    assert.equal(rateLimited({ status: 500, json: null, headers: none }, undefined), undefined);
  });

  it("reads a token's login, scopes and end", async () => {
    const sys = new FakeSys().acceptToken(TOKEN, AGENT);
    assert.deepEqual(await tokenInfo(sys, TOKEN), {
      login: AGENT,
      scopes: ['repo', 'workflow', 'read:org', 'project', 'write:ssh_signing_key', 'read:packages'],
      expires: new Date('2027-01-28T12:00:00Z'),
    });
    assert.equal(await tokenInfo(sys, 'bad'), undefined);
  });

  it('reads a fine-grained or never-ending token as having no scopes or no end', async () => {
    const none = { login: AGENT, scopes: undefined, expires: undefined };
    const sys = new FakeSys().acceptToken(TOKEN, AGENT, {});
    assert.deepEqual(await tokenInfo(sys, TOKEN), none);
    sys.acceptToken('ghp_odd', AGENT, { 'github-authentication-token-expiration': 'soon' });
    assert.deepEqual(await tokenInfo(sys, 'ghp_odd'), none);
  });


  describe('checkToken', () => {
    const info = {
      login: AGENT,
      scopes: CLASSIC['x-oauth-scopes'].split(', '),
      expires: new Date('2027-01-28T12:00:00Z'),
    };
    const notClassic = 'it is not a classic token, which niyam needs (see its docs/decisions.md)';
    for (const [name, token, given, problem] of [
      ['wider scopes that include the needed ones', TOKEN, { ...info, scopes: ['repo', 'workflow', 'admin:org', 'project', 'admin:ssh_signing_key', 'write:packages'] }, undefined],
      ['a login differing only in case', TOKEN, { ...info, login: 'examplebot' }, undefined],
      ['a refused token', TOKEN, undefined, 'GitHub refuses the token (expired or revoked?)'],
      ["someone else's token", TOKEN, { ...info, login: 'example-owner' }, 'the token acts as example-owner, not ExampleBot'],
      ['a fine-grained token', 'github_pat_x', { ...info, scopes: undefined }, notClassic],
      ['a token GitHub reports no scopes for', TOKEN, { ...info, scopes: undefined }, notClassic],
      ['missing scopes', TOKEN, { ...info, scopes: ['repo', 'read:project'] }, 'the token lacks the scopes workflow, read:org, project, write:ssh_signing_key, read:packages'],
      ['a scope missing beside read:packages', TOKEN, { ...info, scopes: ['repo', 'workflow', 'read:org', 'project', 'read:packages'] }, 'the token lacks the scopes write:ssh_signing_key'],
      ['a token without read:packages', TOKEN, { ...info, scopes: NO_PACKAGES['x-oauth-scopes'].split(', ') }, undefined],
      ['a token that never expires', TOKEN, { ...info, expires: undefined }, 'the token never expires; create one with an expiry (90 days recommended)'],
    ] as const) {
      it(`judges ${name}`, () => {
        assert.equal(checkToken(token, given, AGENT, NOW).problem, problem);
      });
    }

    it('counts whole days left on a good token', () => {
      assert.deepEqual(checkToken(TOKEN, info, AGENT, NOW), { problem: undefined, days: 90, packages: true });
      assert.deepEqual(checkToken(TOKEN, { ...info, expires: new Date('2026-10-31T11:00:00Z') }, AGENT, NOW), { problem: undefined, days: 0, packages: true });
    });

    it('says whether a good token installs private packages, by read:packages or the wider write:packages (#795)', () => {
      const older = NO_PACKAGES['x-oauth-scopes'].split(', ');
      for (const [scopes, packages] of [
        [older, false],
        [[...older, 'read:packages'], true],
        [[...older, 'write:packages'], true],
        // GitHub lists delete:packages on its own: it installs nothing.
        [[...older, 'delete:packages'], false],
      ] as const) {
        assert.deepEqual(checkToken(TOKEN, { ...info, scopes }, AGENT, NOW), { problem: undefined, days: 90, packages }, scopes.join(', '));
      }
    });
  });

  it('lists signing keys without comments', async () => {
    const sys = new FakeSys().route('GET', '/users/ExampleBot/ssh_signing_keys', {
      status: 200,
      json: [{ key: 'ssh-ed25519 AAAA x' }, { id: 1 }, null],
    });
    assert.deepEqual(await signingKeys(sys, AGENT), ['ssh-ed25519 AAAA']);
    await assert.rejects(signingKeys(new FakeSys(), 'Nobody'), /cannot list Nobody's signing keys \(HTTP 404\)/);
    const own = new FakeSys().route('GET', '/user/ssh_signing_keys', { status: 200, json: [{ key: 'ssh-ed25519 BBBB y' }] });
    assert.deepEqual(await signingKeys(own, AGENT, TOKEN), ['ssh-ed25519 BBBB']);
    assert.equal(own.requests.at(-1)?.token, TOKEN);
  });

  it('names what is wrong with a key pair', () => {
    const sys = new FakeSys();
    assert.equal(keyPairProblem(sys, KEY), `${KEY} is missing`);
    sys.files.set(KEY, 'garbage');
    assert.equal(keyPairProblem(sys, KEY), `${KEY} is not a usable private key`);
    sys.files.set(KEY, PRIVATE_KEY);
    assert.equal(keyPairProblem(sys, KEY), `${KEY}.pub is missing`);
    sys.files.set(`${KEY}.pub`, 'ssh-ed25519 other');
    assert.equal(keyPairProblem(sys, KEY), `${KEY}.pub does not match ${KEY}`);
    sys.files.set(`${KEY}.pub`, PUBLIC_KEY);
    assert.equal(keyPairProblem(sys, KEY), undefined);
  });

  it('compares logins ignoring case', () => {
    assert.equal(sameLogin('examplebot', AGENT), true);
    assert.equal(sameLogin('Other', AGENT), false);
    assert.equal(sameLogin(undefined, AGENT), false);
  });

  it('reduces a key line to type and body', () => {
    assert.equal(keyBody('  ssh-ed25519 AAAA comment here\n'), 'ssh-ed25519 AAAA');
    assert.equal(keyBody('ssh-ed25519  AAAA\tcomment'), 'ssh-ed25519 AAAA', 'any run of spaces');
  });
});

describe('every edge of the settings, the scripts and the GitHub reads (#616)', () => {
  const refuses = (raw: string, message: RegExp): void => {
    const sys = new FakeSys();
    sys.files.set(`${ROOT}/.github/niyam.json`, raw);
    assert.throws(() => loadSettings(sys, ROOT), message, raw);
  };

  it('takes a one-letter login and the first issue, and refuses a file that holds no object', () => {
    assert.deepEqual(loadSettings(withSettings({ owner: 'a', agent: 'b', approvals: 1 }), ROOT), { owners: ['a'], agents: ['b'], approvals: 1 });
    assert.equal(isLogin('a'), true);
    assert.equal(isLogin('-a'), false);
    for (const raw of ['7', '"me"', 'true', '[]']) refuses(raw, /^Error: \.github\/niyam\.json: "owner" must be a GitHub login or a non-empty list of them$/);
  });

  it('refuses pinned keys of any other shape, one bad entry beside a good one, and a key not at the start', () => {
    const pins = /"cloudSigningKeys" must map each agent's login to a list of OpenSSH public keys/;
    for (const value of ['7', 'true', '{"bot":[["ssh-ed25519 AAAA"]]}', '{"bot":["ssh-ed25519 AAAA"],"a b":[]}', '{"bot":["x ssh-ed25519 AAAA"]}', '{"bot":["xssh-ed25519 AAAA"]}']) {
      refuses(`{"owner":"me","agent":"bot","cloudSigningKeys":${value}}`, pins);
    }
  });

  it("reads a GitHub remote's owner and name, trimmed, and nothing from any other host", () => {
    assert.equal(githubSlug(' https://github.com/example-org/example-app.git\n'), 'example-org/example-app');
    assert.equal(githubSlug('https://gitlab.com/example-org/example-app.git'), undefined);
  });

  it('finds each agent set up once, past folders that are no agent and a session file that names none', () => {
    const sys = new FakeSys();
    const dir = `${HOME}/.config/niyam`;
    const script = sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT));
    sys.files.set(`${dir}/examplebot/session.sh`, script);
    sys.files.set(`${dir}/ExampleBot/session.sh`, script);
    sys.files.set(`${dir}/junk/session.sh`, '# nothing\n');
    sys.files.set(launcherPath(HOME), launcherScript(NODE, CLI));
    assert.deepEqual(agentsSetUp(sys), [AGENT]);
    assert.deepEqual(NOT_AGENTS, ['bin', 'sessions', 'locked']);
  });

  it('asks git for the toplevel from the working directory, and origin from the toplevel', () => {
    const sys = new FakeSys();
    sys.cwd = `${ROOT}/sub`;
    assert.equal(agentFrom(sys, undefined), AGENT);
    assert.deepEqual(sys.calls[0], { command: 'git', args: ['rev-parse', '--show-toplevel'], cwd: `${ROOT}/sub` });
    const repo = new FakeSys();
    repo.cwd = `${ROOT}/sub`;
    repoAt(repo);
    assert.deepEqual(repo.calls, [
      { command: 'git', args: ['rev-parse', '--show-toplevel'], cwd: `${ROOT}/sub` },
      { command: 'git', args: ['remote', 'get-url', 'origin'], cwd: ROOT },
    ]);
    // Outside a repository, a settings file at the filesystem's root is not read.
    const outside = new FakeSys();
    outside.inRepo = false;
    outside.files.set('/.github/niyam.json', JSON.stringify({ owner: 'example-owner', agent: AGENT }));
    assert.throws(() => agentFrom(outside, undefined), /name the agent account after the command, or run it in a repo/);
  });

  it('locks a shell out of GitHub, and leaves the owner nothing to bring back', () => {
    assert.deepEqual([BASE_ENV.GIT_CONFIG_PARAMETERS, BASE_ENV.GIT_ASKPASS, BASE_ENV.SSH_ASKPASS, BASE_ENV.GIT_TERMINAL_PROMPT], ['', '', '', '0']);
    const lines = lockScript(HOME).split('\n');
    assert.deepEqual(lines.slice(1, 6), [
      'export GH_TOKEN=niyam-no-agent-token',
      'unset GITHUB_TOKEN GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_ASKPASS SSH_ASKPASS',
      `export GH_CONFIG_DIR='${HOME}/.config/niyam/locked/gh'`,
      "export GIT_TERMINAL_PROMPT='0'",
      `export GIT_SSH_COMMAND=${quote(NO_SSH)}`,
    ]);
    assert.equal(lines.at(-1), '');
    assert.match(lines.at(-2) ?? '', /^export GIT_CONFIG_VALUE_\d+=/);
  });

  it('writes the launcher with the node it names, running the CLI script or the command given', () => {
    const head = `#!/bin/sh\n# Written by niyam machine: the CLI for hooks, with the node that ran machine, so they need no node on PATH.\nPATH='/opt/node/bin':"$PATH"\nexport PATH\n`;
    assert.equal(launcherScript('/opt/node/bin/node', '/c/cli.js'), `${head}exec '/opt/node/bin/node' '/c/cli.js' "$@"\n`);
    assert.equal(launcherScript('/opt/node/bin/node', '/c/cli.js', '/p/niyam'), `${head}exec '/p/niyam' "$@"\n`);
  });

  it('keeps a session record to one plain id', () => {
    assert.equal(sessionRecord(HOME, 'a'.repeat(128)), `${HOME}/.config/niyam/sessions/${'a'.repeat(128)}.json`);
    for (const id of ['a'.repeat(129), 'ok/../x', '']) assert.equal(sessionRecord(HOME, id), undefined, id);
  });

  it('reads no id from a session file without one, or with one not at the start of a line', () => {
    assert.equal(sessionNames("export NIYAM_AGENT='ExampleBot'\n"), undefined);
    assert.equal(sessionNames("export NIYAM_AGENT='ExampleBot'\n# export GIT_AUTHOR_EMAIL='42+ExampleBot@users.noreply.github.com'\n"), undefined);
  });

  it("counts an older session file as older by any of the store's older reads, and none for a store with none", () => {
    const now = pathsFor(HOME, AGENT);
    const two = { ...KEYCHAIN, olderReadCommands: (agent: string) => ['other-read', ...(KEYCHAIN.olderReadCommands?.(agent) ?? [])] };
    assert.equal(sessionFileIs(SESSION_0610, AGENT, AGENT_ID, now, two), 'older');
    const { olderReadCommands: _older, ...plain } = KEYCHAIN;
    assert.equal(sessionFileIs(SESSION_0610, AGENT, AGENT_ID, now, plain), undefined);
  });

  it("reads the agent's token from this machine's store, and none where there is no store", () => {
    const sys = new FakeSys().setToken(AGENT, TOKEN);
    assert.equal(readToken(sys, AGENT), TOKEN);
    sys.platform = 'plan9';
    assert.equal(readToken(sys, AGENT), undefined);
  });

  it('names a reset only when it is a whole positive time', () => {
    for (const reset of ['1.5', '0', '-5']) {
      assert.equal(rateLimited({ status: 403, json: null, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } }, 'tok'), "GitHub's rate limit for the token has run out (HTTP 403)", reset);
    }
  });

  it('asks a public read once with no token, and again with none in the time the first left', async () => {
    const unauth = new FakeSys().route('GET', '/users/x', { status: 401, json: null });
    assert.deepEqual(await publicRead(unauth, `${API}/users/x`, undefined), { answer: { status: 401, json: null }, token: undefined });
    assert.equal(unauth.requests.length, 1);
    let clock = NOW.getTime();
    const slow = new FakeSys().route('GET', '/users/x', () => {
      clock += 400;
      return { status: 401, json: null };
    });
    slow.now = () => new Date(clock);
    assert.deepEqual(await publicRead(slow, `${API}/users/x`, 'tok', { timeoutMs: 1000 }), { answer: { status: 401, json: null }, token: undefined });
    assert.deepEqual(slow.requests.map((request) => [request.token, request.timeoutMs]), [['tok', 1000], [undefined, 600]]);
    const spent = new FakeSys().route('GET', '/users/x', () => {
      clock += 400;
      return { status: 401, json: null };
    });
    spent.now = () => new Date(clock);
    assert.deepEqual(await publicRead(spent, `${API}/users/x`, 'tok', { timeoutMs: 400 }), { answer: { status: 401, json: null }, token: 'tok' });
    assert.equal(spent.requests.length, 1);
  });

  it('asks again on a 500, and says GitHub did not answer for anything but a 200 naming the account', async () => {
    const answers = [{ status: 500, json: null }, { status: 200, json: { id: AGENT_ID, login: AGENT } }];
    const failing = new FakeSys().route('GET', '/users/ExampleBot', () => answers.shift() ?? { status: 500, json: null });
    assert.deepEqual(await account(failing, 'ExampleBot'), { id: AGENT_ID, login: AGENT });
    for (const [status, json] of [[201, { id: AGENT_ID, login: AGENT }], [200, null], [200, { id: AGENT_ID }]] as const) {
      const sys = new FakeSys().route('GET', '/users/ExampleBot', { status, json });
      await assert.rejects(account(sys, 'ExampleBot'), { message: `GitHub did not answer who account "ExampleBot" is (HTTP ${status})` }, JSON.stringify(json));
    }
  });

  it("reads no token from anything but a 200 naming its login, and an empty scope list as none", async () => {
    for (const [status, json] of [[401, { login: AGENT }], [200, {}]] as const) {
      assert.equal(await tokenInfo(new FakeSys().route('GET', '/user', { status, json }), TOKEN), undefined, String(status));
    }
    const empty = new FakeSys().acceptToken(TOKEN, AGENT, { 'x-oauth-scopes': '' });
    assert.deepEqual(await tokenInfo(empty, TOKEN), { login: AGENT, scopes: [], expires: undefined });
  });

  it('takes write:org for read:org, and no token but a classic one', () => {
    const info = { login: AGENT, scopes: ['repo', 'workflow', 'write:org', 'project', 'write:ssh_signing_key', 'read:packages'], expires: new Date('2027-01-28T12:00:00Z') };
    assert.deepEqual(checkToken(TOKEN, info, AGENT, NOW), { problem: undefined, days: 90, packages: true });
    assert.equal(checkToken('gho_x', info, AGENT, NOW).problem, 'it is not a classic token, which niyam needs (see its docs/decisions.md)');
  });

  it("refuses signing keys GitHub lists badly or not at all, and derives a key's public half from the key", async () => {
    for (const [status, json] of [[200, {}], [500, []]] as const) {
      const sys = new FakeSys().route('GET', '/users/ExampleBot/ssh_signing_keys', { status, json });
      await assert.rejects(signingKeys(sys, AGENT), { message: `cannot list ExampleBot's signing keys (HTTP ${status})` });
    }
    const sys = new FakeSys();
    sys.files.set(KEY, PRIVATE_KEY);
    sys.files.set(`${KEY}.pub`, PUBLIC_KEY);
    assert.equal(keyPairProblem(sys, KEY), undefined);
    assert.deepEqual(sys.calls, [{ command: 'ssh-keygen', args: ['-y', '-f', KEY] }]);
  });
});
