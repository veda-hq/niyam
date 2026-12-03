import { API, publicRead, rateLimited, sameLogin } from './agent.ts';
import type { Feature } from './features.ts';
import type { Sys } from './types.ts';
import { GITHUB_HOST } from './host.ts';

/** The owner's GitHub token for one run, held in memory only. */
export interface OwnerToken {
  login: string;
  token: string;
  /** The scopes GitHub reports the token has. */
  scopes: string[];
}

/**
 * The scopes beyond gh's own (repo, read:org, gist) that a run turning
 * `features` on needs from the owner: projects for the board, and issue
 * types, an organisation setting, when the repository is an organisation's.
 */
export function ownerScopes(features: readonly Feature[], organisation: boolean): string[] {
  if (!features.includes('board')) return [];
  return organisation ? ['project', 'admin:org'] : ['project'];
}

/**
 * Whether GitHub names the account an organisation; throws when GitHub will
 * not say, naming its rate limit when that is why. Asked with `token`, which
 * every caller passes or says it has none of: with none, the read shares the
 * 60 an hour every request from this address has (#546).
 */
export async function isOrganisation(sys: Sys, login: string, token: string | undefined): Promise<boolean> {
  const { answer, token: used } = await publicRead(sys, `${API}/users/${login}`, token);
  const type = (answer.json as { type?: unknown } | null)?.type;
  if (answer.status === 200 && typeof type === 'string') return type === 'Organization';
  const limited = rateLimited(answer, used);
  throw new Error(`cannot tell whether ${login} is an organisation${limited ? `: ${limited}` : ` (HTTP ${answer.status})`}`);
}

/** gh's lines from a sign-in that tell the owner nothing they need: its sign-in tips and the setup it did in the temporary folder. */
const GH_CHATTER = [/Authentication complete/i, /git_protocol/, /Configured git protocol/i, /plain text/i, /Logged in as/i, /^Did you know/i, /^Tip\b/i];
/** A device flow's one-time code, as gh prints it: "XXXX-XXXX". */
const ONE_TIME_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/;

/**
 * What to do with each line gh prints during a browser sign-in, its output
 * not a terminal: the one-time code and the link go to `show`, the link also
 * opens in the browser, gh's tips and notes on its own setup are dropped, and
 * any other line, its errors included, is shown as gh wrote it.
 */
export function signInLines(sys: Sys, show: (line: string) => void): (raw: string) => void {
  return (raw) => {
    const line = raw.trim();
    const oneTime = ONE_TIME_CODE.exec(line)?.[0];
    const url = /https:\/\/\S+/.exec(line)?.[0];
    if (oneTime) show(`one-time code ${oneTime}${/clipboard/i.test(line) ? ' (copied)' : ''}`);
    else if (url && /browser/i.test(line)) {
      show(`approve it at ${url}`);
      sys.open(url);
    } else if (line && !GH_CHATTER.some((chatter) => chatter.test(line))) show(line);
  };
}

/** GitHub's "please try again", as gh prints it. */
const REQUEST_FAILED = /\(request_failed\)/;
/** How long to wait before asking GitHub again. */
const REQUEST_AGAIN_MS = 3000;

/**
 * Runs one browser approval, `gh` with `args`, its lines read by
 * `signInLines`, and returns gh's exit code. When GitHub answers
 * `request_failed` before it gives a one-time code, the owner has had nothing
 * to approve, so this waits and runs it once more (#766), unless `stopped`.
 */
export async function approval(
  sys: Sys,
  args: readonly string[],
  env: Record<string, string | undefined>,
  show: (line: string) => void,
  stopped: () => boolean = () => false,
): Promise<number> {
  const lines = signInLines(sys, show);
  let asked = false;
  let failed = false;
  const code = await sys.converse('gh', args, { env }, (raw) => {
    asked ||= ONE_TIME_CODE.test(raw);
    failed ||= REQUEST_FAILED.test(raw);
    lines(raw);
  });
  if (asked || !failed) return code;
  show('GitHub could not start the sign-in; trying once more');
  await sys.sleep(REQUEST_AGAIN_MS);
  return stopped() ? code : sys.converse('gh', args, { env }, lines);
}

/**
 * Signs the owner in to GitHub for this run alone: one browser approval
 * through `gh auth login --web`, into a fresh temporary gh folder with no
 * token from the environment, and the token read back from that folder.
 * The folder is deleted before this returns, whatever happens, so the
 * owner's own gh config and keychain are never read or written, and
 * nothing is left signed in. Returns why it failed instead of a token.
 *
 * gh's output is read rather than shown: with it not a terminal, gh prints
 * the one-time code and the link instead of asking for Enter, so `show` gets
 * the code, and the link, which this opens in the browser; gh's tips and
 * notes about its own setup are dropped, and any other line, its errors
 * included, is shown as gh wrote it.
 *
 * The token is read from the folder's own `hosts.yml` (`folderToken`), never
 * through `gh auth token`: gh resolves a user's token from the keychain
 * first, whatever GH_CONFIG_DIR says, so the owner's own gh login would
 * stand in for the one just approved (#755).
 *
 * When a scope the run needs is still missing, this asks for it once more
 * with `gh auth refresh` in the same folder, a second approval shown and
 * opened as the first, and reads the token again (#744). When that one does
 * not finish, the first token stands, and the caller names what it lacks.
 */
