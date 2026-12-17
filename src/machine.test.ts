import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { launcherPath, launcherScript, pathsFor, sessionScript } from './agent.ts';
import { AGENT, AGENT_ID, CLASSIC, CLI, FakeSys, HOME, NODE, NO_PACKAGES, KEY, PRIVATE_KEY, PUBLIC_KEY, TOKEN, capture } from './fake.test.ts';
import { declinedPath, movedPath, ownerFixes, readMoved } from './lockout.ts';
import { TOKEN_PAGE, leftoverToken, machine, machineArgs, moveLeftoverRecords, tokenInstructions } from './machine.ts';
import { KEYCHAIN, type TokenStore } from './token-store.ts';
import { SESSION_0610, SESSION_069 } from './older-texts.test.ts';

const SESSION = `${HOME}/.config/niyam/examplebot/session.sh`;
const LAUNCHER = launcherPath(HOME);
const INSTALLED = '/home/u/Library/pnpm/global/5/node_modules/@athya-hq/process-rules/dist/cli.js';

/** A machine with nothing set up, answering yes to the plan. */
function fresh(): FakeSys {
  const sys = new FakeSys();
  sys.answers = ['y'];
  sys.secrets = [TOKEN];
  sys.acceptToken(TOKEN, AGENT);
  let registered = false;
  sys.route('POST', '/user/ssh_signing_keys', () => {
    registered = true;
    return { status: 201, json: {} };
  });
  sys.route('GET', '/user/ssh_signing_keys', () => ({
    status: 200,
    json: registered ? [{ key: 'ssh-ed25519 AAAAkey' }] : [],
  }));
  return sys;
}

/** A machine set up for the agent, the session file included. */
function done(): FakeSys {
  const sys = new FakeSys().ready();
  sys.files.set(SESSION, sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT)));
  return sys;
}

async function setUp(sys: FakeSys, ...args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const { io, out, err } = capture();
  return { code: await machine(sys, io, args), out, err };
}

/** The plan fresh() shows: everything new. */
const FRESH_PLAN = [
  '◆  niyam machine   ExampleBot',
  '│',
  '◇  This Mac',
  '│    signing key   ~/.ssh/examplebot_signing (new)',
  '│    token         classic, in the keychain (new)',
  '│    session file  new',
  '│    launcher      ~/.config/niyam/bin/niyam',
  '│',
  '◇  GitHub — as ExampleBot',
  '│    signing key  register',
  '│',
];

