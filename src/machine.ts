import { CLI } from './names.ts';
import {
  API,
  EXPIRY_WARNING_DAYS,
  NOT_AGENTS,
  PACKAGES_SCOPE,
  TOKEN_SCOPES,
  account,
  agentFrom,
  checkToken,
  configDir,
  keyBody,
  keyPairProblem,
  lacksScopes,
  launcherPath,
  launcherScript,
  packagesFinding,
  pathsFor,
  sessionScript,
  signingKeys,
  tokenInfo,
} from './agent.ts';
import { type Finding, type Item, closing, findingLines, heading, painter, planLines, runStep, spinning, tilde } from './layout.ts';
import { exposure, keyFindings, recordMove, removeGitPassword, signOut } from './lockout.ts';
import { type TokenStore, tokenStore, unsupported } from './token-store.ts';
import type { Output, Sys } from './types.ts';
import { GITHUB_HOST, GITHUB_WEB } from './host.ts';

/** GitHub's classic-token page, with the note and scopes filled in. */
export const TOKEN_PAGE = `${GITHUB_WEB}/settings/tokens/new?description=${CLI}%20agent&scopes=${TOKEN_SCOPES.join(',')}`;
const KEY_PAGE = `${GITHUB_WEB}/settings/ssh/new`;

/**
 * The folder this Mac's files were in before P-55, under the home folder,
 * with the launcher hooks before 0.6.10 ran: no release reads it since P-57,
 * so `machine` removes it, whole, once it has written the new folder, and
 * `doctor` reports one still there.
 */
export const LEFTOVER_DIR = '.config/process-rules';

/** The leftover folder's path on this Mac, when it is there. */
/**
 * The records in the folder before P-55 that a session or a later run still
 * needs: each Claude Code session's record, which guard and as-agent read to
 * tell an agent session (a session started before 0.6.10 has its record
 * there alone), and each agent's lockout records. Copied into the new folder
 * where it has none of the same name, before the old folder goes; what the
 * new folder has already wins. Returns how many it copied.
 */
export function moveLeftoverRecords(sys: Sys, oldDir: string): number {
  const newDir = configDir(sys.home);
  const files: [string, string][] = sys.list(`${oldDir}/sessions`).filter((name) => name.endsWith('.json')).map((name) => [`sessions/${name}`, name]);
  // Reserved names hold no agent unless an agent of that very login has its session file there.
  for (const agent of sys.list(oldDir).filter((name) => !NOT_AGENTS.includes(name) || sys.exists(`${oldDir}/${name}/session.sh`))) {
    for (const name of ['lockout-declined.json', 'gh-moved.json']) if (sys.exists(`${oldDir}/${agent}/${name}`)) files.push([`${agent}/${name}`, name]);
  }
  let copied = 0;
  for (const [rel] of files) {
    const to = `${newDir}/${rel}`;
    if (sys.exists(to)) continue;
    sys.mkdir(to.slice(0, to.lastIndexOf('/')));
    sys.write(to, sys.read(`${oldDir}/${rel}`), 0o600);
    copied += 1;
  }
  return copied;
}

export function leftoverDir(sys: Sys): string | undefined {
  const dir = `${sys.home}/${LEFTOVER_DIR}`;
  return sys.exists(dir) || sys.list(dir).length > 0 ? dir : undefined;
}

/**
 * Whether the token store's leftover item, from before niyam, holds the
 * same token as the current one, so `machine` may delete it; or why not.
 * Undefined when there is no leftover item.
 */
export function leftoverToken(sys: Sys, store: TokenStore, agent: string): { same: true } | { same: false; why: string } | undefined {
  const left = store.leftover?.(sys, agent);
  if (left === undefined) return undefined;
  const current = store.read(sys, agent);
  if (current === undefined) return { same: false, why: `${store.item(agent)} holds no token to check it against` };
  return current === left ? { same: true } : { same: false, why: `it holds another token than ${store.item(agent)}` };
}

