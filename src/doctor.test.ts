import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NO_TOKEN, launcherPath, launcherScript, noreplyEmail, pathsFor, sessionScript } from './agent.ts';
import { FROM_SETUP, PROXY_TOKEN, cloudRepoScript } from './cloud.ts';
import { doctor, leftoverFindings } from './doctor.ts';
import { KEYCHAIN, type TokenStore } from './token-store.ts';
import { ISSUE_TYPES, RERUN } from './issue-types.ts';
import { declinedPath, movedPath, ownerFixes } from './lockout.ts';
import { CLOUD_SETUP_PATH, GUARD_CALLER_PATH, WORKFLOW_PATH } from './onboard-pull.ts';
import { guardCaller } from './guard-caller.ts';
import { ARTIFACT_RULES, AUTO_FIX_RULES, HOOK_COMMAND, OLDER_GUARD_COMMANDS, workflow } from './onboard.ts';
import { AGENT, AGENT_ID, CLASSIC, FakeSys, HOME, KEY, NOW, NO_PACKAGES, ROOT, TOKEN, capture } from './fake.test.ts';
import { packageVersion } from './version.ts';
import { SESSION_0610, SESSION_069 } from './older-texts.test.ts';

const SESSION = `${HOME}/.config/niyam/examplebot/session.sh`;
const LAUNCHER = launcherPath(HOME);

/** `sys` with the shared Guard's caller, which onboard writes where work rules are on, as with no `features` listed (#810). */
function onboarded(sys: FakeSys): FakeSys {
  sys.files.set(`/repo/${GUARD_CALLER_PATH}`, guardCaller('main', '0.7.3'));
  return sys;
}

/** What doctor says of that caller in a repository with no niyam.yml to pin it. */
const CALLER_OK = `✓  ${GUARD_CALLER_PATH} calls the shared Guard at v0.7.3, as onboard writes it`;

function healthy(): FakeSys {
  const sys = onboarded(new FakeSys().ready());
  sys.files.set(SESSION, sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT)));
  return sys;
}

async function check(sys: FakeSys, named?: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const { io, out, err } = capture();
  return { code: await doctor(sys, io, named), out, err };
}

/** The lines of one check: what doctor printed that starts with `mark`. */
function marked(out: string[], mark: string): string[] {
  return out.filter((line) => line.startsWith(`${mark}  `));
}

/** A SessionStart hook whose gh is `set -- gh`, then `set -- "$agent" as-agent … -- gh` where niyam is, run as `"$@"`, as athya_mono's `sarathi-install.sh`; `extra` adds a line. */
function setGhHook(sys: FakeSys, extra = ''): void {
  const script = `#!/bin/bash\nagent="$HOME/.config/niyam/bin/niyam"\nset -- gh\nif [ -x "$agent" ]; then\n  set -- "$agent" as-agent --session "$session" -- gh\nfi\n"$@" api repos/o/r/releases/tags/v1\n${extra}`;
  sys.files.set(`${ROOT}/.claude/hooks/install.sh`, script);
  const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/install.sh' }] }] };
  sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ hooks, permissions: { allow: [...AUTO_FIX_RULES, ...ARTIFACT_RULES] } }));
}
const SET_GH_WARNING =
  '▲  .claude/settings.json SessionStart hook .claude/hooks/install.sh reaches GitHub outside as-agent, so gets 401 → run its gh or git via niyam as-agent --session <session_id> -- (exit 77 when not the agent)';