describe('machine', () => {
  it('refuses a platform with no token store, naming macOS, before changing anything', async () => {
    const sys = Object.assign(fresh(), { platform: 'linux' });
    assert.deepEqual(await setUp(sys), {
      code: 1,
      out: [],
      err: ["machine: niyam supports macOS only, where the keychain holds the agent's token; this machine runs linux"],
    });
    assert.deepEqual([sys.calls, sys.requests, sys.asked], [[], [], []]);
  });

  it('shows one plan, asks once, then sets up a fresh machine one line per step', async () => {
    const sys = fresh();
    const { code, out, err } = await setUp(sys);
    assert.deepEqual(err, []);
    assert.equal(code, 0);
    assert.deepEqual(sys.chosen, ['Go ahead?']);
    assert.deepEqual(sys.asked, ['│  paste the token (hidden): ']);
    assert.deepEqual(out, [
      ...FRESH_PLAN,
      '◇  signing key',
      '◇  token page opened, for ExampleBot',
      ...tokenInstructions(AGENT).slice(1).map((line) => `│  ${line}`),
      '◇  token in the keychain',
      '◇  signing key registered',
      '◇  session file',
      '◇  launcher',
      '│',
      '└  ExampleBot is ready on this Mac',
    ]);
    assert.equal(sys.token(AGENT), TOKEN);
    assert.equal(sys.files.get(SESSION), sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT)));
    assert.deepEqual(sys.opened, [TOKEN_PAGE]);
    assert.ok(!out.join('\n').includes(TOKEN), 'the token is never printed');
    assert.equal(sys.spinning, 0, 'every spinner stopped');

    const register = sys.requests.find((r) => r.method === 'POST');
    assert.deepEqual(register, {
      url: 'https://api.github.com/user/ssh_signing_keys',
      method: 'POST',
      token: TOKEN,
      body: { title: 'niyam signing', key: PUBLIC_KEY },
    });
    const lists = sys.requests.filter((r) => r.url.endsWith('/ssh_signing_keys') && r.method === 'GET');
    assert.deepEqual(
      lists.map((r) => [r.url, r.token]),
      [['https://api.github.com/user/ssh_signing_keys', TOKEN], ['https://api.github.com/user/ssh_signing_keys', TOKEN]],
      'reads the fresh list with the token, not the cached public one',
    );
    assert.equal(sys.modes.get(SESSION), 0o600);
    assert.ok(sys.dirs.includes(`${HOME}/.ssh`));
    assert.ok(sys.dirs.includes(`${HOME}/.config/niyam/examplebot/gh`));
    const keygen = sys.calls.find((c) => c.command === 'ssh-keygen');
    assert.deepEqual(keygen?.args, ['-q', '-t', 'ed25519', '-C', 'ExampleBot signing', '-N', '', '-f', KEY]);
    assert.ok(!sys.calls.some((c) => c.command === 'git' && c.args[0] !== 'rev-parse'), 'touches no repository');
  });

  it('keeps plan lines within 60 columns', async () => {
    const { out } = await setUp(fresh(), '--dry-run');
    for (const line of out) assert.ok(line.length <= 60, `${line.length} columns: ${line}`);
  });

  it('changes nothing on a no', async () => {
    const sys = fresh();
    sys.answers = ['n'];
    const before = new Map(sys.files);
    const { code, out, err } = await setUp(sys);
    assert.deepEqual({ code, out, err }, { code: 1, out: [...FRESH_PLAN, '└  Nothing changed.'], err: [] });
    assert.deepEqual([sys.files, sys.keychain.size, sys.opened, sys.asked], [before, 0, [], []]);
    assert.ok(!sys.requests.some((r) => r.method === 'POST'));
    assert.ok(!sys.calls.some((c) => c.command === 'ssh-keygen'));
  });

  it('only shows the plan with --dry-run', async () => {
    const sys = fresh();
    sys.tty = false;
    const before = new Map(sys.files);
    const { code, out } = await setUp(sys, '--dry-run');
    assert.deepEqual({ code, out }, { code: 0, out: [...FRESH_PLAN, '└  Dry run: nothing changed.'] });
    assert.deepEqual([sys.chosen, sys.files, sys.keychain.size, sys.opened], [[], before, 0, []]);
  });

  it('goes ahead without asking with --yes, with no terminal too', async () => {
    const sys = fresh();
    sys.tty = false;
    sys.answers = [];
    const { code, out } = await setUp(sys, '--yes');
    assert.equal(code, 0);
    assert.deepEqual(sys.chosen, []);
    assert.equal(out[FRESH_PLAN.length], '◇  Go ahead? Yes (--yes)');
    assert.equal(sys.token(AGENT), TOKEN);
  });

  it('refuses with no terminal and no --yes when there is something to ask, changing nothing', async () => {
    const sys = fresh();
    sys.tty = false;
    const before = new Map(sys.files);
    assert.deepEqual(await setUp(sys), {
      code: 1,
      out: [],
      err: ['machine: no terminal to ask in; pass --yes to go ahead without asking, or --dry-run to see the plan'],
    });
    assert.deepEqual([sys.files, sys.keychain.size, sys.chosen], [before, 0, []]);
    assert.ok(!sys.requests.some((r) => r.method === 'POST'));
  });

  it('needs no terminal when nothing changes', async () => {
    const sys = done();
    sys.tty = false;
    const { code, out } = await setUp(sys);
    assert.deepEqual({ code, last: out.at(-1) }, { code: 0, last: '└  ExampleBot is ready on this Mac' });
  });

  it('says in one line that nothing changes, asking nothing', async () => {
    const sys = done();
    const { code, out } = await setUp(sys);
    assert.deepEqual({ code, out }, {
      code: 0,
      out: ['◆  niyam machine   ExampleBot', '│', '◇  This Mac is set up for ExampleBot', '│', '└  ExampleBot is ready on this Mac'],
    });
    assert.deepEqual([sys.chosen, sys.asked], [[], []]);
    assert.ok(!sys.calls.some((c) => c.command === 'ssh-keygen' && c.args[0] !== '-y'));
  });

  describe('what is left from before niyam (P-57)', () => {
    const OLD_DIR = `${HOME}/.config/process-rules`;
    const OLD_ITEM = `process-rules/${AGENT}`;
    /** done(), as 0.6.10 left a Mac: its session file, the folder before P-55 with 0.6.9's files, and the old keychain entry. */
    const before = (oldToken: string | undefined = TOKEN): FakeSys => {
      const sys = done();
      sys.files.set(SESSION, SESSION_0610);
      sys.files.set(`${OLD_DIR}/examplebot/session.sh`, SESSION_069);
      sys.files.set(`${OLD_DIR}/bin/process-rules`, launcherScript(NODE, CLI));
      sys.files.set(`${OLD_DIR}/sessions/s1.json`, '{"agent":"ExampleBot"}\n');
      if (oldToken !== undefined) sys.keychain.set(OLD_ITEM, oldToken);
      return sys;
    };
    const oldFiles = (sys: FakeSys): string[] => [...sys.files.keys()].filter((path) => path.startsWith(`${OLD_DIR}/`));

    it('plans removing the old folder and deleting the old keychain entry, which holds the same token, by name', async () => {
      const sys = before();
      const { code, out } = await setUp(sys, '--dry-run');
      assert.equal(code, 0);
      assert.deepEqual(out.slice(2, 6), [
        '◇  This Mac',
        '│    keychain      delete service process-rules, account ExampleBot: service niyam, account ExampleBot holds the same token',
        '│    session file  updated',
        '│    old folder    move its session and lockout records to ~/.config/niyam, then remove ~/.config/process-rules, its launcher and all in it',
      ]);
      assert.equal(oldFiles(sys).length, 3, 'a dry run changes nothing');
      assert.equal(sys.keychain.get(OLD_ITEM), TOKEN);
    });

    it('removes the folder, whole, once the new one is written, and deletes the entry after reading both again', async () => {
      const sys = before();
      const { code, out } = await setUp(sys, '--yes');
      assert.equal(code, 0, out.join('\n'));
      assert.deepEqual(oldFiles(sys), []);
      assert.ok(sys.removed.includes(OLD_DIR));
      assert.equal(sys.keychain.has(OLD_ITEM), false);
      assert.equal(sys.keychain.get(`niyam/${AGENT}`), TOKEN);
      assert.equal(sys.files.get(SESSION), sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT)));
      const deleted = sys.calls.findIndex((call) => call.args[0] === 'delete-generic-password');
      const written = sys.calls.findIndex((call) => call.command === '/usr/bin/security' && call.args[0] === '-i');
      assert.ok(deleted > 0 && written === -1, 'the token stays; only the old entry goes');
      assert.ok(out.some((line) => line.includes('~/.config/process-rules removed')), out.join('\n'));
      assert.ok(out.some((line) => line.includes('service process-rules, account ExampleBot deleted')), out.join('\n'));
      assert.equal((await setUp(sys)).out.at(-1), `└  ${AGENT} is ready on this Mac`, 'then nothing more to do');
    });

    it('moves the session and lockout records into the new folder before removing the old one, keeping a newer record', async () => {
      const sys = before();
      sys.files.set(`${OLD_DIR}/sessions/s2.json`, '{"agent":"Old"}\n');
      sys.files.set(`${HOME}/.config/niyam/sessions/s2.json`, '{"agent":"New"}\n');
      sys.files.set(`${OLD_DIR}/examplebot/lockout-declined.json`, '{"keys":[]}\n');
      sys.files.set(`${OLD_DIR}/examplebot/gh-moved.json`, '{"logins":["owner"]}\n');
      sys.files.set(`${OLD_DIR}/bin/session.sh`, '# the agent "bin"');
      sys.files.set(`${OLD_DIR}/bin/gh-moved.json`, '{"logins":["binowner"]}\n');
      sys.files.set(`${OLD_DIR}/locked/gh-moved.json`, '{"logins":["nobody"]}\n');
      sys.files.set(`${OLD_DIR}/sessions/notes.txt`, 'not a record');
      const { code, out } = await setUp(sys, '--yes');
      assert.equal(code, 0, out.join('\n'));
      assert.equal(sys.files.get(`${HOME}/.config/niyam/sessions/s1.json`), '{"agent":"ExampleBot"}\n', 'a session started before 0.6.10 keeps its record');
      assert.equal(sys.files.get(`${HOME}/.config/niyam/sessions/s2.json`), '{"agent":"New"}\n', "the new folder's own record wins");
      assert.equal(sys.files.get(`${HOME}/.config/niyam/examplebot/lockout-declined.json`), '{"keys":[]}\n');
      assert.equal(sys.files.get(`${HOME}/.config/niyam/examplebot/gh-moved.json`), '{"logins":["owner"]}\n');
      assert.equal(sys.files.get(`${HOME}/.config/niyam/bin/gh-moved.json`), '{"logins":["binowner"]}\n', 'an agent named like a reserved folder keeps its records');
      assert.equal(sys.files.has(`${HOME}/.config/niyam/locked/gh-moved.json`), false, 'a reserved folder with no session file holds no agent');
      assert.equal(sys.files.has(`${HOME}/.config/niyam/sessions/notes.txt`), false);
      assert.deepEqual(oldFiles(sys), []);
    });

    it('leaves the old entry, saying why and how to delete it by hand, when it holds another token', async () => {
      const sys = before('ghp_other');
      const { code, out } = await setUp(sys, '--yes');
      assert.equal(code, 0, out.join('\n'));
      assert.equal(sys.keychain.get(OLD_ITEM), 'ghp_other');
      assert.ok(!out.some((line) => /keychain\s+delete/.test(line)), 'not in the plan');
      assert.ok(
        out.includes(
          '▲  service process-rules, account ExampleBot stays: it holds another token than service niyam, account ExampleBot → once nothing needs it, /usr/bin/security delete-generic-password -s process-rules -a ExampleBot',
        ),
        out.join('\n'),
      );
      assert.deepEqual(oldFiles(sys), [], 'the folder goes all the same');
    });

    it('says so with nothing else to do, too', async () => {
      const sys = done();
      sys.keychain.set(OLD_ITEM, 'ghp_other');
      const { code, out } = await setUp(sys);
      assert.equal(code, 0);
      assert.ok(out.some((line) => line.includes('service process-rules, account ExampleBot stays: it holds another token')), out.join('\n'));
      assert.deepEqual(sys.chosen, [], 'nothing to ask');
    });

    it('reads no token from the old entry: with niyam holding none, it asks for one, and leaves the old entry unless it holds that one', async () => {
      const sys = before('ghp_old');
      sys.keychain.delete(`niyam/${AGENT}`);
      sys.secrets = [TOKEN];
      const { code, out } = await setUp(sys, '--yes');
      assert.equal(code, 0, out.join('\n'));
      assert.ok(out.some((line) => /token\s+classic, in the keychain \(new\)/.test(line)), out.join('\n'));
      assert.equal(sys.keychain.get(`niyam/${AGENT}`), TOKEN);
      assert.equal(sys.keychain.get(OLD_ITEM), 'ghp_old');
      assert.ok(out.some((line) => line.includes('stays: it holds another token than service niyam')), out.join('\n'));
    });

    it('leaves an old entry holding the token just pasted, which the plan did not name, for the next run', async () => {
      const sys = before(TOKEN);
      sys.keychain.delete(`niyam/${AGENT}`);
      sys.secrets = [TOKEN];
      const { code, out } = await setUp(sys, '--yes');
      assert.equal(code, 0, out.join('\n'));
      assert.equal(sys.keychain.get(OLD_ITEM), TOKEN);
      assert.ok(out.some((line) => line.includes("holds the token just stored, and this run's plan did not delete it → niyam machine")), out.join('\n'));
    });

    it('does not delete an entry that changed since the plan, and says when the keychain keeps it', async () => {
      const changed = before();
      changed.answers = ['y'];
      changed.tty = true;
      const choose = changed.choose.bind(changed);
      changed.choose = async (question: string) => {
        changed.keychain.set(OLD_ITEM, 'ghp_changed');
        return choose(question);
      };
      const first = await setUp(changed);
      assert.equal(changed.keychain.get(OLD_ITEM), 'ghp_changed', first.out.join('\n'));
      assert.ok(first.out.some((line) => line.includes('stays: it holds another token')), first.out.join('\n'));

      const kept = before();
      kept.undeletable.add(OLD_ITEM);
      const second = await setUp(kept, '--yes');
      assert.equal(kept.keychain.get(OLD_ITEM), TOKEN);
      assert.ok(second.out.some((line) => line.includes('stays: the keychain still holds it after the delete (not deleted)')), second.out.join('\n'));

      // A check that fails for any reason but "not found" deletes nothing in machine's eyes: it says why.
      const unsure = before();
      const inner = unsure.execOverride;
      unsure.execOverride = (call) =>
        call.args[0] === 'find-generic-password' && call.args.includes('process-rules') && unsure.calls.some((one) => one.args[0] === 'delete-generic-password')
          ? { code: 51, stdout: '', stderr: 'User interaction is not allowed.' }
          : inner(call);
      const third = await setUp(unsure, '--yes');
      assert.equal(third.code, 0);
      assert.ok(third.out.some((line) => line.includes('■  service process-rules, account ExampleBot deleted')), third.out.join('\n'));
      assert.ok(third.out.some((line) => line.includes('stays: the keychain could not say whether it is gone (User interaction is not allowed.)')), third.out.join('\n'));
    });

    it('says so when the old folder cannot be removed', async () => {
      const sys = before(undefined);
      sys.remove = () => undefined;
      const { code, out } = await setUp(sys, '--yes');
      assert.equal(code, 0);
      assert.ok(out.some((line) => line.includes("~/.config/process-rules, niyam's folder before P-55, is still here → rm -r ~/.config/process-rules")), out.join('\n'));
    });
  });

  it("plans locking the owner's credentials away, and leaves keys with their fix", async () => {
    const sys = done();
    sys.ghAccounts = ['example-owner'];
    sys.gitPassword = true;
    sys.files.set(`${HOME}/.ssh/id_ed25519`, 'open:key');
    sys.files.set(declinedPath(HOME, AGENT), JSON.stringify({ ghLogins: ['example-owner'], gitPassword: true }));
    sys.answers = ['y'];
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.deepEqual(sys.chosen, ['Go ahead?']);
    assert.deepEqual(out, [
      '◆  niyam machine   ExampleBot',
      '│',
      '◇  This Mac',
      '│    gh            sign out example-owner',
      '│    git password  remove from the keychain',
      '│',
      '◇  gh signed out of example-owner',
      '◇  git password removed',
      '│',
      '◇  Worth fixing',
      `▲  ~/.ssh/id_ed25519 has no passphrase → ssh-keygen -p -f ~/.ssh/id_ed25519`,
      ...ownerFixes(['example-owner']).map((fix) => `▲  ${fix.text} → ${fix.fix}`),
      '│',
      '└  ExampleBot is ready on this Mac',
    ]);
    assert.deepEqual(sys.ghAccounts, []);
    assert.equal(sys.gitPassword, false);
    assert.equal(sys.exists(declinedPath(HOME, AGENT)), false, 'what was declined before is said yes to now');
    assert.deepEqual(readMoved(sys, AGENT)?.logins, ['example-owner']);
  });

  it('goes on when the lockout fails, with it worth fixing', async () => {
    const sys = done();
    sys.ghAccounts = ['example-owner'];
    sys.gitPassword = true;
    sys.answers = ['y'];
    sys.execOverride = (call) => {
      if (call.command === 'gh' && call.args[1] === 'logout') return { code: 1, stdout: '', stderr: 'no such account\n' };
      if (call.command === 'git' && call.args[0] === 'credential-osxkeychain') return { code: 0, stdout: '', stderr: '' };
      return undefined;
    };
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.deepEqual(out.slice(-8), [
      '■  gh signed out of example-owner',
      '■  git password removed',
      '│',
      '◇  Worth fixing',
      '▲  gh is still signed in as example-owner: no such account → niyam machine',
      '▲  the saved git password for github.com is still in the keychain → niyam machine',
      '│',
      '└  ExampleBot is ready on this Mac',
    ]);
    assert.equal(sys.exists(movedPath(HOME, AGENT)), false, 'nothing moved');
  });

  it('shows what is worth fixing when nothing changes', async () => {
    const sys = done();
    sys.files.set(`${HOME}/.ssh/id_ed25519`, 'open:key');
    assert.deepEqual((await setUp(sys)).out.slice(2), [
      '◇  This Mac is set up for ExampleBot',
      '│',
      '◇  Worth fixing',
      '▲  ~/.ssh/id_ed25519 has no passphrase → ssh-keygen -p -f ~/.ssh/id_ed25519',
      '│',
      '└  ExampleBot is ready on this Mac',
    ]);
  });

  it('needs no repository when the agent is named', async () => {
    const sys = fresh();
    sys.inRepo = false;
    sys.files.clear();
    assert.equal((await setUp(sys, AGENT)).code, 0);
    assert.ok(!sys.calls.some((c) => c.command === 'git'));
  });

  it('registers an existing key GitHub does not list, asking with the stored token', async () => {
    const sys = done();
    sys.route('GET', '/user/ssh_signing_keys', { status: 200, json: [] });
    sys.route('POST', '/user/ssh_signing_keys', () => {
      sys.route('GET', '/user/ssh_signing_keys', { status: 200, json: [{ key: 'ssh-ed25519 AAAAkey' }] });
      return { status: 201, json: {} };
    });
    sys.answers = ['y'];
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.deepEqual(out.slice(2, 5), ['◇  GitHub — as ExampleBot', '│    signing key  register', '│']);
    assert.ok(out.includes('◇  signing key registered'));
    assert.ok(sys.requests.filter((r) => r.method === 'GET' && r.url.endsWith('/user/ssh_signing_keys')).every((r) => r.token === TOKEN));
  });

  it('plans registering an existing key when there is no token and GitHub cannot list keys', async () => {
    const sys = done();
    sys.keychain.clear();
    sys.route('GET', '/users/ExampleBot/ssh_signing_keys', { status: 500, json: {} });
    const { code, out } = await setUp(sys, '--dry-run');
    assert.equal(code, 0);
    assert.ok(out.includes('│    signing key  register'));
  });

  it('falls back to the browser when the API cannot add the key', async () => {
    const sys = fresh();
    let added = false;
    sys.route('POST', '/user/ssh_signing_keys', { status: 403, json: {} });
    sys.route('GET', '/user/ssh_signing_keys', () => ({
      status: 200,
      json: added ? [{ key: 'ssh-ed25519 AAAAkey' }] : [],
    }));
    const ask = sys.ask.bind(sys);
    sys.ask = (question) => {
      if (question.includes('press Enter')) added = true;
      return ask(question);
    };
    sys.answers = ['y', ''];
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.ok(out.includes('◇  signing key: add it in the browser, as ExampleBot'));
    assert.ok(out.includes("│  GitHub's API refused (HTTP 403); on the page this opened:"));
    assert.ok(out.includes('│  ssh-ed25519 AAAAkey ExampleBot signing'));
    assert.ok(out.includes('◇  signing key registered'));
    assert.deepEqual(sys.opened.at(-1), 'https://github.com/settings/ssh/new');
  });

  it('fails when the key is still not listed', async () => {
    const sys = fresh();
    sys.route('POST', '/user/ssh_signing_keys', { status: 403, json: {} });
    sys.answers = ['y', ''];
    const { code, out, err } = await setUp(sys);
    assert.equal(code, 1);
    assert.equal(out.at(-1), '■  signing key registered');
    assert.deepEqual(err, ["machine: GitHub still does not list the key as ExampleBot's signing key"]);
    assert.equal(sys.files.has(SESSION), false, 'nothing after it');
  });

  it('writes a missing public half from the private key', async () => {
    const sys = fresh();
    sys.files.set(KEY, PRIVATE_KEY);
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.equal(out[3], '│    signing key   ~/.ssh/examplebot_signing.pub (from the key)');
    assert.equal(sys.files.get(`${KEY}.pub`), 'ssh-ed25519 AAAAkey ExampleBot signing\n');
  });

  for (const [name, files, problem] of [
    ['unusable', { [KEY]: 'garbage' }, `${KEY} is not a usable private key`],
    ['mismatched', { [KEY]: PRIVATE_KEY, [`${KEY}.pub`]: 'ssh-ed25519 other' }, `${KEY}.pub does not match ${KEY}`],
  ] as const) {
    it(`refuses an ${name} key pair without touching it`, async () => {
      const sys = fresh();
      for (const [path, data] of Object.entries(files)) sys.files.set(path, data);
      const { code, err } = await setUp(sys);
      assert.deepEqual({ code, err }, { code: 1, err: [`machine: ${problem}; move it aside and run machine again to make a new key`] });
      assert.ok(!sys.calls.some((c) => c.command === 'ssh-keygen' && c.args[0] !== '-y'));
      assert.deepEqual(sys.chosen, []);
    });
  }

  it('accepts logins that differ only in case', async () => {
    const sys = fresh();
    sys.acceptToken(TOKEN, 'examplebot');
    assert.equal((await setUp(sys)).code, 0);
  });

  it('replaces a stored token that cannot stay, saying why', async () => {
    const sys = fresh();
    sys.setToken(AGENT, 'stale');
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.equal(out[1], '│  ! the stored token cannot stay: GitHub refuses the token (expired or revoked?)');
    assert.ok(out.includes('│    token         classic, in the keychain (replaced)'));
    assert.equal(sys.token(AGENT), TOKEN);
  });

  it('plans replacing a stored token near its end', async () => {
    const sys = done();
    const old = 'ghp_old';
    sys.setToken(AGENT, old);
    sys.acceptToken(old, AGENT, { ...CLASSIC, 'github-authentication-token-expiration': '2026-11-05 12:00:00 UTC' });
    sys.secrets = [TOKEN];
    sys.answers = ['y'];
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.deepEqual(out.slice(2, 4), ['◇  This Mac', '│    token  ends in 6 days; a new one replaces it']);
    assert.equal(sys.token(AGENT), TOKEN);
  });

  it('keeps a stored token without read:packages, and says how to add it (#795)', async () => {
    const sys = done();
    sys.acceptToken(TOKEN, AGENT, NO_PACKAGES);
    const fix = '▲  token lacks read:packages, so it cannot install private packages from GitHub Packages → signed in as ExampleBot, tick it on the token at https://github.com/settings/tokens and press Update token';
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.deepEqual(out.slice(2), ['◇  This Mac is set up for ExampleBot', '│', '◇  Worth fixing', fix, '│', '└  ExampleBot is ready on this Mac']);
    assert.deepEqual([sys.opened, sys.token(AGENT)], [[], TOKEN], 'no new token asked for');
    sys.acceptToken(TOKEN, AGENT);
    assert.ok(!(await setUp(sys)).out.some((line) => line.includes('read:packages')), 'gone once the token has it');
  });

  it('says nothing of read:packages on a stored token near its end, which a new one replaces', async () => {
    const sys = done();
    sys.setToken(AGENT, 'ghp_old');
    sys.acceptToken('ghp_old', AGENT, { ...NO_PACKAGES, 'github-authentication-token-expiration': '2026-11-05 12:00:00 UTC' });
    sys.secrets = [TOKEN];
    sys.answers = ['y'];
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.equal(sys.token(AGENT), TOKEN);
    assert.ok(!out.some((line) => line.includes('read:packages')), out.join('\n'));
  });

  for (const typed of ['examplebot', 'EXAMPLEBOT', 'exampleBOT']) {
    it(`uses GitHub's spelling of the login typed as ${typed}`, async () => {
      const sys = fresh();
      assert.equal((await setUp(sys, typed)).code, 0);
      assert.deepEqual([...sys.keychain.keys()], [`niyam/${AGENT}`]);
      assert.equal(sys.files.get(SESSION), sessionScript(AGENT, AGENT_ID, pathsFor(HOME, AGENT)));
    });
  }

  for (const [name, secret, login, headers, message] of [
    ['an empty paste', '', undefined, CLASSIC, 'machine: GitHub refuses the token (expired or revoked?)'],
    ['a refused token', 'ghp_bad', undefined, CLASSIC, 'machine: GitHub refuses the token (expired or revoked?)'],
    ["the owner's token", 'ghp_owner', 'example-owner', CLASSIC, 'machine: the token acts as example-owner, not ExampleBot'],
    ['a fine-grained token', 'github_pat_x', AGENT, {}, 'machine: it is not a classic token, which niyam needs (see its docs/decisions.md)'],
    ['a token short of scopes', 'ghp_thin', AGENT, { 'x-oauth-scopes': 'repo' }, 'machine: the token lacks the scopes workflow, read:org, project, write:ssh_signing_key, read:packages'],
    ['a new token without read:packages', 'ghp_older', AGENT, NO_PACKAGES, 'machine: the token lacks the scopes read:packages'],
    ['a token that never expires', 'ghp_forever', AGENT, { 'x-oauth-scopes': CLASSIC['x-oauth-scopes'] }, 'machine: the token never expires; create one with an expiry (90 days recommended)'],
  ] as const) {
    it(`refuses ${name}`, async () => {
      const sys = fresh();
      sys.secrets = [secret];
      if (login) sys.acceptToken(secret, login, headers);
      const { code, out, err } = await setUp(sys);
      assert.deepEqual({ code, err, last: out.at(-1) }, { code: 1, err: [message], last: '■  token in the keychain' });
      assert.equal(sys.keychain.size, 0);
      assert.equal(sys.files.has(SESSION), false);
    });
  }

  it('says so when the keychain does not take the token', async () => {
    const sys = fresh();
    sys.execOverride = (call) => (call.args[0] === '-i' ? { code: 1, stdout: '', stderr: '' } : undefined);
    const { code, err } = await setUp(sys);
    assert.deepEqual({ code, err }, { code: 1, err: ["machine: this Mac's keychain did not take the token"] });
  });

  it('reports a failed ssh-keygen', async () => {
    const sys = fresh();
    sys.execOverride = (call) => (call.command === 'ssh-keygen' ? { code: 1, stdout: '', stderr: 'no space\n' } : undefined);
    const { code, out, err } = await setUp(sys);
    assert.deepEqual({ code, err, last: out.at(-1) }, { code: 1, err: ['machine: ssh-keygen failed: no space'], last: '■  signing key' });
    assert.deepEqual(sys.opened, [], 'nothing after it');
  });

  it('writes the launcher, which runs the package manager\'s niyam command for an installed CLI with this node', async () => {
    const sys = fresh();
    sys.runtime = { node: NODE, cli: INSTALLED };
    sys.execOverride = (call) =>
      call.command === '/bin/sh' && call.args.join(' ') === '-c command -v niyam' ? { code: 0, stdout: '/home/u/Library/pnpm/bin/niyam\n', stderr: '' } : undefined;
    assert.equal((await setUp(sys)).code, 0);
    assert.equal(sys.files.get(LAUNCHER), launcherScript(NODE, INSTALLED, '/home/u/Library/pnpm/bin/niyam'));
    assert.equal(sys.modes.get(LAUNCHER), 0o755);
    assert.match(sys.files.get(LAUNCHER) ?? '', /^PATH='\/opt\/node\/bin':"\$PATH"$/m);
    assert.ok(sys.dirs.includes(`${HOME}/.config/niyam/bin`));
  });

  it("runs the CLI's own script from a checkout, whatever is on PATH, or when nothing is", async () => {
    const sys = fresh();
    sys.execOverride = (call) =>
      call.command === '/bin/sh' ? { code: 0, stdout: '/home/u/Library/pnpm/bin/process-rules\n', stderr: '' } : undefined;
    assert.equal((await setUp(sys)).code, 0);
    assert.ok(!sys.calls.some((c) => c.command === '/bin/sh'), 'an installed CLI on PATH may be another version');
    const bare = fresh();
    bare.runtime = { node: NODE, cli: INSTALLED };
    assert.equal((await setUp(bare)).code, 0);
    assert.equal(bare.files.get(LAUNCHER), launcherScript(NODE, INSTALLED));
    assert.match(sys.files.get(LAUNCHER) ?? '', /^exec '\/opt\/node\/bin\/node' '\/opt\/process-rules\/dist\/cli\.js' "\$@"$/m);
  });

  it('replaces a launcher that names another node', async () => {
    const sys = done();
    sys.files.set(LAUNCHER, launcherScript('/gone/bin/node', CLI));
    sys.answers = ['y'];
    const { code, out } = await setUp(sys);
    assert.equal(code, 0);
    assert.deepEqual(out.slice(2, 4), ['◇  This Mac', '│    launcher  ~/.config/niyam/bin/niyam']);
    assert.equal(sys.files.get(LAUNCHER), launcherScript(NODE, CLI));
  });

  it('colours only on a terminal with colours, and never with NO_COLOR', async () => {
    const sys = done();
    sys.env = { ...sys.env, TERM: 'xterm-256color' };
    assert.ok((await setUp(sys)).out.some((line) => line.includes('\u001b[')));
    for (const env of [{ TERM: 'xterm-256color', NO_COLOR: '1' }, { TERM: 'dumb' }]) {
      const plain = done();
      plain.env = { ...plain.env, ...env };
      assert.ok(!(await setUp(plain)).out.some((line) => line.includes('\u001b[')), JSON.stringify(env));
    }
  });
});