/**
 * What to do on the token page, in short lines: the first heads the step,
 * the rest follow it. The expiry is the one field a link cannot fill.
 */
export function tokenInstructions(agent: string): string[] {
  return [
    `token page opened, for ${agent}`,
    `sign in as ${agent}, in a private window`,
    'note and scopes are filled in; tick nothing else',
    `Expiration: 90 days (doctor warns ${EXPIRY_WARNING_DAYS} days before)`,
    'Generate token, and copy it',
    'SAML org: Configure SSO → Authorize, next to it',
  ];
}

/** machine's arguments: the agent, then `--yes` and `--dry-run`. */
export function machineArgs(args: readonly string[]): { named?: string; yes?: true; dryRun?: true } {
  let named: string | undefined;
  let yes = false;
  let dryRun = false;
  for (const arg of args) {
    if (arg === '--yes') yes = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (named === undefined) named = arg;
    else throw new Error(`unexpected argument "${arg}"`);
  }
  return { ...(named === undefined ? {} : { named }), ...(yes ? { yes: true as const } : {}), ...(dryRun ? { dryRun: true as const } : {}) };
}

/**
 * Sets up this machine for one agent account: its signing key, its classic
 * token in the token store, the key registered on GitHub, the session file
 * agent sessions source, the launcher the hooks run, and the owner's `gh`
 * logins and saved git password locked away. Needs no client repository;
 * whether the agent can push to one is `onboard`'s check. The session file
 * and the launcher go under ~/.config/niyam (the signing key stays in
 * ~/.ssh). Once they are written, what is left from before niyam goes: the
 * folder before P-55, whole, and the keychain's entry before niyam, only
 * where it holds the same token as the current one (P-57).
 *
 * It first works out what it would change, changing nothing, shows that as
 * one plan and asks once (`--yes` skips the question, `--dry-run` stops at
 * the plan); a no changes nothing. With nothing to change it asks nothing.
 * After the yes each step shows as one line; the token's step opens
 * GitHub's page and asks for the paste, hidden. `store` is this platform's
 * token store, unless a test gives another.
 */