export async function signInOnce(sys: Sys, scopes: readonly string[], show: (line: string) => void = () => {}): Promise<OwnerToken | { problem: string }> {
  const dir = sys.tempDir();
  try {
    const env = {
      ...sys.env,
      GH_CONFIG_DIR: dir,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GH_ENTERPRISE_TOKEN: undefined,
      GITHUB_ENTERPRISE_TOKEN: undefined,
      GH_HOST: undefined,
      // Should gh offer to set up git, it would change this file, not the owner's.
      GIT_CONFIG_GLOBAL: `${dir}/gitconfig`,
    };
    // SSH as the protocol, with no key, keeps gh from asking to set up git's credentials.
    const args = ['auth', 'login', '--web', '-h', GITHUB_HOST, '-p', 'ssh', '--skip-ssh-key', '--insecure-storage'];
    const code = await approval(sys, [...args, ...(scopes.length > 0 ? ['-s', scopes.join(',')] : [])], env, show);
    if (code !== 0) return { problem: 'the GitHub sign-in in the browser did not finish' };
    const signed = await signedIn(sys, dir);
    if ('problem' in signed) return signed;
    const missing = scopes.filter((scope) => !signed.scopes.includes(scope));
    if (missing.length === 0) return signed;
    show(`GitHub left out ${missing.join(', ')}; approve once more to add them`);
    // gh keeps the token's scopes and adds these; -h lets it run with its output not a terminal.
    // --insecure-storage keeps the token in this folder: without it gh writes it to the owner's keychain (#751).
    const again = await approval(sys, ['auth', 'refresh', '-h', GITHUB_HOST, '-s', missing.join(','), '--insecure-storage'], env, show);
    return again === 0 ? await signedIn(sys, dir) : signed;
  } finally {
    sys.remove(dir);
  }
}

/**
 * The token gh wrote to `dir`'s `hosts.yml` with --insecure-storage, or
 * undefined when it holds none or more than one. gh 2.105.0 writes it under
 * the user (`users: <login>: oauth_token:`), and copies it to the host's own
 * `oauth_token:` only when the keychain holds no token for that user; any
 * token there is the same one.
 */
export function folderToken(sys: Sys, dir: string): string | undefined {
  const hosts = `${dir}/hosts.yml`;
  if (!sys.exists(hosts)) return undefined;
  const tokens = new Set([...sys.read(hosts).matchAll(/^\s*oauth_token:\s*(\S+)\s*$/gm)].map((found) => found[1] as string));
  return tokens.size === 1 ? [...tokens][0] : undefined;
}

/**
 * `folderToken`, also written as the host's own `oauth_token:` in `dir`'s
 * `hosts.yml` when gh left it out, so every gh run in the folder uses it:
 * gh reads that line before the keychain (go-gh's `TokenFromEnvOrConfig`),
 * and gh leaves it out when the keychain holds the owner's own login (#755).
 * Undefined when the folder holds no single token, or the line cannot be
 * written under the host's own line.
 */
export function pinFolderToken(sys: Sys, dir: string): string | undefined {
  const token = folderToken(sys, dir);
  if (!token) return undefined;
  const hosts = `${dir}/hosts.yml`;
  const held = sys.read(hosts);
  if (/^ {4}oauth_token:/m.test(held)) return token;
  // gh's hosts.yml opens with the host's own line.
  const pinned = held.replace(`${GITHUB_HOST}:\n`, `${GITHUB_HOST}:\n    oauth_token: ${token}\n`);
  if (!pinned.startsWith(`${GITHUB_HOST}:\n    oauth_token: `)) return undefined;
  sys.write(hosts, pinned, 0o600);
  return token;
}

/** The token in `dir`, pinned there, the login GitHub knows it as and its scopes, else why not. */
async function signedIn(sys: Sys, dir: string): Promise<OwnerToken | { problem: string }> {
  const token = pinFolderToken(sys, dir);
  if (!token) return { problem: 'gh did not hand over the token from the sign-in' };
  const me = await sys.http(`${API}/user`, { token });
  const login = (me.json as { login?: unknown } | null)?.login;
  if (me.status !== 200 || typeof login !== 'string') return { problem: `GitHub did not accept the token from the sign-in (HTTP ${me.status})` };
  const granted = (me.headers?.['x-oauth-scopes'] ?? '').split(',').map((scope) => scope.trim()).filter(Boolean);
  return { login, token, scopes: granted };
}

/** The token when the sign-in was the owner's and has every scope, else why not. */
export function asOwner(signed: OwnerToken | { problem: string }, owner: string, scopes: readonly string[]): string | { problem: string } {
  if ('problem' in signed) return signed;
  if (!sameLogin(signed.login, owner)) {
    return { problem: `the browser signed in to GitHub as ${signed.login}, not the owner ${owner}; sign in to ${GITHUB_HOST} there as ${owner} and run it again` };
  }
  const missing = scopes.filter((scope) => !signed.scopes.includes(scope));
  if (missing.length > 0) return { problem: `the GitHub sign-in did not grant ${missing.join(', ')}` };
  return signed.token;
}