describe('doctor', () => {
  it('refuses a platform with no token store, naming macOS', async () => {
    assert.deepEqual(await check(Object.assign(healthy(), { platform: 'win32' })), {
      code: 1,
      out: [],
      err: ["doctor: niyam supports macOS only, where the keychain holds the agent's token; this machine runs win32"],
    });
  });

  it('refuses Linux that is not a Claude cloud session', async () => {
    for (const remote of [undefined, 'false', '1']) {
      const sys = Object.assign(healthy(), { platform: 'linux' });
      sys.env = { ...sys.env, CLAUDE_CODE_REMOTE: remote };
      assert.deepEqual(await check(sys), {
        code: 1,
        out: [],
        err: ["doctor: niyam supports macOS only, where the keychain holds the agent's token; this machine runs linux"],
      });
    }
  });

  it('passes when the machine is set up, its checks grouped', async () => {
    assert.deepEqual(await check(healthy()), {
      code: 0,
      out: [
        '◆  niyam doctor   ExampleBot',
        '│',
        '◇  This Mac',
        '✓  signing key ~/.ssh/examplebot_signing',
        '✓  session file',
        '✓  launcher',
        `✓  niyam ${packageVersion()}, the newest release`,
        '│',
        '◇  GitHub — as ExampleBot',
        '✓  token, ends in 90 days',
        '✓  signing key registered',
        '✓  issue types in example-org: the work model’s alone, and every open issue here has one',
        '│',
        '◇  This repo',
        CALLER_OK,
        '│',
        '└  All good',
      ],
      err: [],
    });
  });

  it('works with no terminal, uncoloured', async () => {
    const sys = healthy();
    sys.tty = false;
    sys.env = { ...sys.env, TERM: 'xterm-256color' };
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.ok(!out.some((line) => line.includes('\u001b[')));
    sys.tty = true;
    assert.ok((await check(sys)).out.some((line) => line.includes('\u001b[')), 'coloured on a terminal');
  });

  it('groups client hooks that reach GitHub outside as-agent under This repo, and still passes', async () => {
    const sys = healthy();
    sys.files.set('/repo/.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'gh pr view' }] }] }, permissions: { allow: [...AUTO_FIX_RULES, ...ARTIFACT_RULES] } }));
    const { code, out, err } = await check(sys);
    assert.deepEqual({ code, err }, { code: 0, err: [] });
    assert.deepEqual(out.slice(-6), [
      '│',
      '◇  This repo',
      '▲  .claude/settings.json Stop hook "gh pr view" reaches GitHub outside as-agent, so gets 401 → run its gh or git via niyam as-agent --session <session_id> -- (exit 77 when not the agent)',
      CALLER_OK,
      '│',
      '└  1 to fix',
    ]);
  });

  it('does not warn of a hook that sets its gh to as-agent and runs "$@", but still warns of a plain gh beside it', async () => {
    const routed = healthy();
    setGhHook(routed);
    const { code, out } = await check(routed);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), [], out.join('\n'));
    const plain = healthy();
    setGhHook(plain, 'gh api repos/o/r/releases\n');
    assert.deepEqual(marked((await check(plain)).out, '▲'), [SET_GH_WARNING]);
  });

  it('warns of a hook in both settings.json and sarathi.json for one event, which runs twice (P-66)', async () => {
    const sys = healthy();
    const entry = (command: string) => ({ hooks: [{ type: 'command', command }] });
    sys.files.set(
      `${ROOT}/.claude/settings.json`,
      JSON.stringify({
        hooks: {
          SessionStart: [entry('sarathi hook SessionStart'), entry(HOOK_COMMAND)],
          PreToolUse: [entry('sarathi hook PreToolUse'), entry(OLDER_GUARD_COMMANDS[0] as string)],
          Stop: [entry('"$CLAUDE_PROJECT_DIR"/.claude/hooks/sarathi.sh Stop'), entry('echo done'), entry('echo done')],
          // sarathi does not run this event here, so its handler there never runs.
          Notification: [entry('echo note')],
        },
        permissions: { allow: [...AUTO_FIX_RULES, ...ARTIFACT_RULES] },
      }),
    );
    sys.files.set(
      `${ROOT}/.claude/sarathi.json`,
      JSON.stringify({ hooks: { SessionStart: [{ command: HOOK_COMMAND, timeout: 600 }], PreToolUse: [{ matcher: 'Bash', command: OLDER_GUARD_COMMANDS[0] }], Stop: [{ command: 'echo done' }], Notification: [{ command: 'echo note' }] } }),
    );
    const { code, out } = await check(sys);
    assert.equal(code, 0, 'still passes');
    assert.deepEqual(marked(out, '▲'), [
      "▲  niyam's SessionStart hook is in both .claude/settings.json and .claude/sarathi.json for SessionStart, so it runs twice → niyam onboard again",
      "▲  niyam's guard hook is in both .claude/settings.json and .claude/sarathi.json for PreToolUse, so it runs twice → niyam onboard again",
      '▲  the Stop hook "echo done" is in both .claude/settings.json and .claude/sarathi.json for Stop, so it runs twice → take it out of .claude/settings.json; sarathi runs it',
    ]);
    // The same command under another event, or a handler alone, runs once.
    sys.files.set(`${ROOT}/.claude/sarathi.json`, JSON.stringify({ hooks: { Stop: [{ command: HOOK_COMMAND }], Notification: [{ command: 'echo done' }] } }));
    assert.equal((await check(sys)).out.at(-1), '└  All good');
    // A command past 60 characters is cut to its first 57; one of 60 is named whole.
    const long = `echo ${'x'.repeat(56)}`;
    const sixty = `echo ${'y'.repeat(55)}`;
    sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ hooks: { Stop: [entry('sarathi hook Stop'), entry(long), entry(sixty)] }, permissions: { allow: [...AUTO_FIX_RULES, ...ARTIFACT_RULES] } }));
    sys.files.set(`${ROOT}/.claude/sarathi.json`, JSON.stringify({ hooks: { Stop: [{ command: long }, { command: sixty }] } }));
    assert.deepEqual(marked((await check(sys)).out, '▲'), [
      `▲  the Stop hook "echo ${'x'.repeat(52)}..." is in both .claude/settings.json and .claude/sarathi.json for Stop, so it runs twice → take it out of .claude/settings.json; sarathi runs it`,
      `▲  the Stop hook "${sixty}" is in both .claude/settings.json and .claude/sarathi.json for Stop, so it runs twice → take it out of .claude/settings.json; sarathi runs it`,
    ]);
  });

  it("names the Auto-fix rules the repo's Claude Code settings lack, and still passes", async () => {
    const sys = healthy();
    const settings = (allow: string[]): void => {
      sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ permissions: { allow: [...allow, ...ARTIFACT_RULES] } }));
    };
    settings(['Bash(pnpm test)']);
    const fresh = await check(sys);
    assert.deepEqual({ code: fresh.code, err: fresh.err }, { code: 0, err: [] });
    assert.deepEqual(fresh.out.slice(-6), [
      '│',
      '◇  This repo',
      `▲  .claude/settings.json does not allow ${AUTO_FIX_RULES.join(', ')}, so agent sessions cannot turn Auto-fix on → niyam onboard again`,
      CALLER_OK,
      '│',
      '└  1 to fix',
    ]);
    settings(['mcp__ccd_pr__get_status']);
    assert.deepEqual(marked((await check(sys)).out, '▲'), [
      '▲  .claude/settings.json does not allow mcp__ccd_pr__bind_pr, mcp__ccd_pr__set_monitor, so agent sessions cannot turn Auto-fix on → niyam onboard again',
    ]);
    settings([...AUTO_FIX_RULES]);
    assert.equal((await check(sys)).out.at(-1), '└  All good');
    settings(['mcp__ccd_pr__*']);
    assert.equal((await check(sys)).out.at(-1), '└  All good', 'the whole server allowed');
  });

  it("names the artifact rules the repo's Claude Code settings lack, and still passes", async () => {
    const sys = healthy();
    const settings = (allow: string[]): void => {
      sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ permissions: { allow: [...AUTO_FIX_RULES, ...allow] } }));
    };
    settings(['Bash(pnpm test)']);
    const fresh = await check(sys);
    assert.deepEqual({ code: fresh.code, err: fresh.err }, { code: 0, err: [] });
    assert.deepEqual(fresh.out.slice(-6), [
      '│',
      '◇  This repo',
      `▲  .claude/settings.json does not allow ${ARTIFACT_RULES.join(', ')}, so agent sessions cannot publish the page an ask to the owner links → niyam onboard again`,
      CALLER_OK,
      '│',
      '└  1 to fix',
    ]);
    settings(['mcp__claude-artifacts__publish_version', 'mcp__claude-artifacts__edit_version']);
    assert.deepEqual(marked((await check(sys)).out, '▲'), [
      '▲  .claude/settings.json does not allow mcp__claude-artifacts__publish_files, so agent sessions cannot publish the page an ask to the owner links → niyam onboard again',
    ]);
    settings([...ARTIFACT_RULES]);
    assert.equal((await check(sys)).out.at(-1), '└  All good');
    for (const server of ['mcp__claude-artifacts', 'mcp__claude-artifacts__*']) {
      settings([server]);
      assert.equal((await check(sys)).out.at(-1), '└  All good', server);
    }
    settings(['mcp__claude-artifacts_*']);
    assert.equal((await check(sys)).out.at(-1), '└  1 to fix', 'a near miss is not the whole server');
  });

  it('says a rule group the settings deny is denied on purpose, not missing, and still all good', async () => {
    const sys = healthy();
    const settings = (allow: string[], deny: unknown): void => {
      sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ permissions: { allow, deny } }));
    };
    for (const server of ['mcp__claude-artifacts', 'mcp__claude-artifacts__*']) {
      settings([...AUTO_FIX_RULES], ['Artifact', server]);
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(out.slice(-6), [
        '│',
        '◇  This repo',
        `✓  .claude/settings.json denies Artifact, ${server} on purpose, so agent sessions do not publish pages`,
        CALLER_OK,
        '│',
        '└  All good',
      ]);
    }
    // The built-in Artifact tool alone, which keeps the server out of the session: on purpose, all good.
    settings([...AUTO_FIX_RULES], ['Artifact']);
    const builtIn = await check(sys);
    assert.equal(builtIn.code, 0);
    assert.deepEqual(marked(builtIn.out, '▲'), []);
    assert.deepEqual(builtIn.out.filter((line) => line.includes(' denies ')), ['✓  .claude/settings.json denies Artifact on purpose, so agent sessions do not publish pages']);
    assert.equal(builtIn.out.at(-1), '└  All good');
    // Artifact with a specifier, or another built-in, denies nothing.
    for (const near of ['Artifact(*)', 'ArtifactData']) {
      settings([...AUTO_FIX_RULES], [near]);
      const kept = (await check(sys)).out;
      assert.deepEqual(marked(kept, '▲'), [
        `▲  .claude/settings.json does not allow ${ARTIFACT_RULES.join(', ')}, so agent sessions cannot publish the page an ask to the owner links → niyam onboard again`,
      ], near);
      assert.deepEqual(kept.filter((line) => line.includes(' denies ')), [], near);
    }
    // One tool denied: the others still missing are to fix.
    settings([...AUTO_FIX_RULES], ['mcp__claude-artifacts__edit_version']);
    const partly = (await check(sys)).out;
    assert.deepEqual(marked(partly, '▲'), [
      '▲  .claude/settings.json does not allow mcp__claude-artifacts__publish_version, mcp__claude-artifacts__publish_files, so agent sessions cannot publish the page an ask to the owner links → niyam onboard again',
    ]);
    assert.ok(partly.includes('✓  .claude/settings.json denies mcp__claude-artifacts__edit_version on purpose, so agent sessions do not use mcp__claude-artifacts__edit_version'), partly.join('\n'));
    settings([...AUTO_FIX_RULES, 'mcp__claude-artifacts__publish_version'], ['mcp__claude-artifacts__edit_version', 'mcp__claude-artifacts__publish_files']);
    const two = (await check(sys)).out;
    assert.ok(
      two.includes('✓  .claude/settings.json denies mcp__claude-artifacts__edit_version, mcp__claude-artifacts__publish_files on purpose, so agent sessions do not use mcp__claude-artifacts__publish_files, mcp__claude-artifacts__edit_version'),
      two.join('\n'),
    );
    // Every MCP tool denied: both groups on purpose, all good.
    settings([], ['mcp__*']);
    const every = await check(sys);
    assert.deepEqual(marked(every.out, '✓').filter((line) => line.includes(' denies ')), [
      '✓  .claude/settings.json denies mcp__* on purpose, so agent sessions do not turn Auto-fix on',
      '✓  .claude/settings.json denies mcp__* on purpose, so agent sessions do not publish pages',
    ]);
    assert.equal(every.out.at(-1), '└  All good');
    // The Auto-fix rules alike, and a near miss or a deny that is not a list denies nothing.
    settings([...ARTIFACT_RULES], ['mcp__ccd_pr__*']);
    const autoFix = await check(sys);
    assert.ok(autoFix.out.includes('✓  .claude/settings.json denies mcp__ccd_pr__* on purpose, so agent sessions do not turn Auto-fix on'), autoFix.out.join('\n'));
    assert.equal(autoFix.out.at(-1), '└  All good');
    for (const deny of [['mcp__ccd_pr_*'], 'mcp__ccd_pr']) {
      settings([...ARTIFACT_RULES], deny);
      const near = (await check(sys)).out;
      assert.deepEqual(marked(near, '▲'), [
        `▲  .claude/settings.json does not allow ${AUTO_FIX_RULES.join(', ')}, so agent sessions cannot turn Auto-fix on → niyam onboard again`,
      ], JSON.stringify(deny));
      assert.deepEqual(near.filter((line) => line.includes(' denies ')), [], JSON.stringify(deny));
    }
  });

  it('says nothing about Auto-fix rules where the repo is not onboarded or its settings do not parse', async () => {
    const sys = healthy();
    sys.files.set(`${ROOT}/.claude/settings.json`, '{ not json');
    assert.equal((await check(sys)).out.at(-1), '└  All good');
    sys.files.set(`${ROOT}/.claude/settings.json`, '{}');
    sys.files.delete(`${ROOT}/.github/niyam.json`);
    assert.ok(!(await check(sys, AGENT)).out.some((line) => line.includes('Auto-fix') || line.includes('publish the page')));
    const outside = healthy();
    outside.files.set(`${ROOT}/.claude/settings.json`, '{}');
    outside.inRepo = false;
    assert.ok(!(await check(outside, AGENT)).out.some((line) => line.includes('Auto-fix') || line.includes('publish the page')));
  });

  it('gives the owner steps while the desktop app started before gh moved to the agent, and still passes', async () => {
    const sys = healthy();
    sys.files.set(movedPath(HOME, AGENT), JSON.stringify({ at: NOW.toISOString(), logins: ['example-owner'] }));
    sys.appStarted = new Date(NOW.getTime() - 3_600_000);
    const stale = await check(sys);
    assert.equal(stale.code, 0);
    assert.deepEqual(marked(stale.out, '▲'), ownerFixes(['example-owner']).map((fix) => `▲  ${fix.text} → ${fix.fix}`));
    assert.equal(stale.out.at(-1), '└  2 to fix');
    sys.appStarted = new Date(NOW.getTime() + 60_000);
    assert.deepEqual(marked((await check(sys)).out, '▲'), [], 'restarted since');
  });

  it("says nothing about a CODEOWNERS naming the owner: the owner keeps reviewing agent pull requests", async () => {
    const sys = healthy();
    sys.files.set('/repo/.github/CODEOWNERS', '* @example-owner\n');
    const { code, out } = await check(sys);
    assert.deepEqual({ code, last: out.at(-1) }, { code: 0, last: '└  All good' });
  });

  it('refuses a machine never set up, each problem with its fix', async () => {
    const { code, out, err } = await check(onboarded(new FakeSys()));
    assert.deepEqual({ code, err }, { code: 1, err: [] });
    assert.deepEqual(out, [
      '◆  niyam doctor   ExampleBot',
      '│',
      '◇  This Mac',
      '✗  ~/.ssh/examplebot_signing is missing → niyam machine',
      '✗  session file missing → niyam machine',
      '✗  launcher missing, so hooks need node on PATH → niyam machine',
      `✓  niyam ${packageVersion()}, the newest release`,
      '│',
      '◇  GitHub — as ExampleBot',
      "✗  no token in this Mac's keychain → niyam machine",
      '✗  signing key not registered → niyam machine',
      '│',
      '◇  This repo',
      CALLER_OK,
      '│',
      '└  5 to fix',
    ]);
  });

  it('refuses a token GitHub rejects', async () => {
    const sys = healthy();
    sys.setToken(AGENT, 'revoked');
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.deepEqual(marked(out, '✗'), ['✗  token: GitHub refuses the token (expired or revoked?) → niyam machine']);
  });

  it("refuses a token that is someone else's", async () => {
    const sys = healthy();
    sys.setToken(AGENT, 'ghp_owners');
    sys.acceptToken('ghp_owners', 'example-owner');
    assert.deepEqual(marked((await check(sys)).out, '✗'), ['✗  token: the token acts as example-owner, not ExampleBot → niyam machine']);
  });

  it('refuses a fine-grained token', async () => {
    const sys = healthy();
    sys.setToken(AGENT, 'github_pat_x');
    sys.acceptToken('github_pat_x', AGENT, {});
    assert.deepEqual(marked((await check(sys)).out, '✗'), [
      '✗  token: it is not a classic token, which niyam needs (see its docs/decisions.md) → niyam machine',
    ]);
  });

  it('warns about a token near its end, and still passes', async () => {
    const sys = healthy();
    sys.acceptToken(TOKEN, AGENT, { ...CLASSIC, 'github-authentication-token-expiration': '2026-11-10 12:00:00 UTC' });
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), ['▲  token ends in 11 days → niyam machine']);
    assert.equal(out.at(-1), '└  1 to fix');
  });

  it('warns about a token without read:packages, naming what fails and the fix, and still passes (#795)', async () => {
    const sys = healthy();
    sys.acceptToken(TOKEN, AGENT, NO_PACKAGES);
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), [
      '▲  token lacks read:packages, so it cannot install private packages from GitHub Packages → signed in as ExampleBot, tick it on the token at https://github.com/settings/tokens and press Update token',
    ]);
    assert.equal(out.at(-1), '└  1 to fix');
    sys.acceptToken(TOKEN, AGENT, { ...NO_PACKAGES, 'github-authentication-token-expiration': '2026-11-10 12:00:00 UTC' });
    assert.deepEqual(marked((await check(sys)).out, '▲'), ['▲  token ends in 11 days → niyam machine'], 'near its end, the new token has the scope');
  });

  it('warns at 14 days, not at 15', async () => {
    for (const [ends, mark] of [['2026-11-13 12:00:00 UTC', '▲'], ['2026-11-14 12:00:00 UTC', '✓']] as const) {
      const sys = healthy();
      sys.acceptToken(TOKEN, AGENT, { ...CLASSIC, 'github-authentication-token-expiration': ends });
      assert.ok((await check(sys)).out.some((line) => line.startsWith(`${mark}  token`)), ends);
    }
  });

  it("uses GitHub's spelling of a login typed in another case", async () => {
    for (const typed of ['examplebot', 'EXAMPLEBOT']) assert.equal((await check(healthy(), typed)).code, 0, typed);
  });

  it("warns about the owner's credentials an agent session could reach, and still passes", async () => {
    const sys = healthy();
    sys.ghAccounts = ['example-owner'];
    sys.gitPassword = true;
    sys.files.set(`${HOME}/.ssh/id_ed25519`, 'open:key');
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), [
      '▲  gh is signed in as example-owner → niyam machine',
      '▲  a saved git password for github.com → niyam machine',
      '▲  ~/.ssh/id_ed25519 has no passphrase → ssh-keygen -p -f ~/.ssh/id_ed25519',
    ]);
    assert.equal(out.at(-1), '└  3 to fix');
  });

  it('warns about an owner-step folder left behind, saying when it holds a token, and still passes', async () => {
    const sys = healthy();
    sys.execOverride = (call) => (call.command === 'getconf' ? { code: 0, stdout: '/var/folders/xy/T/\n', stderr: '' } : undefined);
    sys.files.set('/var/folders/xy/T/niyam-owner-step-ab/hosts.yml', 'github.com:\n    oauth_token: gho_left\n');
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), [
      '▲  an owner-step folder left behind holds a GitHub token: /var/folders/xy/T/niyam-owner-step-ab → with no owner-step running, rm -rf /var/folders/xy/T/niyam-owner-step-ab, then revoke the GitHub CLI token at https://github.com/settings/applications',
    ]);
    assert.ok(!out.join('\n').includes('gho_left'));
  });

  it('reports a declined lockout as chosen, and warns about an account signed in since', async () => {
    const sys = healthy();
    sys.ghAccounts = ['example-owner', 'new-owner'];
    sys.gitPassword = true;
    sys.files.set(declinedPath(HOME, AGENT), JSON.stringify({ ghLogins: ['example-owner'], gitPassword: true }));
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.ok(out.includes('✓  gh stays signed in as example-owner, as you chose'));
    assert.ok(out.includes('✓  the saved git password for github.com stays, as you chose'));
    assert.deepEqual(marked(out, '▲'), ['▲  gh is signed in as new-owner → niyam machine']);
  });

  it('checks a named agent outside any repository', async () => {
    const sys = healthy();
    sys.inRepo = false;
    sys.files.delete('/repo/.github/niyam.json');
    assert.equal((await check(sys, AGENT)).code, 0);
  });

  it('refuses a key GitHub does not list', async () => {
    const sys = healthy();
    sys.route('GET', '/users/ExampleBot/ssh_signing_keys', { status: 200, json: [{ key: 'ssh-ed25519 other' }] });
    const { code, out } = await check(sys);
    assert.deepEqual({ code, broken: marked(out, '✗') }, { code: 1, broken: ['✗  signing key not registered → niyam machine'] });
  });

  it('refuses a key pair whose halves do not match, to be moved aside', async () => {
    const sys = healthy();
    sys.files.set(`${KEY}.pub`, 'ssh-ed25519 other');
    assert.deepEqual(marked((await check(sys)).out, '✗'), [
      '✗  ~/.ssh/examplebot_signing.pub does not match ~/.ssh/examplebot_signing → move it aside, then niyam machine',
      '✗  signing key not registered → niyam machine',
    ]);
  });

  it('names a launcher whose node is gone', async () => {
    const sys = healthy();
    sys.execOverride = (call) => (call.command === LAUNCHER ? { code: 127, stdout: '', stderr: '/gone/bin/node: not found\n' } : undefined);
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.deepEqual(marked(out, '✗'), ['✗  launcher does not run (/gone/bin/node: not found); its node removed? → niyam machine']);
    assert.equal(sys.calls.find((c) => c.command === LAUNCHER)?.env?.PATH, '/usr/bin:/bin', 'runs it without the PATH of this shell');
  });

  it('refuses a launcher that still runs process-rules, the command before niyam, with machine as the fix (P-57)', async () => {
    const sys = healthy();
    sys.files.set(LAUNCHER, launcherScript('/opt/node/bin/node', '/x/dist/cli.js', '/home/u/Library/pnpm/bin/process-rules'));
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.deepEqual(marked(out, '✗'), ['✗  launcher runs process-rules, the command before niyam, which no release installs, so hooks may find no CLI → niyam machine']);
    sys.files.set(LAUNCHER, launcherScript('/opt/node/bin/node', '/x/dist/cli.js', '/home/u/Library/pnpm/bin/niyam'));
    assert.deepEqual(marked((await check(sys)).out, '✗'), []);
    // Only a whole line that runs process-rules is that launcher.
    for (const line of [`# exec '/x/process-rules' "$@"`, `exec '/x/process-rules' "$@" --more`]) {
      sys.files.set(LAUNCHER, `#!/bin/sh\n${line}\n`);
      assert.ok((await check(sys)).out.includes('✓  launcher'), line);
    }
    assert.deepEqual(sys.calls.find((call) => call.command === LAUNCHER)?.args, ['--version']);
  });

  it('takes the launcher alone, and refuses when it is missing', async () => {
    const sys = healthy();
    assert.ok((await check(sys)).out.includes('✓  launcher'));
    sys.files.delete(LAUNCHER);
    assert.deepEqual(marked((await check(sys)).out, '✗'), ['✗  launcher missing, so hooks need node on PATH → niyam machine']);
  });

  it('names a launcher that fails without saying why', async () => {
    const sys = healthy();
    sys.execOverride = (call) => (call.command === LAUNCHER ? { code: 3, stdout: '', stderr: '' } : undefined);
    assert.deepEqual(marked((await check(sys)).out, '✗'), ['✗  launcher does not run (exit 3); its node removed? → niyam machine']);
  });

  it('accepts a token whose login differs only in case', async () => {
    const sys = healthy();
    sys.acceptToken(TOKEN, 'examplebot');
    assert.equal((await check(sys)).code, 0);
  });

  it('names each check GitHub could not answer, and still runs the rest', async () => {
    const sys = healthy();
    sys.http = () => Promise.reject(new Error('rate limited'));
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.deepEqual(marked(out, '✓'), ['✓  signing key ~/.ssh/examplebot_signing', '✓  launcher', CALLER_OK]);
    assert.deepEqual(marked(out, '✗'), [
      '✗  session file: cannot ask GitHub (rate limited) → niyam doctor again',
      '✗  token: cannot ask GitHub (rate limited) → niyam doctor again',
      '✗  signing key: cannot ask GitHub (rate limited) → niyam doctor again',
      '✗  issue types: cannot ask GitHub (rate limited) → niyam doctor again',
    ]);
  });

  describe('issue types', () => {
    const typed = (sys: FakeSys, types: { name: string; is_enabled: boolean }[]): FakeSys =>
      sys.route('GET', '/orgs/example-org/issue-types?per_page=100&page=1', { status: 200, json: types.map((type, index) => ({ id: index + 1, description: null, color: null, ...type })) });
    const MODEL = ISSUE_TYPES.map((type) => ({ name: type.name, is_enabled: true }));

    it('warns about types outside the work model and the issues here holding one, and still passes', async () => {
      const sys = typed(healthy(), [...MODEL, { name: 'Task', is_enabled: true }, { name: 'Bug', is_enabled: true }, { name: 'Feature', is_enabled: false }]);
      sys.route('GET', '/repos/example-org/example-app/issues?type=Task&state=all&per_page=100&page=1', {
        status: 200,
        json: [
          { number: 9, url: 'https://api.github.com/repos/example-org/example-app/issues/9', type: { name: 'Task' } },
          { number: 10, url: 'https://api.github.com/repos/example-org/example-app/pull/10', type: null, pull_request: {} },
        ],
      });
      sys.route('GET', '/repos/example-org/example-app/issues?type=Bug&state=all&per_page=100&page=1', { status: 200, json: [] });
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), [`▲  example-org has issue types outside the work model: Task, Bug; 1 issue here holds one (#9 Task) → ${RERUN}`]);
    });

    it('warns about open issues here with no type, but the Approvals issue the settings name', async () => {
      const sys = typed(healthy(), MODEL);
      sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity', 'board', 'work-rules'], approvals: 3 }));
      const row = (number: number) => ({ number, url: `https://api.github.com/repos/example-org/example-app/issues/${number}`, type: null });
      sys.route('GET', '/repos/example-org/example-app/issues?type=none&state=open&per_page=100&page=1', { status: 200, json: [row(3), row(4), row(5)] });
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), [`▲  2 open issues here have no type (#4, #5) → ${RERUN}`]);
      sys.route('GET', '/repos/example-org/example-app/issues?type=none&state=open&per_page=100&page=1', { status: 200, json: [row(3), row(4)] });
      assert.deepEqual(marked((await check(sys)).out, '▲'), [`▲  1 open issue here has no type (#4) → ${RERUN}`]);
    });

    it("warns about a work model type the organisation lacks or disabled", async () => {
      const sys = typed(healthy(), MODEL.map((type) => (type.name === 'Slice' ? { ...type, is_enabled: false } : type)).filter((type) => type.name !== 'Brief'));
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), [`▲  example-org lacks the work model's Slice, Brief → ${RERUN}`]);
    });

    it('checks nothing for a personal repository, settings without the board, or outside a clone', async () => {
      const personal = healthy();
      personal.ownerType = 'User';
      const off = healthy();
      off.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity', 'work-rules'] }));
      const outside = healthy();
      outside.inRepo = false;
      for (const sys of [personal, off, outside]) {
        const { code, out } = await check(sys, sys === outside ? AGENT : undefined);
        assert.equal(code, 0);
        assert.ok(!out.some((line) => line.includes('issue types')), out.join('\n'));
        assert.ok(!sys.requests.some((request) => request.url.includes('/issue-types')));
      }
    });
  });

  describe('board app secrets (P-70)', () => {
    const listed = (sys: FakeSys, own: string[], org: string[], status = 200): FakeSys => {
      sys.route('GET', '/repos/example-org/example-app/actions/secrets?per_page=100&page=1', { status, json: { total_count: own.length, secrets: own.map((name) => ({ name })) } });
      return sys.route('GET', '/repos/example-org/example-app/actions/organization-secrets?per_page=100&page=1', { status: 200, json: { total_count: org.length, secrets: org.map((name) => ({ name })) } });
    };

    it('says the secrets are there, counting the organisation’s', async () => {
      const { code, out } = await check(listed(healthy(), ['NIYAM_BOARD_APP_KEY'], ['NIYAM_BOARD_APP_ID']));
      assert.equal(code, 0);
      assert.ok(marked(out, '✓').includes('✓  board app secrets'), out.join('\n'));
    });

    it('warns about a missing one, and still passes', async () => {
      const { code, out } = await check(listed(healthy(), ['FIGMA_TOKEN'], ['NIYAM_BOARD_APP_ID']));
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), [`▲  no NIYAM_BOARD_APP_KEY secret, so a slice moves to In Progress only from a desktop push → niyam onboard again at your own terminal, which sets up the board app`]);
    });

    it('says nothing where GitHub will not list them, for a personal repository, or with the board off', async () => {
      const refused = listed(healthy(), [], [], 403);
      const personal = listed(healthy(), [], []);
      personal.ownerType = 'User';
      const off = listed(healthy(), [], []);
      off.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity', 'work-rules'] }));
      for (const sys of [refused, personal, off]) {
        const { code, out } = await check(sys);
        assert.equal(code, 0);
        assert.ok(!out.some((line) => line.includes('board app')), out.join('\n'));
      }
    });

    it('names every missing one', async () => {
      const { out } = await check(listed(healthy(), [], []));
      assert.deepEqual(marked(out, '▲'), [`▲  no NIYAM_BOARD_APP_ID or NIYAM_BOARD_APP_KEY secret, so a slice moves to In Progress only from a desktop push → niyam onboard again at your own terminal, which sets up the board app`]);
    });

    it('asks nothing without a token, or where the settings fail their checks', async () => {
      const tokenless = listed(healthy(), [], []);
      tokenless.keychain.delete(`niyam/${AGENT}`);
      const invalid = listed(healthy(), [], []);
      invalid.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, approvals: 'one' }));
      for (const sys of [tokenless, invalid]) {
        const { out } = await check(sys, AGENT);
        assert.ok(!out.some((line) => line.includes('board app') || line.includes('issue types')), out.join('\n'));
        assert.ok(!sys.requests.some((request) => request.url.includes('/actions/')));
      }
    });

    it('warns, never fails, when GitHub cannot be asked', async () => {
      const sys = healthy();
      const http = sys.http.bind(sys);
      sys.http = (url, options) => (url.includes('/actions/') ? Promise.reject(new Error('rate limited')) : http(url, options));
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), ['▲  board app secrets: cannot ask GitHub (rate limited) → niyam doctor again']);
    });
  });

  describe("merged pull requests' branches (#557)", () => {
    const repo = (sys: FakeSys, on: unknown, status = 200): FakeSys =>
      sys.route('GET', '/repos/example-org/example-app', { status, json: { owner: { login: 'example-org', type: 'Organization' }, delete_branch_on_merge: on } });

    it('says GitHub deletes them', async () => {
      const { code, out } = await check(repo(healthy(), true));
      assert.equal(code, 0);
      assert.ok(marked(out, '✓').includes('✓  merged pull requests’ branches are deleted'), out.join('\n'));
    });

    it("fails where GitHub keeps them, naming the owner and the settings page's full address", async () => {
      const { code, out } = await check(repo(healthy(), false));
      assert.equal(code, 1);
      assert.deepEqual(marked(out, '✗'), [
        '✗  example-org/example-app keeps a merged pull request’s branch: "Automatically delete head branches" is off → example-owner ticks it under General at https://github.com/example-org/example-app/settings',
      ]);
    });

    it('says nothing where GitHub does not say, or outside an onboarded clone', async () => {
      const unsaid = repo(healthy(), undefined);
      const refused = repo(healthy(), false, 403);
      const bare = repo(healthy(), false);
      bare.files.delete(`${ROOT}/.github/niyam.json`);
      const empty = healthy().route('GET', '/repos/example-org/example-app', { status: 200, json: null });
      for (const [sys, named] of [[unsaid], [refused], [bare, AGENT], [empty]] as const) assert.ok(!(await check(sys, named)).out.some((line) => line.includes('branch')), 'nothing about branches');
    });

    it('asks nothing without a token, or for an origin that is not on GitHub', async () => {
      const tokenless = repo(healthy(), false);
      tokenless.keychain.delete(`niyam/${AGENT}`);
      const elsewhere = repo(healthy(), false);
      elsewhere.origin = 'https://example.invalid/example-org/example-app.git';
      for (const sys of [tokenless, elsewhere]) {
        const { out } = await check(sys);
        assert.ok(!out.some((line) => line.includes('branch')), out.join('\n'));
        assert.ok(!sys.requests.some((request) => /\/repos\/[^/]+(?:\/[^/]+)?$/.test(new URL(request.url).pathname)), sys.requests.map((request) => request.url).join('\n'));
      }
    });

    it('warns, never fails, when GitHub cannot be asked', async () => {
      const sys = healthy();
      const http = sys.http.bind(sys);
      sys.http = (url, options) => (url.endsWith('/repos/example-org/example-app') ? Promise.reject(new Error('rate limited')) : http(url, options));
      const { code, out } = await check(sys);
      assert.equal(code, 0, out.join('\n'));
      assert.ok(marked(out, '▲').includes('▲  merged branches: cannot ask GitHub (rate limited) → niyam doctor again'), out.join('\n'));
    });

    it('reads the repository the session works in, wherever doctor runs from', async () => {
      const sys = repo(healthy(), false);
      sys.env = { ...sys.env, CLAUDE_PROJECT_DIR: ROOT };
      sys.cwd = '/elsewhere';
      assert.ok(marked((await check(sys, AGENT)).out, '✗').some((line) => line.includes('Automatically delete head branches')));
      const origins = sys.calls.filter((call) => call.command === 'git' && (call.args[0] === 'remote' || call.args.includes('origin')));
      assert.ok(origins.length > 0, 'asks git for the origin');
      assert.deepEqual(origins.map((call) => [call.args.join(' '), call.cwd]), origins.map(() => ['remote get-url origin', ROOT]), 'there');
    });
  });

  it('reports a thrown non-error from GitHub', async () => {
    const sys = healthy();
    sys.http = () => Promise.reject('down');
    assert.ok((await check(sys)).out.includes('✗  token: cannot ask GitHub (down) → niyam doctor again'));
  });

  it("warns of 0.6.10's session file, which still works (P-57)", async () => {
    const sys = healthy();
    sys.files.set(SESSION, SESSION_0610);
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), ['▲  session file from an older release; it still works → niyam machine']);
  });

  it('refuses a stale session file', async () => {
    const sys = healthy();
    sys.files.set(SESSION, 'old');
    assert.deepEqual(marked((await check(sys)).out, '✗'), ['✗  session file out of date → niyam machine']);
  });

  describe('what is left from before niyam, which nothing reads (P-57)', () => {
    const OLD_DIR = `${HOME}/.config/process-rules`;

    it('warns of the folder before P-55, launcher and all, with machine as the fix, and still passes', async () => {
      const sys = healthy();
      sys.files.set(`${OLD_DIR}/bin/process-rules`, launcherScript('/opt/node/bin/node', '/x/dist/cli.js', '/home/u/Library/pnpm/bin/process-rules'));
      sys.files.set(`${OLD_DIR}/examplebot/session.sh`, SESSION_069);
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), ["▲  ~/.config/process-rules, niyam's folder before P-55, is still here; nothing reads it → niyam machine"]);
      assert.ok(out.includes('✓  session file') && out.includes('✓  launcher'), out.join('\n'));
      assert.ok(!sys.calls.some((call) => call.command.includes('process-rules')), 'the old launcher is not run');
    });

    it('refuses a session file only in the old folder as missing', async () => {
      const sys = healthy();
      sys.files.delete(SESSION);
      sys.files.set(`${OLD_DIR}/examplebot/session.sh`, SESSION_069);
      assert.deepEqual(marked((await check(sys)).out, '✗'), ['✗  session file missing → niyam machine']);
    });

    it('warns of the keychain entry before niyam: machine deletes one holding the same token, the owner one holding another', async () => {
      const sys = healthy();
      sys.keychain.set(`process-rules/${AGENT}`, TOKEN);
      const same = await check(sys);
      assert.equal(same.code, 0);
      assert.deepEqual(marked(same.out, '▲'), ["▲  service process-rules, account ExampleBot, from before niyam, is still in this Mac's keychain; nothing reads it → niyam machine"]);
      sys.keychain.set(`process-rules/${AGENT}`, 'ghp_other');
      assert.deepEqual(marked((await check(sys)).out, '▲'), [
        "▲  service process-rules, account ExampleBot, from before niyam, is still in this Mac's keychain, and it holds another token than service niyam, account ExampleBot → once nothing needs it, /usr/bin/security delete-generic-password -s process-rules -a ExampleBot",
      ]);
    });

    it('names a leftover the store does not name, and its delete, in general terms', () => {
      const store: TokenStore = {
        where: 'a test store',
        item: (agent) => `the ${agent} item`,
        read: () => TOKEN,
        store: () => false,
        readCommand: () => 'true',
        leftover: () => 'ghp_other',
      };
      assert.deepEqual(leftoverFindings(healthy(), store, AGENT), [
        { mark: '▲', text: 'the old keychain entry, from before niyam, is still in a test store, and it holds another token than the ExampleBot item', fix: 'once nothing needs it, delete it' },
      ]);
    });

    it('reads no token from the old entry: with niyam holding none, the token is missing', async () => {
      const sys = healthy();
      sys.keychain.delete(`niyam/${AGENT}`);
      sys.keychain.set(`process-rules/${AGENT}`, TOKEN);
      const { code, out } = await check(sys);
      assert.equal(code, 1);
      assert.ok(out.includes("✗  no token in this Mac's keychain → niyam machine"), out.join('\n'));
      assert.ok(out.some((line) => line.includes('holds no token to check it against')), out.join('\n'));
    });
  });
});