export async function machine(sys: Sys, io: Output, args: readonly string[] = [], store: TokenStore | undefined = tokenStore(sys)): Promise<number> {
  const { named, yes, dryRun } = machineArgs(args);
  if (!store) {
    io.err(`machine: ${unsupported(sys)}`);
    return 1;
  }
  const { id, login: agent } = await account(sys, agentFrom(sys, named));
  const paths = pathsFor(sys.home, agent);
  const paint = painter(sys);
  const bar = paint.dim('│');
  const say = (line: string): void => io.out(`${bar}  ${line}`);
  const home = (path: string): string => tilde(sys.home, path);

  // The plan, by group, worked out before anything changes.
  const mac: Item[] = [];
  const github: Item[] = [];
  const warnings: string[] = [];

  // The signing key: made, or its public half written from the private key; a pair that cannot be used is refused.
  const keyMissing = !sys.exists(paths.key);
  let publicHalf: string | undefined;
  if (keyMissing) {
    mac.push({ label: 'signing key', detail: `${home(paths.key)} (new)` });
  } else {
    const derived = sys.exists(`${paths.key}.pub`) ? undefined : sys.exec('ssh-keygen', ['-y', '-f', paths.key]);
    if (derived?.code === 0) {
      publicHalf = `${derived.stdout.trim()} ${agent} signing\n`;
      mac.push({ label: 'signing key', detail: `${home(paths.key)}.pub (from the key)` });
    } else {
      const problem = keyPairProblem(sys, paths.key);
      if (problem) {
        io.err(`machine: ${problem}; move it aside and run machine again to make a new key`);
        return 1;
      }
    }
  }

  // The token: a stored one that works and is not near its end stays, without the packages scope too, which is then worth fixing.
  let token = store.read(sys, agent);
  let packages = true;
  if (token) {
    const check = checkToken(token, await tokenInfo(sys, token), agent, sys.now());
    if (check.problem !== undefined) {
      warnings.push(`the stored token cannot stay: ${check.problem}`);
      mac.push({ label: 'token', detail: `classic, in ${store.where.replace(/^this Mac's /, 'the ')} (replaced)` });
      token = undefined;
    } else if (check.days <= EXPIRY_WARNING_DAYS) {
      mac.push({ label: 'token', detail: `ends in ${check.days} days; a new one replaces it` });
      token = undefined;
    } else {
      packages = check.packages;
    }
  } else {
    mac.push({ label: 'token', detail: `classic, in ${store.where.replace(/^this Mac's /, 'the ')} (new)` });
  }
  // The keychain's entry from before niyam goes, but only where the current one holds the same token, read again before the delete.
  const leftover = leftoverToken(sys, store, agent);
  const replacing = token === undefined;
  const dropLeftover = !replacing && leftover?.same === true;
  if (dropLeftover) mac.push({ label: 'keychain', detail: `delete ${store.leftoverItem?.(agent) ?? 'the old entry'}: ${store.item(agent)} holds the same token` });

  // The key on GitHub: a new key is registered; an existing one unless GitHub lists it.
  const listedNow = async (): Promise<boolean> => {
    // An existing key has its public half: derived above, or in its file, which keyPairProblem found.
    const half = publicHalf ?? sys.read(`${paths.key}.pub`);
    // With no token that stays, the public list; when GitHub cannot say, the step after the yes asks again.
    return (await signingKeys(sys, agent, token).catch(() => [] as string[])).includes(keyBody(half));
  };
  const register = keyMissing || !(await listedNow());
  if (register) github.push({ label: 'signing key', detail: 'register' });

  const script = sessionScript(agent, id, paths, store);
  const session = !sys.exists(paths.session) ? 'new' : sys.read(paths.session) !== script ? 'updated' : undefined;
  if (session) mac.push({ label: 'session file', detail: session });

  const launcher = launcherPath(sys.home);
  const wanted = launcherScript(sys.runtime.node, sys.runtime.cli, cliCommand(sys, launcher));
  const writeLauncher = !sys.exists(launcher) || sys.read(launcher) !== wanted;
  if (writeLauncher) mac.push({ label: 'launcher', detail: home(launcher) });

  // The owner's credentials an agent session could reach: gh's logins and the saved git password go; keys stay the owner's.
  const found = exposure(sys, agent);
  for (const login of found.ghLogins) mac.push({ label: 'gh', detail: `sign out ${login}` });
  if (found.gitPassword) mac.push({ label: 'git password', detail: 'remove from the keychain' });
  const fixes: Finding[] = [...(packages ? [] : [packagesFinding(agent)]), ...keyFindings(found, sys.home)];
  // The folder before P-55, removed whole once the new one is written: its launcher, and any session file or record still in it.
  const oldDir = leftoverDir(sys);
  if (oldDir) mac.push({ label: 'old folder', detail: `move its session and lockout records to ${home(configDir(sys.home))}, then remove ${home(oldDir)}, its launcher and all in it` });
  const keptLeftover = (why: string): Finding => ({
    mark: '▲',
    text: `${store.leftoverItem?.(agent) ?? 'the old keychain entry'} stays: ${why}`,
    fix: `once nothing needs it, ${store.dropLeftoverCommand?.(agent) ?? 'delete it'}`,
  });
  // With a token that stays, a leftover holding another one stays, said now; with a new token, once it is stored.
  if (leftover !== undefined && !replacing && !leftover.same) fixes.push(keptLeftover(leftover.why));

  const end = (): number => {
    for (const line of findingLines(paint, 'Worth fixing', fixes)) io.out(line);
    io.out(bar);
    io.out(closing(paint, `${agent} is ready on this Mac`));
    return 0;
  };
  const head = [heading(paint, 'machine', agent), ...warnings.map((warning) => `${bar}  ! ${warning}`)];
  if (mac.length === 0 && github.length === 0) {
    io.out(head[0] as string);
    io.out(bar);
    io.out(`${paint.done('◇')}  This Mac is set up for ${agent}`);
    return end();
  }
  // Only a run with a question to ask needs a person at the terminal.
  if (!sys.tty && !yes && !dryRun) {
    io.err('machine: no terminal to ask in; pass --yes to go ahead without asking, or --dry-run to see the plan');
    return 1;
  }
  for (const line of planLines(paint, head, [
    { title: 'This Mac', items: mac },
    { title: `GitHub — as ${agent}`, items: github },
  ])) {
    io.out(line);
  }
  if (dryRun) {
    io.out(closing(paint, 'Dry run: nothing changed.'));
    return 0;
  }
  if (yes) io.out(`${paint.done('◇')}  Go ahead? Yes (--yes)`);
  else if (!(await sys.choose('Go ahead?'))) {
    io.out(closing(paint, 'Nothing changed.'));
    return 1;
  }

  if (keyMissing || publicHalf !== undefined) {
    const made = await runStep(sys, io, paint, 'signing key', async (out) => {
      if (publicHalf !== undefined) {
        sys.write(`${paths.key}.pub`, publicHalf);
        return true;
      }
      sys.mkdir(`${sys.home}/.ssh`);
      const made = sys.exec('ssh-keygen', ['-q', '-t', 'ed25519', '-C', `${agent} signing`, '-N', '', '-f', paths.key]);
      if (made.code !== 0) {
        out.err(`machine: ssh-keygen failed: ${made.stderr.trim()}`);
        return false;
      }
      const problem = keyPairProblem(sys, paths.key);
      if (problem) out.err(`machine: ${problem}; move it aside and run machine again to make a new key`);
      return !problem;
    });
    if (!made.ok) return 1;
  }

  if (!token) {
    const [first, ...rest] = tokenInstructions(agent);
    io.out(`${paint.done('◇')}  ${first}`);
    sys.open(TOKEN_PAGE);
    for (const line of rest) say(line);
    const entered = (await sys.askSecret(`${bar}  paste the token (hidden): `)).trim();
    const stored = await runStep(sys, io, paint, `token in ${store.where.replace(/^this Mac's /, 'the ')}`, async (out) => {
      const check = checkToken(entered, entered ? await tokenInfo(sys, entered) : undefined, agent, sys.now());
      // A new token has every scope the page ticks: only one stored before works without the packages scope.
      const problem = check.problem ?? (check.packages ? undefined : lacksScopes([PACKAGES_SCOPE]));
      if (problem !== undefined) {
        out.err(`machine: ${problem}`);
        return false;
      }
      if (!store.store(sys, agent, entered)) {
        out.err(`machine: ${store.where} did not take the token`);
        return false;
      }
      return true;
    });
    if (!stored.ok) return 1;
    token = entered;
  }

  if (register) {
    const mine = token;
    const publicKey = sys.read(`${paths.key}.pub`).trim();
    const listed = async (): Promise<boolean> => (await signingKeys(sys, agent, mine)).includes(keyBody(publicKey));
    // True when GitHub already lists it; otherwise the status GitHub's API answered the key with.
    const posted = await spinning(sys, 'signing key registered', async () =>
      (await listed())
        ? true
        : (await sys.http(`${API}/user/ssh_signing_keys`, { method: 'POST', token: mine, body: { title: `${CLI} signing`, key: publicKey } })).status,
    );
    if (posted !== true && posted !== 201) {
      io.out(`${paint.done('◇')}  signing key: add it in the browser, as ${agent}`);
      say(`GitHub's API refused (HTTP ${posted}); on the page this opened:`);
      say('New SSH key → Key type: Signing Key, and paste:');
      say(publicKey);
      sys.open(KEY_PAGE);
      await sys.ask(`${bar}  press Enter once it is added `);
    }
    const ok = await runStep(sys, io, paint, 'signing key registered', async (out) => {
      if (posted === true || (await listed())) return true;
      out.err(`machine: GitHub still does not list the key as ${agent}'s signing key`);
      return false;
    });
    if (!ok.ok) return 1;
  }

  if (session) {
    await runStep(sys, io, paint, 'session file', async () => {
      sys.mkdir(paths.gh);
      sys.write(paths.session, script, 0o600);
      return true;
    });
  }
  if (writeLauncher) {
    await runStep(sys, io, paint, 'launcher', async () => {
      sys.mkdir(launcher.slice(0, launcher.lastIndexOf('/')));
      sys.write(launcher, wanted, 0o755);
      return true;
    });
  }
  // Read again: the delete goes ahead only while both entries still hold the same token, and only as the plan said.
  const now = leftover === undefined ? undefined : leftoverToken(sys, store, agent);
  if (now !== undefined && !now.same) {
    if (dropLeftover || replacing) fixes.push(keptLeftover(now.why));
  } else if (now !== undefined && dropLeftover) {
    let why: string | undefined;
    await runStep(sys, io, paint, `${store.leftoverItem?.(agent) ?? 'old keychain entry'} deleted`, async () => (why = store.dropLeftover?.(sys, agent)) === undefined);
    if (why !== undefined) fixes.push(keptLeftover(why));
  } else if (now !== undefined) {
    fixes.push({ mark: '▲', text: `${store.leftoverItem?.(agent) ?? 'the old keychain entry'} holds the token just stored, and this run's plan did not delete it`, fix: 'niyam machine' });
  }
  if (oldDir) {
    const { ok } = await runStep(sys, io, paint, `${home(oldDir)} removed`, async () => {
      // A session started before 0.6.10 has its record there alone: without the copy it would lose its agent identity.
      moveLeftoverRecords(sys, oldDir);
      sys.remove(oldDir);
      return leftoverDir(sys) === undefined;
    });
    if (!ok) fixes.push({ mark: '▲', text: `${home(oldDir)}, niyam's folder before P-55, is still here`, fix: `rm -r ${home(oldDir)}` });
  }

  // Locking the owner away is hardening: what fails is worth fixing, and stops nothing.
  const signedOut: string[] = [];
  for (const login of found.ghLogins) {
    const tried: { problem?: string | undefined } = {};
    await runStep(sys, io, paint, `gh signed out of ${login}`, async () => !(tried.problem = signOut(sys, login)));
    if (tried.problem) fixes.push({ mark: '▲', text: `gh is still signed in as ${login}: ${tried.problem}`, fix: 'niyam machine' });
    else signedOut.push(login);
  }
  if (found.gitPassword) {
    const { ok } = await runStep(sys, io, paint, 'git password removed', async () => removeGitPassword(sys));
    if (!ok) fixes.push({ mark: '▲', text: `the saved git password for ${GITHUB_HOST} is still in the keychain`, fix: 'niyam machine' });
  }
  if (found.ghLogins.length > 0 || found.gitPassword) fixes.push(...recordMove(sys, agent, signedOut));
  return end();
}

/**
 * The package manager's command for the CLI on this shell's PATH, which
 * stays put when the CLI is upgraded; undefined when there is none, or when
 * this CLI runs from a checkout, whatever an installed one on PATH is.
 */
function cliCommand(sys: Sys, launcher: string): string | undefined {
  if (!sys.runtime.cli.includes('/node_modules/')) return undefined;
  const found = sys.exec('/bin/sh', ['-c', `command -v ${CLI}`]);
  const command = found.stdout.trim();
  return found.code === 0 && command.startsWith('/') && command !== launcher ? command : undefined;
}