describe('machineArgs', () => {
  it('reads the agent and the flags, in any order', () => {
    assert.deepEqual(machineArgs(['--yes', AGENT, '--dry-run']), { named: AGENT, yes: true, dryRun: true });
    assert.deepEqual(machineArgs([]), {});
  });

  it('refuses an unknown option and a second agent', () => {
    assert.throws(() => machineArgs(['--force']), /unknown option --force/);
    assert.throws(() => machineArgs(['a', 'b']), /unexpected argument "b"/);
  });
});

describe('tokenInstructions', () => {
  it('names the account and the expiry, in short lines', () => {
    const lines = tokenInstructions(AGENT);
    const text = lines.join('\n');
    assert.match(text, /sign in as ExampleBot, in a private window/);
    assert.match(text, /note and scopes are filled in; tick nothing else/);
    assert.match(text, /Expiration: 90 days \(doctor warns 14 days before\)/);
    assert.match(text, /Configure SSO → Authorize/);
    for (const line of lines) assert.ok(line.length <= 55, line);
  });

  it('opens a page with the scopes filled in', () => {
    assert.equal(
      TOKEN_PAGE,
      'https://github.com/settings/tokens/new?description=niyam%20agent&scopes=repo,workflow,read:org,project,write:ssh_signing_key,read:packages',
    );
  });

  it('says each step, in order', () => {
    assert.deepEqual(tokenInstructions(AGENT), [
      'token page opened, for ExampleBot',
      'sign in as ExampleBot, in a private window',
      'note and scopes are filled in; tick nothing else',
      'Expiration: 90 days (doctor warns 14 days before)',
      'Generate token, and copy it',
      'SAML org: Configure SSO → Authorize, next to it',
    ]);
  });
});