describe('doctor in a Claude cloud session', () => {
  const v = packageVersion();
  const WORKFLOW = `${ROOT}/${WORKFLOW_PATH}`;
  const CLOUD_FILE = `${ROOT}/${CLOUD_SETUP_PATH}`;
  const CALLER = `${ROOT}/${GUARD_CALLER_PATH}`;

  /** The repo's workflow and the shared Guard's caller, both pinning `version`, as onboard writes them. */
  function pinAt(sys: FakeSys, version: string): void {
    sys.files.set(WORKFLOW, workflow('main', version, false));
    sys.files.set(CALLER, guardCaller('main', version));
  }

  /**
   * A cloud session session-start gave the agent's identity, in a clone whose
   * workflow and Guard caller pin this CLI and whose cloud setup file installs it, set up by
   * the Setup snippet: no keychain, GitHub reached through the proxy as `login`.
   * Its environment holds the agent's cloud signing key, which session-start
   * used, so the agent authors and signs its commits.
   */
  function cloud(login: string | null = AGENT): FakeSys {
    const sys = new FakeSys();
    sys.platform = 'linux';
    sys.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: PROXY_TOKEN, NIYAM_AGENT: AGENT, GIT_AUTHOR_NAME: AGENT, GIT_AUTHOR_EMAIL: noreplyEmail(AGENT_ID, AGENT) };
    pinAt(sys, v);
    sys.files.set(CLOUD_FILE, cloudRepoScript(v, 'ab'.repeat(32)));
    // The mark the install leaves, naming the file the Setup snippet ran.
    sys.files.set(FROM_SETUP, `/home/user/example-app/${CLOUD_SETUP_PATH}\n`);
    if (login) sys.acceptToken(PROXY_TOKEN, login);
    return sys;
  }

  it("checks that GitHub deletes merged pull requests' branches, through the proxy (#557)", async () => {
    const sys = cloud();
    sys.route('GET', '/repos/example-org/example-app', { status: 200, json: { owner: { login: 'example-org', type: 'Organization' }, delete_branch_on_merge: false } });
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.ok(marked(out, '✗').some((line) => line.includes('https://github.com/example-org/example-app/settings')), out.join('\n'));
    assert.ok(sys.requests.some((request) => request.url.endsWith('/repos/example-org/example-app') && request.token === PROXY_TOKEN));
  });

  it('passes when the environment is set up, its checks grouped as on a Mac', async () => {
    const sys = cloud();
    assert.deepEqual(await check(sys), {
      code: 0,
      out: [
        '◆  niyam doctor   ExampleBot',
        '│',
        '◇  This cloud session',
        `✓  ${CLOUD_SETUP_PATH} installs ${v}, as ${WORKFLOW_PATH} pins`,
        `✓  niyam ${v} runs here`,
        `✓  the Setup script runs ${CLOUD_SETUP_PATH}`,
        '│',
        '◇  GitHub — as ExampleBot',
        "✓  the proxy acts as ExampleBot, an agent the repo's settings name",
        "✓  session-start gave this session ExampleBot's identity",
        "✓  this session's commits are ExampleBot's, signed with NIYAM_SIGNING_KEY",
        '│',
        '◇  This repo',
        `✓  ${GUARD_CALLER_PATH} calls the shared Guard at v${v}, as ${WORKFLOW_PATH} pins`,
        '│',
        '└  All good',
      ],
      err: [],
    });
    assert.equal(sys.requests.at(-1)?.token, PROXY_TOKEN, 'asks through the proxy');
    assert.ok(!sys.calls.some((call) => call.command.endsWith('security')), 'no keychain');
  });

  it("warns, and still passes, when the session's commits are Claude's, naming cloud-key or the session's line", async () => {
    const unkeyed = cloud();
    delete unkeyed.env.GIT_AUTHOR_NAME;
    delete unkeyed.env.GIT_AUTHOR_EMAIL;
    const none = await check(unkeyed);
    assert.equal(none.code, 0);
    assert.deepEqual(marked(none.out, '▲'), [
      "▲  this session's commits are Claude's: the cloud environment's variables have no NIYAM_SIGNING_KEY → niyam cloud-key ExampleBot on your Mac, then paste it into the environment's variables",
    ]);
    // session-start unsets the key's variable once it uses it: still set, it could not.
    const unused = cloud();
    unused.env = { ...unused.env, GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'noreply@anthropic.com', NIYAM_SIGNING_KEY: 'a2V5' };
    const { code, out } = await check(unused);
    assert.equal(code, 0, 'a warning only');
    assert.deepEqual(marked(out, '▲'), [
      "▲  NIYAM_SIGNING_KEY is set, but session-start could not use it, so this session's commits are Claude's → a new session; its first niyam line says why",
    ]);
    assert.ok(unused.calls.every((call) => call.command !== 'apt-get' && call.command !== 'ssh-keygen'), 'signing needs no ssh-keygen, so doctor looks for none');
    const other = cloud();
    other.env = { ...other.env, GIT_AUTHOR_EMAIL: noreplyEmail(7, 'OtherBot') };
    assert.match(marked((await check(other)).out, '▲')[0] ?? '', /commits are Claude's/, "another account's address is not the agent's");
  });

  it('says to run onboard again when the cloud setup file and the pin disagree', async () => {
    const sys = cloud();
    pinAt(sys, '0.0.1');
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.deepEqual(marked(out, '✗'), [`✗  ${CLOUD_SETUP_PATH} installs ${v}, but ${WORKFLOW_PATH} pins v0.0.1 → niyam onboard again`]);
  });

  it('says to run onboard again when the repo has no cloud setup file, or one onboard did not write', async () => {
    for (const file of [undefined, '#!/bin/bash\necho mine\n']) {
      const sys = cloud();
      if (file === undefined) sys.files.delete(CLOUD_FILE);
      else sys.files.set(CLOUD_FILE, file);
      const { code, out } = await check(sys);
      assert.equal(code, 1);
      assert.deepEqual(marked(out, '✗'), [
        `✗  ${CLOUD_SETUP_PATH} missing, or not the file onboard writes, so a session without niyam cannot install it → niyam onboard again`,
      ]);
      assert.ok(out.includes(`✓  niyam ${v} runs here`), 'still checked against the pin');
    }
  });

  it('warns when the workflow pins no one version, and still passes', async () => {
    for (const pins of [undefined, workflow('main', v, false).replace(`niyam-ref: v${v}`, 'niyam-ref: v0.0.2')]) {
      const sys = cloud();
      if (pins === undefined) sys.files.delete(WORKFLOW);
      else sys.files.set(WORKFLOW, pins);
      const { code, out } = await check(sys);
      assert.equal(code, 0);
      assert.deepEqual(marked(out, '▲'), [
        `▲  ${WORKFLOW_PATH} is missing or pins no one version, so ${CLOUD_SETUP_PATH} is not checked against it → niyam onboard again`,
        // With no workflow, the caller is not checked at all.
        ...(pins === undefined ? [] : [`▲  ${WORKFLOW_PATH} pins no one version, so ${GUARD_CALLER_PATH} is not checked against it → niyam onboard again`]),
      ]);
    }
  });

  it('warns when this session runs another release than the repo installs, and still passes', async () => {
    const sys = cloud();
    pinAt(sys, '0.0.1');
    sys.files.set(CLOUD_FILE, cloudRepoScript('0.0.1', 'ab'.repeat(32)));
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), [`▲  this session runs niyam ${v}, not the 0.0.1 ${CLOUD_SETUP_PATH} installs → bash ${CLOUD_SETUP_PATH}, or a new session`]);
    assert.ok(!sys.calls.some((call) => call.command === 'bash'), 'only reads: installs nothing');
  });

  it('warns about a release the workflow pins that no cloud setup file installs', async () => {
    const sys = cloud();
    sys.files.delete(CLOUD_FILE);
    pinAt(sys, '0.0.1');
    assert.deepEqual(marked((await check(sys)).out, '▲'), [
      `▲  this session runs niyam ${v}, not the v0.0.1 ${WORKFLOW_PATH} pins → niyam onboard again, then a new session`,
    ]);
  });

  it('asks for no paste when the Setup script did not run the repo file, since the SessionStart hook installs niyam (P-60)', async () => {
    const sys = cloud();
    sys.files.delete(FROM_SETUP);
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), []);
    assert.ok(
      out.includes(`✓  the SessionStart hook installs niyam from ${CLOUD_SETUP_PATH} when a session has none; the Setup script does not run it, which only makes sessions start slower`),
      out.join('\n'),
    );
    assert.ok(!out.join('\n').includes('paste'), 'no paste asked for');
  });

  it('reads no workflow, cloud setup file or Setup mark under their names before P-56 (P-57)', async () => {
    const sys = cloud();
    sys.files.delete(WORKFLOW);
    sys.files.delete(CLOUD_FILE);
    sys.files.delete(FROM_SETUP);
    sys.files.set(`${ROOT}/.github/workflows/process-rules.yml`, workflow('main', v, false));
    sys.files.set(`${ROOT}/.github/process-rules/cloud-setup.sh`, cloudRepoScript(v, 'ab'.repeat(32)));
    sys.files.set('/opt/process-rules/from-setup', '');
    const { code, out } = await check(sys);
    assert.equal(code, 1, out.join('\n'));
    assert.ok(out.includes(`✗  ${CLOUD_SETUP_PATH} missing, or not the file onboard writes, so a session without niyam cannot install it → niyam onboard again`), out.join('\n'));
    assert.ok(out.some((line) => line.startsWith('✓  the SessionStart hook installs niyam')), 'the old mark is not the Setup script running the repo file');
    assert.ok(!out.some((line) => line.includes('this session runs niyam')), 'no release to run against');
  });

  it('names the cloud setup file the Setup snippet ran, as its mark records it, or none where the mark names neither (P-56)', async () => {
    for (const [marks, said] of [
      [{ [FROM_SETUP]: '/home/user/example-app/.github/process-rules/cloud-setup.sh\n' }, "the repo's cloud setup file"],
      [{ [FROM_SETUP]: '/root/example-app/.github/niyam/cloud-setup.sh\n' }, '.github/niyam/cloud-setup.sh'],
      [{ [FROM_SETUP]: '' }, "the repo's cloud setup file"],
      [{ [FROM_SETUP]: 'bash\n' }, "the repo's cloud setup file"],
    ] as const) {
      const sys = cloud();
      sys.files.delete(FROM_SETUP);
      for (const [path, text] of Object.entries(marks)) sys.files.set(path, text);
      const { out } = await check(sys);
      assert.ok(out.includes(`✓  the Setup script runs ${said}`), `${JSON.stringify(marks)}\n${out.join('\n')}`);
    }
    // A mark that cannot be read names no file either.
    const unreadable = cloud();
    const read = unreadable.read.bind(unreadable);
    unreadable.read = (path) => {
      if (path === FROM_SETUP) throw new Error('unreadable');
      return read(path);
    };
    assert.ok((await check(unreadable)).out.includes("✓  the Setup script runs the repo's cloud setup file"));
  });

  it('refuses a proxy that acts as an account not among the agents', async () => {
    const sys = cloud('example-owner');
    sys.env.NIYAM_AGENT = undefined;
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.equal(out[0], '◆  niyam doctor   example-owner');
    assert.ok(out.includes('◇  GitHub — as example-owner'));
    assert.deepEqual(marked(out, '✗'), [
      "✗  the proxy acts as example-owner, not ExampleBot → connect claude.ai's GitHub as ExampleBot",
      '✗  session-start did not give this session the agent identity, so gh and git stay locked out → a new session; its first niyam line says why',
    ]);
  });

  it('accepts a login that differs only in case, and the agent named', async () => {
    const sys = cloud('examplebot');
    assert.equal((await check(sys)).code, 0);
    assert.equal((await check(cloud(), AGENT)).code, 0, 'the agent named');
    assert.equal((await check(cloud(), 'OtherBot')).code, 1, 'checked against the agent named');
  });

  it("refuses an identity session-start gave of an account the settings do not name, though the proxy acts as it", async () => {
    const sys = cloud('OtherBot');
    sys.env.NIYAM_AGENT = 'OtherBot';
    assert.ok(marked((await check(sys)).out, '✗').includes('✗  session-start did not give this session the agent identity, so gh and git stay locked out → a new session; its first niyam line says why'));
  });

  it('gives no identity where session-start gave none and neither GitHub nor the settings name an account', async () => {
    const sys = cloud(null);
    sys.inRepo = false;
    sys.env.NIYAM_AGENT = undefined;
    const { out } = await check(sys);
    assert.ok(out.includes('✗  session-start did not give this session the agent identity, so gh and git stay locked out → a new session; its first niyam line says why'), out.join('\n'));
    assert.ok(!out.some((line) => line.includes('commits')), 'no account whose commits to check');
  });

  it("checks the commits of the account the proxy acts as, where session-start gave none", async () => {
    const sys = cloud();
    sys.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: NO_TOKEN };
    sys.acceptToken(PROXY_TOKEN, AGENT);
    assert.ok((await check(sys)).out.includes("▲  this session's commits are Claude's: the cloud environment's variables have no NIYAM_SIGNING_KEY → niyam cloud-key ExampleBot on your Mac, then paste it into the environment's variables"));
  });

  it("takes the commits as the agent's only with the agent's name and its numbered noreply address", async () => {
    const cases: [Record<string, string | undefined>, string][] = [
      [{ GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: noreplyEmail(AGENT_ID, AGENT) }, 'another name'],
      [{ GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: noreplyEmail(AGENT_ID, AGENT) }, 'no name'],
      [{ GIT_AUTHOR_NAME: AGENT, GIT_AUTHOR_EMAIL: `x${noreplyEmail(AGENT_ID, AGENT)}` }, 'an address the id does not open'],
      [{ GIT_AUTHOR_NAME: AGENT, GIT_AUTHOR_EMAIL: undefined }, 'no address'],
    ];
    for (const [env, why] of cases) {
      const sys = cloud();
      sys.env = { ...sys.env, ...env };
      assert.match(marked((await check(sys)).out, '▲')[0] ?? '', /commits are Claude's/, why);
    }
  });

  it('names a proxy GitHub could not answer, and still runs the rest', async () => {
    const down = cloud(null);
    const { code, out } = await check(down);
    assert.equal(code, 1);
    assert.equal(out[0], '◆  niyam doctor   ExampleBot');
    assert.deepEqual(marked(out, '✗'), ['✗  GitHub answered HTTP 401 when asked who this session is → niyam doctor again']);
    const thrown = cloud();
    thrown.http = () => Promise.reject(new Error('ECONNRESET'));
    assert.deepEqual(marked((await check(thrown)).out, '✗'), ['✗  GitHub could not be asked who this session is (ECONNRESET) → niyam doctor again']);
  });

  it('refuses a session session-start left locked out, or gave an account the settings do not name', async () => {
    const locked = cloud();
    locked.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: NO_TOKEN };
    locked.acceptToken(PROXY_TOKEN, AGENT);
    const { code, out } = await check(locked);
    assert.equal(code, 1);
    assert.ok(out.includes("✓  the proxy acts as ExampleBot, an agent the repo's settings name"), 'asks with the proxy placeholder, never the lock');
    assert.deepEqual(marked(out, '✗'), [
      '✗  session-start did not give this session the agent identity, so gh and git stay locked out → a new session; its first niyam line says why',
    ]);
    const other = cloud();
    other.env.NIYAM_AGENT = 'OtherBot';
    assert.deepEqual(marked((await check(other)).out, '✗'), [
      '✗  session-start did not give this session the agent identity, so gh and git stay locked out → a new session; its first niyam line says why',
    ]);
  });

  it('takes the identity session-start gave by NIYAM_AGENT alone (P-57)', async () => {
    for (const named of [{ NIYAM_AGENT: AGENT }, { NIYAM_AGENT: AGENT, PROCESS_RULES_AGENT: AGENT }]) {
      const sys = cloud();
      sys.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: PROXY_TOKEN, ...named };
      const { code, out } = await check(sys);
      assert.equal(code, 0, JSON.stringify(named));
      assert.ok(out.includes("✓  session-start gave this session ExampleBot's identity"), JSON.stringify(named));
    }
    const old = cloud();
    old.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: PROXY_TOKEN, PROCESS_RULES_AGENT: AGENT };
    assert.equal((await check(old)).code, 1, 'the name before P-55 alone');
    const other = cloud();
    other.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: PROXY_TOKEN, NIYAM_AGENT: 'OtherBot' };
    assert.equal((await check(other)).code, 1);
  });

  it("asks GitHub with the proxy's placeholder in a session the lock left locked out, never the lock's token", async () => {
    const locked = cloud();
    locked.env = { CLAUDE_CODE_REMOTE: 'true', GH_TOKEN: NO_TOKEN };
    locked.acceptToken(PROXY_TOKEN, AGENT);
    const { code, out } = await check(locked);
    assert.equal(code, 1);
    assert.ok(out.includes("✓  the proxy acts as ExampleBot, an agent the repo's settings name"), out.join('\n'));
  });

  it('refuses an identity session-start gave that is not the account the proxy acts as now', async () => {
    const sys = cloud('SecondBot');
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: [AGENT, 'SecondBot'] }));
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.ok(out.includes("✓  the proxy acts as SecondBot, an agent the repo's settings name"));
    assert.deepEqual(marked(out, '✗'), [
      '✗  session-start did not give this session the agent identity, so gh and git stay locked out → a new session; its first niyam line says why',
    ]);
  });

  it("refuses outside the repo's clone, and still checks the Setup script", async () => {
    const sys = cloud();
    sys.inRepo = false;
    const { code, out } = await check(sys);
    assert.equal(code, 1);
    assert.deepEqual(marked(out, '✗'), [`✗  ${ROOT} is not inside a git repository → niyam doctor in the repo's clone`]);
    assert.ok(out.includes(`✓  the Setup script runs ${CLOUD_SETUP_PATH}`));
    assert.ok(!out.some((line) => line.includes('proxy acts as')), 'no agents to check the account against');
  });

  it('reads a cloud setup file it cannot read as missing', async () => {
    const sys = cloud();
    const read = sys.read.bind(sys);
    sys.read = (path) => {
      if (path === CLOUD_FILE) throw new Error('EACCES');
      return read(path);
    };
    assert.ok((await check(sys)).out.some((line) => line.startsWith(`✗  ${CLOUD_SETUP_PATH} missing`)));
  });

  it('names the session when neither GitHub nor the settings name an account', async () => {
    const sys = cloud(null);
    sys.inRepo = false;
    const { out } = await check(sys);
    assert.equal(out[0], '◆  niyam doctor   this cloud session');
    assert.ok(out.includes('◇  GitHub — as this cloud session'));
  });

  it("refuses a clone with no settings", async () => {
    const sys = cloud();
    sys.files.delete(`${ROOT}/.github/niyam.json`);
    assert.deepEqual(marked((await check(sys)).out, '✗'), [
      `✗  .github/niyam.json not found in ${ROOT}, so the agents are not known → niyam onboard again`,
    ]);
  });

  it('names the Auto-fix and artifact rules the repo lacks, as on a Mac', async () => {
    const sys = cloud();
    sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ permissions: { allow: ['mcp__ccd_pr__bind_pr', 'mcp__ccd_pr__get_status', 'mcp__claude-artifacts__publish_version'] } }));
    assert.deepEqual(marked((await check(sys)).out, '▲'), [
      '▲  .claude/settings.json does not allow mcp__ccd_pr__set_monitor, so agent sessions cannot turn Auto-fix on → niyam onboard again',
      '▲  .claude/settings.json does not allow mcp__claude-artifacts__publish_files, mcp__claude-artifacts__edit_version, so agent sessions cannot publish the page an ask to the owner links → niyam onboard again',
    ]);
  });

  it('says a rule group the settings deny is denied on purpose, as on a Mac', async () => {
    const sys = cloud();
    sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ permissions: { allow: [...AUTO_FIX_RULES], deny: ['mcp__claude-artifacts'] } }));
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(marked(out, '▲'), []);
    assert.ok(out.includes('✓  .claude/settings.json denies mcp__claude-artifacts on purpose, so agent sessions do not publish pages'), out.join('\n'));
  });

  it('groups client hooks that reach GitHub outside as-agent under This repo, as on a Mac', async () => {
    const sys = cloud();
    sys.files.set(`${ROOT}/.claude/settings.json`, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'gh pr view' }] }] }, permissions: { allow: [...AUTO_FIX_RULES, ...ARTIFACT_RULES] } }));
    const { code, out } = await check(sys);
    assert.equal(code, 0);
    assert.deepEqual(out.slice(-6), [
      '│',
      '◇  This repo',
      '▲  .claude/settings.json Stop hook "gh pr view" reaches GitHub outside as-agent, so gets 401 → run its gh or git via niyam as-agent --session <session_id> -- (exit 77 when not the agent)',
      `✓  ${GUARD_CALLER_PATH} calls the shared Guard at v${v}, as ${WORKFLOW_PATH} pins`,
      '│',
      '└  1 to fix',
    ]);
  });

  it('does not warn of a hook that sets its gh to as-agent and runs "$@", but still warns of a plain gh beside it, as on a Mac', async () => {
    const routed = cloud();
    setGhHook(routed);
    assert.deepEqual(marked((await check(routed)).out, '▲'), []);
    const plain = cloud();
    setGhHook(plain, 'gh api repos/o/r/releases\n');
    assert.deepEqual(marked((await check(plain)).out, '▲'), [SET_GH_WARNING]);
  });

  describe("the shared Guard's caller (#470)", () => {
    const fix = ' → niyam onboard again';
    const notOnboards = `✗  ${GUARD_CALLER_PATH} is not the caller onboard writes: another trigger, branch, permission, job, with:, secrets: or steps${fix}`;
    const caller = guardCaller('main', v);

    it('passes a caller as onboard writes it, its comments and layout aside', async () => {
      const sys = cloud();
      sys.files.set(CALLER, `# Our own note.\n${caller.replace('branches: ["main"]', 'branches: [main]').replace('    types: [opened, edited, synchronize, reopened]', '    types:\n      - opened\n      - edited\n      - synchronize\n      - reopened')}`);
      const { code, out } = await check(sys);
      assert.equal(code, 0, out.join('\n'));
      assert.ok(out.includes(`✓  ${GUARD_CALLER_PATH} calls the shared Guard at v${v}, as ${WORKFLOW_PATH} pins`), out.join('\n'));
    });

    it('marks a missing caller, naming onboard', async () => {
      const sys = cloud();
      sys.files.delete(CALLER);
      const { code, out } = await check(sys);
      assert.equal(code, 1);
      assert.deepEqual(marked(out, '✗'), [`✗  ${GUARD_CALLER_PATH} missing, so the shared Guard does not run here${fix}`]);
    });

    it('marks a caller at another release, or on another branch, than the workflow', async () => {
      const older = cloud();
      older.files.set(CALLER, guardCaller('main', '0.0.1'));
      assert.deepEqual(marked((await check(older)).out, '✗'), [`✗  ${GUARD_CALLER_PATH} calls the shared Guard at v0.0.1, but ${WORKFLOW_PATH} pins v${v}${fix}`]);
      const trunk = cloud();
      trunk.files.set(CALLER, guardCaller('trunk', v));
      assert.deepEqual(marked((await check(trunk)).out, '✗'), [`✗  ${GUARD_CALLER_PATH} runs on pull requests to trunk, but ${WORKFLOW_PATH} runs pushes on main${fix}`]);
      // The workflow on the default branch trunk, and the caller with it.
      const moved = cloud();
      moved.files.set(WORKFLOW, workflow('trunk', v, false));
      moved.files.set(CALLER, guardCaller('trunk', v));
      assert.equal((await check(moved)).code, 0);
    });

    it('marks a caller with another trigger, type, branch list, permission, job, input, secret or step than onboard writes', async () => {
      const job = `    uses: veda-hq/niyam/.github/workflows/shared-guard.yml@v${v}\n`;
      for (const text of [
        caller.replace('on:\n', 'on:\n  pull_request:\n'),
        caller.replace('reopened]', 'reopened, closed]'),
        caller.replace('branches: ["main"]', 'branches: ["main", "next"]'),
        caller.replace('    branches: ["main"]\n', ''),
        caller.replace('  issues: read\n\n', '  issues: write\n\n'),
        caller.replace('      issues: read\n', '      issues: read\n      actions: write\n'),
        caller.replace('    name: niyam-guard\n', '    name: Guard\n'),
        caller.replace('  niyam-guard:\n', '  guard:\n'),
        `${caller}  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n`,
        caller.replace(job, `${job}    with:\n      ref: main\n`),
        caller.replace(job, `${job}    secrets: inherit\n`),
        caller.replace(job, `${job}    steps:\n      - run: true\n`),
        caller.replace('veda-hq/niyam/', 'someone/niyam/'),
        caller.replace('shared-guard.yml', 'guard.yml'),
        caller.replace(`@v${v}`, `@${'a'.repeat(40)}`),
        caller.replace(`@v${v}`, '@main'),
      ]) {
        const sys = cloud();
        sys.files.set(CALLER, text);
        const { code, out } = await check(sys);
        assert.equal(code, 1, text);
        assert.deepEqual(marked(out, '✗'), [notOnboards], text);
      }
    });

    it('marks a caller it cannot read, and goes on', async () => {
      const sys = cloud();
      const read = sys.read.bind(sys);
      sys.read = (path) => {
        if (path === CALLER) throw new Error('EACCES');
        return read(path);
      };
      const { code, out } = await check(sys);
      assert.equal(code, 1);
      assert.deepEqual(marked(out, '✗'), [`✗  ${GUARD_CALLER_PATH} not checked: EACCES → make the workflow and its caller readable`]);
    });

    it("marks a niyam-guard.yml onboard did not write, which onboard leaves to the repository", async () => {
      const own = `✗  ${GUARD_CALLER_PATH} is not the caller onboard writes: another trigger, branch, permission, job, with:, secrets: or steps → rename or delete it, then niyam onboard again`;
      for (const text of ['on: [', '', 'on: pull_request\njobs:\n  guard:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n']) {
        const sys = cloud();
        sys.files.set(CALLER, text);
        const { code, out } = await check(sys);
        assert.equal(code, 1, text);
        assert.deepEqual(marked(out, '✗'), [own], text);
      }
    });

    /** The repo's settings, listing `features`. */
    const listing = (...features: string[]): string => JSON.stringify({ owner: 'example-owner', agent: AGENT, features });

    it('misses the caller only where the settings turn work-rules on, and says of one left behind that onboard no longer keeps it (#810)', async () => {
      const on = cloud();
      on.files.set(`${ROOT}/.github/niyam.json`, listing('identity', 'work-rules'));
      assert.ok((await check(on)).out.includes(`✓  ${GUARD_CALLER_PATH} calls the shared Guard at v${v}, as ${WORKFLOW_PATH} pins`));
      on.files.delete(CALLER);
      assert.deepEqual(marked((await check(on)).out, '✗'), [`✗  ${GUARD_CALLER_PATH} missing, so the shared Guard does not run here${fix}`]);
      for (const features of [['identity'], ['identity', 'pr-identity', 'board', 'figma', 'decisions', 'review']]) {
        const off = cloud();
        off.files.set(`${ROOT}/.github/niyam.json`, listing(...features));
        const left = await check(off);
        assert.equal(left.code, 0, left.out.join('\n'));
        assert.deepEqual(marked(left.out, '▲'), [
          `▲  ${GUARD_CALLER_PATH} is here with work-rules off in .github/niyam.json, so onboard does not keep its release → delete it, or niyam onboard --add work-rules`,
        ]);
        off.files.delete(CALLER);
        const { code, out } = await check(off);
        assert.equal(code, 0, out.join('\n'));
        assert.ok(!out.some((line) => line.includes(GUARD_CALLER_PATH)), out.join('\n'));
      }
    });

    it('misses nothing in a repository with identity alone, which has no workflow, no caller and a handler in its own words (#810)', async () => {
      const sys = cloud();
      sys.files.set(`${ROOT}/.github/niyam.json`, listing('identity'));
      sys.files.delete(WORKFLOW);
      sys.files.delete(CALLER);
      const changed = HOOK_COMMAND.replace('run niyam onboard, which writes it.', 'restore that file from main, where git keeps it.');
      sys.files.set(`${ROOT}/.claude/sarathi.json`, JSON.stringify({ hooks: { SessionStart: [{ command: changed, timeout: 600 }] } }));
      const { code, out } = await check(sys);
      assert.equal(code, 0, out.join('\n'));
      assert.ok(out.includes(`✓  ${CLOUD_SETUP_PATH} installs ${v}`), out.join('\n'));
      assert.equal(out.at(-1), '└  All good', out.join('\n'));
      // A workflow left behind pins nothing onboard keeps, so the setup file is not held to it.
      sys.files.set(WORKFLOW, workflow('main', '0.0.1', false));
      assert.equal((await check(sys)).out.at(-1), '└  All good');
      // The setup file is every repository's, so one missing is still said.
      sys.files.delete(CLOUD_FILE);
      assert.equal(marked((await check(sys)).out, '✗').length, 1);
    });

    it("checks the caller's shape alone where the repo has no workflow, and none outside an onboarded repo", async () => {
      const bare = cloud();
      bare.files.delete(WORKFLOW);
      bare.files.set(CALLER, guardCaller('trunk', '0.0.1'));
      assert.ok((await check(bare)).out.includes(`✓  ${GUARD_CALLER_PATH} calls the shared Guard at v0.0.1, as onboard writes it`), 'no niyam.yml to pin its release or branch');
      bare.files.set(CALLER, 'on: push\n');
      assert.ok(marked((await check(bare)).out, '✗').some((line) => line.includes('is not the caller onboard writes')), 'its shape still checked');
      const none = cloud();
      none.files.delete(`${ROOT}/.github/niyam.json`);
      none.files.delete(CALLER);
      assert.ok(!(await check(none)).out.some((line) => line.includes(GUARD_CALLER_PATH)), 'a repo onboard never ran in has no caller to check');
      const unread = cloud();
      unread.files.set(`${ROOT}/.github/niyam.json`, '{');
      // Settings doctor cannot read turn nothing off.
      assert.ok((await check(unread)).out.includes(`✓  ${GUARD_CALLER_PATH} calls the shared Guard at v${v}, as ${WORKFLOW_PATH} pins`), 'settings doctor cannot read still have the caller checked');
    });

    it('warns when the workflow pins no one version, so the caller is not checked against it', async () => {
      const sys = cloud();
      sys.files.set(WORKFLOW, 'on: [');
      assert.ok(marked((await check(sys)).out, '▲').includes(`▲  ${WORKFLOW_PATH} pins no one version, so ${GUARD_CALLER_PATH} is not checked against it${fix}`));
    });

    it("checks all but the branch where the workflow's pushes run on several, which onboard leaves as they are", async () => {
      const several = workflow('main', v, false).replace('branches: ["main"]', 'branches: ["main", "next"]');
      const sys = cloud();
      sys.files.set(WORKFLOW, several);
      sys.files.set(CALLER, guardCaller('trunk', v));
      const { code, out } = await check(sys);
      assert.equal(code, 0, out.join('\n'));
      assert.ok(out.includes(`✓  ${GUARD_CALLER_PATH} calls the shared Guard at v${v}, as ${WORKFLOW_PATH} pins`), out.join('\n'));
      const older = cloud();
      older.files.set(WORKFLOW, several);
      older.files.set(CALLER, guardCaller('main', '0.0.1'));
      assert.deepEqual(marked((await check(older)).out, '✗'), [`✗  ${GUARD_CALLER_PATH} calls the shared Guard at v0.0.1, but ${WORKFLOW_PATH} pins v${v}${fix}`]);
    });
  });
});