describe('machine, step by step (#627)', () => {
  const OLD_DIR = `${HOME}/.config/process-rules`;
  const OLD_ITEM = `process-rules/${AGENT}`;
  const marked = (out: string[]): string[] => out.filter((line) => line.startsWith('▲'));

  /** A store that names nothing from before niyam, kept somewhere whose name says "this Mac's" only past its start. */
  function testStore(held: Map<string, string>, old?: string): TokenStore {
    return {
      where: "a store, not this Mac's keychain",
      item: (agent) => `the ${agent} item`,
      read: (_sys, agent) => held.get(agent),
      store: (_sys, agent, token) => {
        held.set(agent, token);
        return true;
      },
      readCommand: () => 'true',
      ...(old === undefined ? {} : { leftover: () => old }),
    };
  }

  it('copies each record into its own folder, counting what it copied', () => {
    const sys = new FakeSys();
    sys.files.set(`${OLD_DIR}/sessions/s1.json`, '{"agent":"ExampleBot"}\n');
    sys.files.set(`${OLD_DIR}/sessions/s2.json`, '{"agent":"Old"}\n');
    sys.files.set(`${OLD_DIR}/examplebot/gh-moved.json`, '{"logins":["owner"]}\n');
    sys.files.set(`${HOME}/.config/niyam/sessions/s2.json`, '{"agent":"New"}\n');
    assert.equal(moveLeftoverRecords(sys, OLD_DIR), 2);
    assert.deepEqual(sys.dirs, [`${HOME}/.config/niyam/sessions`, `${HOME}/.config/niyam/examplebot`]);
    assert.equal(sys.modes.get(`${HOME}/.config/niyam/sessions/s1.json`), 0o600);
  });

  it("checks the old entry against the store's own token, and names no old entry a store does not keep", () => {
    const sys = new FakeSys();
    const held = new Map<string, string>();
    assert.equal(leftoverToken(sys, testStore(held), AGENT), undefined);
    assert.deepEqual(leftoverToken(sys, testStore(held, 'ghp_old'), AGENT), { same: false, why: 'the ExampleBot item holds no token to check it against' });
    held.set(AGENT, 'ghp_old');
    assert.deepEqual(leftoverToken(sys, testStore(held, 'ghp_old'), AGENT), { same: true });
    assert.deepEqual(leftoverToken(sys, testStore(held, 'ghp_other'), AGENT), { same: false, why: 'it holds another token than the ExampleBot item' });
  });

  it('takes no arguments to mean the agent the repository names, asking nothing', async () => {
    const sys = done();
    const { io, out } = capture();
    assert.equal(await machine(sys, io), 0);
    assert.equal(out.at(-1), '└  ExampleBot is ready on this Mac');
  });

  it("names a store's old entry, and its delete, in general terms where the store does not", async () => {
    // Nothing held: a new token, pasted, the same as the old entry's, which the plan did not delete.
    const sys = fresh();
    const held = new Map<string, string>();
    const { io, out } = capture();
    assert.equal(await machine(sys, io, ['--yes'], testStore(held, TOKEN)), 0, out.join('\n'));
    assert.ok(out.includes("│    token         classic, in a store, not this Mac's keychain (new)"), out.join('\n'));
    assert.ok(out.includes("◇  token in a store, not this Mac's keychain"), out.join('\n'));
    assert.deepEqual(marked(out), ["▲  the old keychain entry holds the token just stored, and this run's plan did not delete it → niyam machine"]);
    assert.equal(held.get(AGENT), TOKEN);

    // The same token held: the old entry goes, the store saying nothing against it.
    const same = done();
    const kept = capture();
    assert.equal(await machine(same, kept.io, ['--yes'], testStore(new Map([[AGENT, TOKEN]]), TOKEN)), 0, kept.out.join('\n'));
    assert.ok(kept.out.includes('│    keychain      delete the old entry: the ExampleBot item holds the same token'), kept.out.join('\n'));
    assert.ok(kept.out.includes('◇  old keychain entry deleted'), kept.out.join('\n'));
    assert.deepEqual(marked(kept.out), []);

    // Another token: the old entry stays, said once.
    const other = done();
    const stays = capture();
    assert.equal(await machine(other, stays.io, ['--yes'], testStore(new Map([[AGENT, TOKEN]]), 'ghp_other')), 0, stays.out.join('\n'));
    assert.deepEqual(marked(stays.out), ['▲  the old keychain entry stays: it holds another token than the ExampleBot item → once nothing needs it, delete it']);

    // A stored token that cannot stay is replaced, in the store's own words.
    const stale = done();
    const replaced = capture();
    await machine(stale, replaced.io, ['--dry-run'], testStore(new Map([[AGENT, 'stale']])));
    assert.ok(replaced.out.includes("│    token         classic, in a store, not this Mac's keychain (replaced)"), replaced.out.join('\n'));
  });

  it('replaces a stored token with exactly the days left that doctor warns at', async () => {
    const sys = done();
    sys.setToken(AGENT, 'ghp_old');
    sys.acceptToken('ghp_old', AGENT, { ...CLASSIC, 'github-authentication-token-expiration': '2026-11-13 12:00:00 UTC' });
    const { out } = await setUp(sys, '--dry-run');
    assert.deepEqual(out.slice(2, 4), ['◇  This Mac', '│    token  ends in 14 days; a new one replaces it']);
  });

  it('derives a missing public half with ssh-keygen -y alone, making no new key', async () => {
    const sys = fresh();
    sys.files.set(KEY, PRIVATE_KEY);
    assert.equal((await setUp(sys)).code, 0);
    const keygen = sys.calls.filter((c) => c.command === 'ssh-keygen');
    assert.deepEqual(keygen[0]?.args, ['-y', '-f', KEY]);
    assert.ok(!keygen.some((c) => c.args[0] === '-q'), JSON.stringify(keygen));
  });

  it('fails when the key ssh-keygen made is not one it can use', async () => {
    const sys = fresh();
    sys.execOverride = (call) => (call.command === 'ssh-keygen' && call.args[0] === '-q' ? { code: 0, stdout: '', stderr: '' } : undefined);
    const { code, out, err } = await setUp(sys);
    assert.deepEqual({ code, err, last: out.at(-1) }, { code: 1, err: [`machine: ${KEY} is missing; move it aside and run machine again to make a new key`], last: '■  signing key' });
  });

  it('takes the pasted token without the spaces and line end around it', async () => {
    const sys = fresh();
    sys.secrets = [`  ${TOKEN}\n`];
    assert.equal((await setUp(sys)).code, 0);
    assert.equal(sys.token(AGENT), TOKEN);
  });

  it('posts nothing, and asks for nothing in the browser, when GitHub already lists the new key', async () => {
    const sys = fresh();
    let lists = 0;
    // Listed the first time it is asked after the yes, and not again: the one answer is the one that counts.
    sys.route('GET', '/user/ssh_signing_keys', () => ({ status: 200, json: lists++ === 0 ? [{ key: 'ssh-ed25519 AAAAkey' }] : [] }));
    const { code, out, err } = await setUp(sys);
    assert.deepEqual({ code, err }, { code: 0, err: [] }, out.join('\n'));
    assert.ok(out.includes('◇  signing key registered'), out.join('\n'));
    assert.ok(!sys.requests.some((r) => r.method === 'POST'));
    assert.deepEqual(sys.opened, [TOKEN_PAGE]);
    assert.equal(lists, 1);
    assert.equal(sys.spun.filter((label) => label === 'signing key registered').length, 2);
  });

  it('tells how to add the key in the browser when the API refuses it', async () => {
    const sys = fresh();
    sys.route('POST', '/user/ssh_signing_keys', { status: 403, json: {} });
    sys.answers = ['y', ''];
    const { out } = await setUp(sys);
    const told = [
      '◇  signing key: add it in the browser, as ExampleBot',
      "│  GitHub's API refused (HTTP 403); on the page this opened:",
      '│  New SSH key → Key type: Signing Key, and paste:',
      '│  ssh-ed25519 AAAAkey ExampleBot signing',
    ].join('\n');
    assert.ok(out.join('\n').includes(`\n${told}\n`), out.join('\n'));
  });

  it('deletes no old entry the plan did not name, one that came or went since the plan included', async () => {
    const came = done();
    came.files.delete(SESSION);
    came.answers = ['y'];
    const choose = came.choose.bind(came);
    came.choose = async (question: string) => {
      came.keychain.set(OLD_ITEM, TOKEN);
      return choose(question);
    };
    const first = await setUp(came);
    assert.deepEqual(marked(first.out), [], first.out.join('\n'));
    assert.equal(came.keychain.get(OLD_ITEM), TOKEN);

    const went = done();
    went.files.delete(SESSION);
    went.keychain.set(OLD_ITEM, TOKEN);
    went.answers = ['y'];
    const asked = went.choose.bind(went);
    went.choose = async (question: string) => {
      went.keychain.delete(OLD_ITEM);
      return asked(question);
    };
    const second = await setUp(went);
    assert.ok(second.out.includes('│    keychain      delete service process-rules, account ExampleBot: service niyam, account ExampleBot holds the same token'), second.out.join('\n'));
    assert.ok(!second.out.some((line) => line.includes('deleted')), second.out.join('\n'));
    assert.deepEqual(marked(second.out), []);
    assert.ok(!went.calls.some((call) => call.args[0] === 'delete-generic-password'));
  });

  it('removes the old folder with nothing left worth fixing', async () => {
    const sys = done();
    sys.files.set(`${OLD_DIR}/bin/process-rules`, launcherScript(NODE, CLI));
    const { code, out } = await setUp(sys, '--yes');
    assert.equal(code, 0);
    assert.ok(out.includes('◇  ~/.config/process-rules removed'), out.join('\n'));
    assert.deepEqual(marked(out), []);
  });

  it("forgets what the owner declined once the saved git password alone is removed", async () => {
    const sys = done();
    sys.gitPassword = true;
    sys.files.set(declinedPath(HOME, AGENT), JSON.stringify({ ghLogins: [], gitPassword: true }));
    assert.equal((await setUp(sys, '--yes')).code, 0);
    assert.equal(sys.gitPassword, false);
    assert.equal(sys.exists(declinedPath(HOME, AGENT)), false);
  });

  it('records the move once gh alone is signed out, with no git password saved', async () => {
    const sys = done();
    sys.ghAccounts = ['example-owner'];
    const { code, out } = await setUp(sys, '--yes');
    assert.equal(code, 0);
    assert.deepEqual(sys.ghAccounts, []);
    assert.deepEqual(readMoved(sys, AGENT)?.logins, ['example-owner']);
    for (const fix of ownerFixes(['example-owner'])) assert.ok(out.includes(`▲  ${fix.text} → ${fix.fix}`), out.join('\n'));
  });

  for (const [name, found] of [
    ['fails', { code: 1, stdout: '/home/u/Library/pnpm/bin/niyam\n', stderr: '' }],
    ['names no absolute path', { code: 0, stdout: 'niyam\n', stderr: '' }],
    ['finds the launcher itself', { code: 0, stdout: `${LAUNCHER}\n`, stderr: '' }],
  ] as const) {
    it(`runs the installed CLI's own script when the shell's lookup ${name}`, async () => {
      const sys = fresh();
      sys.runtime = { node: NODE, cli: INSTALLED };
      sys.execOverride = (call) => (call.command === '/bin/sh' ? found : undefined);
      assert.equal((await setUp(sys)).code, 0);
      assert.equal(sys.files.get(LAUNCHER), launcherScript(NODE, INSTALLED));
    });
  }
});
