import { tarballName } from './names.ts';
import { createHash } from 'node:crypto';

import { launcherPath, launcherScript } from './agent.ts';
import { newKey, privateKeyText, publicLine, readPrivateKey } from './sshsig.ts';
import { ISSUE_TYPES } from './issue-types.ts';
import type { ExecResult, HttpResult, ServeAnswer, ServeRequest, Sys } from './types.ts';
import { packageVersion } from './version.ts';

export const HOME = '/home/u';
export const ROOT = '/repo';
export const AGENT = 'ExampleBot';
export const AGENT_ID = 42;
export const KEY = `${HOME}/.ssh/examplebot_signing`;
export const PUBLIC_KEY = 'ssh-ed25519 AAAAkey ExampleBot signing';
/** The fake's private key file: `ssh-keygen -y` derives the public half from it. */
export const PRIVATE_KEY = 'private:ssh-ed25519 AAAAkey';
export const TOKEN = 'ghp_good';

/**
 * The key a `NIYAM_SIGNING_KEY=<base64>` clipboard line holds, read back as
 * session-start reads it: its text and public line, or why it is no key.
 */
export function keyOnClipboard(line: string | undefined): { text: string; publicLine: string } | { problem: string } {
  const [name, value] = (line ?? '').split(/=(.*)/s);
  if (name !== 'NIYAM_SIGNING_KEY') return { problem: `the line sets ${name || 'nothing'}` };
  const text = Buffer.from(value ?? '', 'base64').toString('utf8');
  const read = readPrivateKey(text);
  return 'problem' in read ? read : { text, publicLine: publicLine(read) };
}

/**
 * Every write to the fake's disk from now on, removed later or not: each
 * file written, appended to, replaced or claimed, with what it held, and
 * each folder made, a temporary one included. A check on the files left at the end misses a write undone.
 */
export function diskWrites(sys: FakeSys): { path: string; data?: string }[] {
  const writes: { path: string; data?: string }[] = [];
  const write = sys.write.bind(sys);
  const append = sys.append.bind(sys);
  const replace = sys.replace.bind(sys);
  const claim = sys.claim.bind(sys);
  const mkdir = sys.mkdir.bind(sys);
  const tempDir = sys.tempDir.bind(sys);
  sys.write = (path, data, mode): void => {
    writes.push({ path, data });
    write(path, data, mode);
  };
  sys.append = (path, data): void => {
    writes.push({ path, data });
    append(path, data);
  };
  sys.replace = (path, data): void => {
    writes.push({ path, data });
    replace(path, data);
  };
  // A claim that finds the file there already creates nothing.
  sys.claim = (path): boolean => {
    const claimed = claim(path);
    if (claimed) writes.push({ path });
    return claimed;
  };
  sys.mkdir = (path): void => {
    writes.push({ path });
    mkdir(path);
  };
  sys.tempDir = (prefix): string => {
    const path = tempDir(prefix);
    writes.push({ path });
    return path;
  };
  return writes;
}

/**
 * A new unencrypted ed25519 key as an OpenSSH private key file, made in Node
 * at test time, so no key is kept in the repository: its text and public line.
 */
export function openSshKey(comment = 'test'): { pem: string; publicLine: string } {
  // niyam's own writer (#437), which sshsig.test.ts checks against real ssh-keygen.
  const key = newKey();
  return { pem: privateKeyText(key, comment), publicLine: publicLine(key) };
}
/** What GitHub answers about a classic token with every scope `machine` asks for. */
export const CLASSIC = {
  'x-oauth-scopes': 'repo, workflow, read:org, project, write:ssh_signing_key, read:packages',
  'github-authentication-token-expiration': '2027-01-28 12:00:00 UTC',
};
/** The same for a token stored before `machine` asked for read:packages (#795). */
export const NO_PACKAGES = { ...CLASSIC, 'x-oauth-scopes': 'repo, workflow, read:org, project, write:ssh_signing_key' };
/** The fake's clock: 2026-10-30, 90 days before CLASSIC's token ends. */
export const NOW = new Date('2026-10-30T12:00:00Z');
/** The node and CLI script the fake runs with. */
export const NODE = '/opt/node/bin/node';
export const CLI = '/opt/process-rules/dist/cli.js';
/** The sha256 every release's archive has, unless a test routes its release. */
export const RELEASE_SHA256 = 'ab'.repeat(32);
/** The commit the fake's release tags name, on main unless a test says otherwise. */
export const TAG_SHA = '5a'.repeat(20);
export const SETTINGS = JSON.stringify({ owner: 'example-owner', agent: AGENT });
/** The pull request GitHub opens for onboard's changes. */
export const PULL_URL = 'https://github.com/example-org/example-app/pull/7';

/** The fake's git object name for some contents. */
export function blobName(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

export interface Call {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeoutMs?: number;
  interactive?: boolean;
}

/** A Sys whose world is plain data; each test changes what it needs. */
export class FakeSys implements Sys {
  env: Record<string, string | undefined> = {};
  home = HOME;
  cwd = ROOT;
  runtime = { node: NODE, cli: CLI };
  platform = 'darwin';
  files = new Map<string, string>([[`${ROOT}/.github/niyam.json`, SETTINGS]]);
  /** Keychain items by "service/account". */
  keychain = new Map<string, string>();
  /** Keychain items, as service/account, that delete-generic-password leaves in place. */
  undeletable = new Set<string>();
  modes = new Map<string, number>();
  inRepo = true;
  origin = 'https://github.com/example-org/example-app.git';
  /** What `git ls-remote <url> HEAD` prints: an empty repository prints nothing. */
  remoteHead = 'f00d\tHEAD\n';
  /** The accounts `gh auth status` lists on github.com. */
  ghAccounts: string[] = [];
  /** Whether the macOS keychain holds a git password for github.com. */
  gitPassword = false;
  /** The token the owner's browser approval gives `gh auth login`; undefined when the owner turns it down. */
  ghToken: string | undefined;
  /** The token the owner's second approval gives `gh auth refresh`; undefined when the owner turns it down. */
  ghRefreshToken: string | undefined;
  /** The owner's own gh login in the macOS keychain, which gh reads before any GH_CONFIG_DIR's token; undefined: none. */
  ghKeychainToken: string | undefined;
  /**
   * The default branch's tip, by path in the repository; undefined: what this
   * checkout has, as when it is up to date.
   */
  tip: Map<string, string> | undefined;
  /** The files git's index was given in a temporary repository, by path, as onboard commits them. */
  committed = new Map<string, string>();
  /** The files onboard's commit deletes, by path. */
  deleted = new Set<string>();
  private objects = new Map<string, string>();
  /** The temporary folders made, and those removed. */
  temps: string[] = [];
  removed: string[] = [];
  /** Overrides for exec, by "command firstArg"; return undefined to fall through. */
  execOverride: (call: Call) => ExecResult | undefined = () => undefined;
  /** When the Claude desktop app started, as `ps` lists it; undefined while it is not running. */
  appStarted: Date | undefined;
  routes = new Map<string, HttpResult | (() => HttpResult)>();
  /** Routes by pattern, asked in order when no exact route matches: a handler's undefined passes the request on. */
  handlers: ((method: string, url: string, body: unknown) => HttpResult | undefined)[] = [];
  answers: string[] = [];
  secrets: string[] = [];
  calls: Call[] = [];
  requests: { url: string; method: string; token?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number }[] = [];
  opened: string[] = [];
  asked: string[] = [];

  constructor() {
    this.route('GET', '/users/ExampleBot', { status: 200, json: { id: AGENT_ID, login: AGENT } });
    this.route('GET', '/user', { status: 401, json: null });
    this.route('GET', '/users/ExampleBot/ssh_signing_keys', { status: 200, json: [] });
    this.route('GET', '/user/ssh_signing_keys', { status: 200, json: [] });
    // The agent's signing keys with their titles: it has its cloud signing key already, unless a test routes them.
    // Listed without its public half, so onboard pins nothing (#447) and other tests' plans stay as they are: the
    // pin's own tests route the whole entry.
    this.route('GET', '/user/ssh_signing_keys?per_page=100', { status: 200, json: [{ id: 3, title: 'niyam cloud signing', created_at: '2026-11-16T00:00:00Z' }] });
    this.route('POST', '/repos/example-org/example-app/pulls', { status: 201, json: { number: 7, html_url: PULL_URL, node_id: 'PR_7' } });
    // No onboard pull request is open yet, from its branch or the one before P-56.
    this.route('GET', '/repos/example-org/example-app/pulls?state=open&head=example-org:niyam/onboard', { status: 200, json: [] });
    this.route('GET', '/repos/example-org/example-app/pulls?state=open&head=example-org:process-rules/onboard', { status: 200, json: [] });
    // The organisation has its board app already, with its secrets shared with selected repositories and installed on
    // all of them, unless a test routes them: onboard shares both with the repository, with no browser.
    this.route('GET', '/orgs/example-org/actions/secrets?per_page=100&page=1', { status: 200, json: { secrets: [{ name: 'NIYAM_BOARD_APP_ID' }, { name: 'NIYAM_BOARD_APP_KEY' }] } });
    // The repository has no secrets of its own, unless a test routes them.
    this.route('GET', '/repos/example-org/example-app/actions/secrets?per_page=100&page=1', { status: 200, json: { secrets: [] } });
    this.route('GET', '/orgs/example-org/installations?per_page=100&page=1', { status: 200, json: { installations: [{ id: 77, app_slug: 'niyam-board-example-org', repository_selection: 'all' }] } });
    this.handlers.push((method, url) =>
      method === 'PUT' && /\/orgs\/example-org\/actions\/secrets\/NIYAM_BOARD_APP_(ID|KEY)\/repositories\/\d+$/.test(url) ? { status: 204, json: null } : undefined,
    );
    // The organisation's issue types are the work model's alone, unless a test routes them.
    this.route('GET', '/orgs/example-org/issue-types?per_page=100&page=1', {
      status: 200,
      json: ISSUE_TYPES.map((type, index) => ({ id: index + 1, ...type, is_enabled: true })),
    });
  }

  route(method: string, path: string, result: HttpResult | (() => HttpResult)): this {
    this.routes.set(`${method} ${path.startsWith('https://') ? path : `https://api.github.com${path}`}`, result);
    return this;
  }

  /** The machine as `machine` leaves it: key, token, registered key. */
  ready(): this {
    this.files.set(KEY, PRIVATE_KEY);
    this.files.set(`${KEY}.pub`, `${PUBLIC_KEY}\n`);
    this.setToken(AGENT, TOKEN);
    this.acceptToken(TOKEN, AGENT);
    this.files.set(launcherPath(HOME), launcherScript(NODE, CLI));
    for (const path of ['/users/ExampleBot/ssh_signing_keys', '/user/ssh_signing_keys']) {
      this.route('GET', path, { status: 200, json: [{ key: 'ssh-ed25519 AAAAkey' }] });
    }
    return this;
  }

  /** The agent token as `machine` stores it: service niyam. */
  setToken(account: string, token: string): this {
    this.keychain.set(`niyam/${account}`, token);
    return this;
  }

  token(account: string): string | undefined {
    return this.keychain.get(`niyam/${account}`);
  }

  /** GitHub's `/user` answers `token` as `login`, with the account's `id` when one is given. */
  acceptToken(token: string, login: string, headers: Record<string, string> = CLASSIC, id?: unknown): this {
    const previous = this.routes.get('GET https://api.github.com/user');
    this.routes.set('GET https://api.github.com/user', () => {
      const last = this.requests.at(-1);
      if (last?.token === token) return { status: 200, json: id === undefined ? { login } : { id, login }, headers };
      return typeof previous === 'function' ? previous() : previous ?? { status: 401, json: null };
    });
    return this;
  }

  exec(
    command: string,
    args: readonly string[],
    options: { cwd?: string; env?: Record<string, string | undefined>; input?: string; timeoutMs?: number; interactive?: boolean } = {},
  ): ExecResult {
    const call: Call = { command, args, ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.env ? { env: options.env } : {}), ...(options.input ? { input: options.input } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}), ...(options.interactive ? { interactive: true } : {}) };
    this.calls.push(call);
    const override = this.execOverride(call);
    if (override) return override;
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    const fail = (stderr = 'failed'): ExecResult => ({ code: 1, stdout: '', stderr });
    // The launcher machine writes.
    if (command === launcherPath(HOME)) return this.files.has(command) ? ok('0.0.0\n') : fail('not found');
    // The temporary repository onboard commits its changes in.
    if (command === 'git' && args.slice(0, 3).join(' ') === 'rev-parse --verify -q') {
      const path = (args[3] ?? '').replace(/^FETCH_HEAD:/, '');
      const text = this.tip ? this.tip.get(path) : this.files.get(`${ROOT}/${path}`);
      return text === undefined ? fail('') : ok(`${blobName(text)}\n`);
    }
    if (command === 'git' && args[0] === 'hash-object') {
      const name = blobName(options.input ?? '');
      if (args.includes('-w')) this.objects.set(name, options.input ?? '');
      return ok(`${name}\n`);
    }
    if (command === 'git' && args[0] === 'update-index' && args[1] === '--force-remove') {
      this.deleted.add(args[2] ?? '');
      return ok();
    }
    if (command === 'git' && args[0] === 'update-index') {
      const [, name = '', path = ''] = (args.at(-1) ?? '').split(',');
      this.committed.set(path, this.objects.get(name) ?? '');
      return ok();
    }
    if (command === 'git' && args[0] === 'read-tree') return ok();
    if (command === 'git' && args[0] === 'write-tree') return ok('tree1\n');
    if (command === 'git' && args[1] === '--git-path') return this.inRepo ? ok(`.git/${args[2]}\n`) : fail('not a git repository');
    if (command === 'git' && args.includes('--git-common-dir')) return this.inRepo ? ok(`${ROOT}/.git\n`) : fail('not a git repository');
    if (command === 'git' && args[0] === 'rev-parse') return this.inRepo ? ok(`${ROOT}\n`) : fail();
    // The repo's files under ROOT whose path ends in a `:(glob)**/<path>` given.
    if (command === 'git' && args[0] === 'ls-files') {
      if (!this.inRepo) return fail('not a git repository');
      const tails = args.slice(args.indexOf('--') + 1).map((spec) => spec.replace(':(glob)**/', ''));
      const paths = [...this.files.keys()].filter((path) => path.startsWith(`${ROOT}/`)).map((path) => path.slice(ROOT.length + 1));
      return ok(paths.filter((path) => tails.some((tail) => path === tail || path.endsWith(`/${tail}`))).map((path) => `${path}\0`).join(''));
    }
    if (command === 'gh' && args.slice(0, 2).join(' ') === 'auth logout') {
      const login = args[args.indexOf('-u') + 1];
      this.ghAccounts = this.ghAccounts.filter((account) => account !== login);
      return ok();
    }
    if (command === 'gh' && args.slice(0, 2).join(' ') === 'auth status') {
      // gh writes the accounts to stderr when one of them fails, as old versions always did.
      const lines = this.ghAccounts.map((account, i) =>
        i === 1 ? `  X Failed to log in to github.com account ${account} (keyring)` : `  ✓ Logged in to github.com account ${account} (keyring)`,
      );
      return { code: 0, stdout: lines.slice(0, 1).join('\n'), stderr: lines.slice(1).join('\n') };
    }
    // gh keeps its login in GH_CONFIG_DIR; the owner's own folder, ~/.config/gh, holds none.
    const ghHosts = `${options.env?.GH_CONFIG_DIR ?? `${HOME}/.config/gh`}/hosts.yml`;
    // As gh 2.105.0 writes hosts.yml with --insecure-storage: the token under the user, and copied to the host's own
    // oauth_token only when the keychain holds none for that user.
    const hostsFile = (token: string): string =>
      `github.com:\n    users:\n        example-owner:\n            oauth_token: ${token}\n    git_protocol: ssh\n${this.ghKeychainToken ? '' : `    oauth_token: ${token}\n`}    user: example-owner\n`;
    if (command === 'gh' && args.slice(0, 2).join(' ') === 'auth login') {
      if (!this.ghToken) return fail('authentication cancelled');
      this.files.set(ghHosts, hostsFile(this.ghToken));
      return ok();
    }
    if (command === 'gh' && args.slice(0, 2).join(' ') === 'auth refresh') {
      if (!this.files.has(ghHosts)) return fail('not logged in to any hosts');
      if (!this.ghRefreshToken) return fail('authentication cancelled');
      this.files.set(ghHosts, hostsFile(this.ghRefreshToken));
      return ok();
    }
    if (command === 'gh' && args.slice(0, 2).join(' ') === 'auth token') {
      // gh reads the keychain first, whatever GH_CONFIG_DIR says (#755).
      const token = this.ghKeychainToken ?? /oauth_token: (\S+)/.exec(this.files.get(ghHosts) ?? '')?.[1];
      return token ? ok(`${token}\n`) : fail('no oauth token found for github.com');
    }
    if (command === '/usr/bin/security' && args[0] === 'find-internet-password') return this.gitPassword ? ok() : fail('not found');
    if (command === 'git' && args[0] === 'credential-osxkeychain') {
      if (options.input?.includes('host=github.com')) this.gitPassword = false;
      return ok();
    }
    // An SSH key with no passphrase: its file starts "open:".
    if (command === 'ssh-keygen' && args[1] === '-P') return this.files.get(args[4] ?? '')?.startsWith('open:') ? ok() : fail('incorrect passphrase');
    if (command === 'git' && args[0] === 'remote') return ok(`${this.origin}\n`);
    if (command === 'git' && args.join(' ') === 'config --get remote.origin.url') return ok(`${this.origin}\n`);
    // As the agent session's credential helper does: the token in GH_TOKEN, else nothing.
    if (command === 'git' && args.join(' ') === 'credential fill') {
      const token = options.env?.GH_TOKEN;
      return token ? ok(`protocol=https\nhost=github.com\nusername=x\npassword=${token}\n`) : fail('terminal prompts disabled');
    }
    if (command === 'git' && args[0] === 'commit-tree') return ok('abc123\n');
    if (command === 'git' && args[0] === 'ls-remote') return ok(this.remoteHead);
    // The test commit's other git steps; anything else fails, so an unexpected call shows.
    if (command === 'git' && args.join(' ') === 'init -q') return ok();
    if (command === 'git' && args.slice(0, 2).join(' ') === 'fetch -q') return ok();
    if (command === 'git' && args.slice(0, 2).join(' ') === 'push -q') return ok();
    if (command === 'mktemp') return ok('/tmp/verify\n');
    if (command === 'ps') {
      const app = this.appStarted ? `${lstart(this.appStarted)}     /Applications/Claude.app/Contents/MacOS/Claude\n` : '';
      return ok(`${lstart(new Date(0))}     /sbin/launchd\n${app}${lstart(NOW)}     /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper\n`);
    }
    if (command === 'rm') return ok();
    if (command === 'ssh-keygen' && args[0] === '-y') {
      const body = /^private:(.*)$/.exec(this.files.get(args[2] ?? '') ?? '')?.[1];
      return body ? ok(`${body}\n`) : fail('invalid format');
    }
    if (command === 'ssh-keygen') {
      const path = args[args.indexOf('-f') + 1] ?? '';
      this.files.set(path, PRIVATE_KEY);
      this.files.set(`${path}.pub`, `${PUBLIC_KEY}\n`);
      return ok();
    }
    if (command === '/usr/bin/security' && args[0] === 'find-generic-password') {
      const token = this.keychain.get(`${args[args.indexOf('-s') + 1] ?? ''}/${args[args.indexOf('-a') + 1] ?? ''}`);
      // security's own exit code for an item the keychain does not have.
      return token ? ok(`${token}\n`) : { code: 44, stdout: '', stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' };
    }
    if (command === '/usr/bin/security' && args[0] === 'delete-generic-password') {
      const item = `${args[args.indexOf('-s') + 1] ?? ''}/${args[args.indexOf('-a') + 1] ?? ''}`;
      if (this.undeletable.has(item) || !this.keychain.has(item)) return fail('not deleted');
      this.keychain.delete(item);
      return ok();
    }
    if (command === '/usr/bin/security' && args[0] === '-i') {
      // One add-generic-password per line, as `security -i` reads them.
      for (const match of (options.input ?? '').matchAll(/-s (\S+) -a (\S+) -w (\S+)/g)) {
        if (match[1] && match[2] && match[3]) this.keychain.set(`${match[1]}/${match[2]}`, match[3]);
      }
      return ok();
    }
    return fail(`unexpected ${command}`);
  }

  exists(path: string): boolean {
    return this.files.has(path);
  }

  read(path: string): string {
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`ENOENT ${path}`);
    return data;
  }

  write(path: string, data: string, mode?: number): void {
    this.files.set(path, data);
    if (mode !== undefined) this.modes.set(path, mode);
  }

  append(path: string, data: string): void {
    this.files.set(path, (this.files.get(path) ?? '') + data);
  }

  dirs: string[] = [];
  list(path: string): string[] {
    const prefix = `${path}/`;
    // Files directly in the folder, and folders named by the files below it.
    const names = [...this.files.keys(), ...this.dirs]
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length).split('/')[0] as string);
    return [...new Set(names)];
  }

  mkdir(path: string): void {
    this.dirs.push(path);
  }

  /** The fake has no links: a path leaves the toplevel only by its name. */
  confine(root: string, path: string): void {
    if (!path.startsWith(`${root}/`)) throw new Error(`refused to write ${path}: it leads outside the git toplevel ${root}`);
  }

  tempDir(prefix = '/tmp/niyam-'): string {
    const dir = `${prefix}${this.temps.length + 1}`;
    this.temps.push(dir);
    this.dirs.push(dir);
    return dir;
  }

  remove(path: string): void {
    this.removed.push(path);
    for (const name of this.files.keys()) {
      if (name === path || name.startsWith(`${path}/`)) {
        this.files.delete(name);
        this.modes.delete(name);
      }
    }
    this.dirs = this.dirs.filter((dir) => dir !== path && !dir.startsWith(`${path}/`));
  }

  /** When each file last changed, where a test set one; others read as now. */
  mtimes = new Map<string, Date>();
  claim(path: string): boolean {
    if (this.files.has(path)) return false;
    this.files.set(path, '');
    return true;
  }

  modified(path: string): Date | undefined {
    return this.files.has(path) ? (this.mtimes.get(path) ?? this.now()) : undefined;
  }

  replaced: string[] = [];
  replace(path: string, data: string): void {
    this.replaced.push(path);
    this.files.set(path, data);
  }

  detached: { command: string; args: readonly string[]; cwd: string; log: string }[] = [];
  detach(command: string, args: readonly string[], options: { cwd: string; log: string }): void {
    this.detached.push({ command, args, cwd: options.cwd, log: options.log });
  }

  http(url: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<HttpResult> {
    const method = options.method ?? 'GET';
    this.requests.push({
      url,
      method,
      ...(options.token ? { token: options.token } : {}),
      ...(options.body ? { body: options.body } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    // GitHub finds a login in /users/ paths in any case, and answers with its own spelling.
    const wanted = `${method} ${url}`;
    const route =
      this.routes.get(wanted) ??
      (url.includes('/users/')
        ? [...this.routes].find(([key]) => key.toLowerCase() === wanted.toLowerCase())?.[1]
        : undefined);
    // A route or a handler may throw, as fetch rejects when its time runs out.
    try {
      const handled = route ?? this.handlers.reduce<HttpResult | undefined>((found, handler) => found ?? handler(method, url, options.body), undefined);
      return Promise.resolve(typeof handled === 'function' ? handled() : handled ?? this.unrouted(url));
    } catch (error) {
      return Promise.reject(error as Error);
    }
  }

  /** The repository's owner's account type, which a check reads when no test routes the repository. */
  ownerType: 'Organization' | 'User' = 'Organization';
  private unrouted(url: string): HttpResult {
    const release = /^https:\/\/api\.github\.com\/repos\/veda-hq\/niyam\/releases\/tags\/v(.+)$/.exec(url);
    // The newest release is the one this checkout builds, unless a test routes it.
    if (url === 'https://api.github.com/repos/veda-hq/niyam/releases/latest') {
      const version = packageVersion();
      return { status: 200, json: { tag_name: `v${version}`, assets: [{ name: tarballName(version) }] } };
    }
    // Every release tag is on main, unless a test routes its comparison.
    if (/^https:\/\/api\.github\.com\/repos\/veda-hq\/niyam\/compare\/refs\/tags\/v[^/]+\.\.\.refs\/heads\/main\?per_page=1$/.test(url)) return { status: 200, json: { status: 'ahead', base_commit: { sha: TAG_SHA } } };
    if (release) return { status: 200, json: { assets: [{ name: tarballName(release[1] as string), digest: `sha256:${RELEASE_SHA256}` }] } };
    if (url === 'https://api.github.com/repos/example-org/example-app') return { status: 200, json: { owner: { login: 'example-org', type: this.ownerType } } };
    if (url === 'https://api.github.com/users/example-org') return { status: 200, json: { login: 'example-org', type: this.ownerType } };
    // The organisation has this repository alone, and no open issue with no type, unless a test routes them.
    if (url === 'https://api.github.com/orgs/example-org/repos?type=all&per_page=100&page=1') return { status: 200, json: [{ full_name: 'example-org/example-app' }] };
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/issues\?type=none&state=open&per_page=100&page=1$/.test(url)) return { status: 200, json: [] };
    // No closed issue keeps needs-owner, unless a test routes them.
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/issues\?state=closed&labels=needs-owner&per_page=100&page=1$/.test(url)) return { status: 200, json: [] };
    // A branch has no pull request, so a push to it is no push to a retired branch, unless a test routes them.
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/pulls\?head=[^&]+&state=all&per_page=20$/.test(url)) return { status: 200, json: [] };
    return { status: 404, json: { message: 'Not Found' } };
  }

  stdin = '';
  readStdin(): string {
    return this.stdin;
  }

  ask(question: string): Promise<string> {
    this.asked.push(question);
    return Promise.resolve(this.answers.shift() ?? '');
  }

  askSecret(question: string): Promise<string> {
    this.asked.push(question);
    return Promise.resolve(this.secrets.shift() ?? '');
  }

  /** Whether a person is at the terminal; onboard asks its question only there. */
  tty = true;
  /** The yes-or-no choices asked, in order; each takes the next of `answers`, yes when it starts with y. */
  chosen: string[] = [];
  choose(question: string): Promise<boolean> {
    this.chosen.push(question);
    return Promise.resolve(/^y/i.test(this.answers.shift() ?? ''));
  }

  /** The spinners shown, by label, and how many are still turning. */
  spun: string[] = [];
  spinning = 0;
  spin(label: string): { stop(): void } {
    this.spun.push(label);
    this.spinning++;
    let stopped = false;
    return {
      stop: () => {
        if (!stopped) this.spinning--;
        stopped = true;
      },
    };
  }

  /** What gh prints during the browser sign-in, as gh 2.103 does with its output not a terminal. */
  ghSignInLines = [
    '',
    '! One-time code (1881-F156) copied to clipboard',
    'Open this URL to continue in your web browser: https://github.com/login/device',
  ];
  /** What gh prints once the sign-in has finished. */
  ghSignedInLines = [
    '✓ Authentication complete.',
    '- gh config set -h github.com git_protocol ssh',
    '✓ Configured git protocol',
    '! Authentication credentials saved in plain text',
    '✓ Logged in as example-owner',
  ];
  converse(
    command: string,
    args: readonly string[],
    options: { cwd?: string; env?: Record<string, string | undefined> },
    line: (text: string) => void,
  ): Promise<number> {
    const result = this.exec(command, args, { ...options, interactive: true });
    if (command === 'gh' && args[1] === 'login') for (const text of [...this.ghSignInLines, ...(result.code === 0 ? this.ghSignedInLines : [])]) line(text);
    if (command === 'gh' && args[1] === 'refresh') for (const text of [...this.ghSignInLines, ...(result.code === 0 ? ['✓ Authentication complete.'] : [])]) line(text);
    for (const output of [result.stdout, result.stderr]) for (const text of output.split('\n').filter(Boolean)) line(text);
    return Promise.resolve(result.code);
  }

  open(url: string): void {
    this.opened.push(url);
    this.browse(url);
  }

  /** What the browser does at each URL opened: by default, nothing. */
  browse: (url: string) => void = () => {};
  /** The pages served on 127.0.0.1, while they are; and how many times serving was closed. */
  served: ((request: ServeRequest) => Promise<ServeAnswer>) | undefined;
  servedClosed = 0;
  /** The port the fake serves on. */
  static readonly PORT = 47001;
  serve(handle: (request: ServeRequest) => Promise<ServeAnswer>): Promise<{ port: number; close(): void }> {
    this.served = handle;
    return Promise.resolve({
      port: FakeSys.PORT,
      close: () => {
        this.served = undefined;
        this.servedClosed++;
      },
    });
  }

  /** A browser's GET of a page served on 127.0.0.1, by its URL. */
  visit(url: string): Promise<ServeAnswer> {
    const parsed = new URL(url);
    if (!this.served) return Promise.resolve({ status: 0, body: 'nothing serves there' });
    return this.served({ path: parsed.pathname, query: Object.fromEntries(parsed.searchParams) });
  }

  /** The Ctrl-C handlers on now; interrupt() calls them, as a Ctrl-C at the terminal does. */
  interrupts: (() => void)[] = [];
  onInterrupt(handler: () => void): () => void {
    this.interrupts.push(handler);
    return () => {
      this.interrupts = this.interrupts.filter((on) => on !== handler);
    };
  }

  interrupt(): void {
    for (const handler of [...this.interrupts]) handler();
  }

  now(): Date {
    return NOW;
  }

  slept: number[] = [];
  sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    return Promise.resolve();
  }
}

/** gh's error when GitHub could not start the browser sign-in, as onboard showed it on 2026-12-03. */
export const REQUEST_FAILED = 'failed to authenticate via web browser: The request failed to be processed, please try again (request_failed)';

/** GitHub answering `gh auth <step>` with request_failed the first `times` times, before gh has a one-time code to print. */
export function requestFails(sys: FakeSys, step: 'login' | 'refresh', times = 1): void {
  const inner = sys.execOverride;
  const lines = sys.ghSignInLines;
  let left = times;
  sys.execOverride = (call) => {
    if (call.command !== 'gh' || call.args[1] !== step) return inner(call);
    const fails = left-- > 0;
    sys.ghSignInLines = fails ? [] : lines;
    return fails ? { code: 1, stdout: '', stderr: `${REQUEST_FAILED}\n` } : inner(call);
  };
}

export function capture(): { out: string[]; err: string[]; io: { out(line: string): void; err(line: string): void } } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } };
}

/** A hand-off brief draft, its fields replaced or added from `fields` (an empty one left out), and `extra` after its sections. */
export function draft(fields: Record<string, string> = {}, extra = ''): string {
  const all: Record<string, string> = {
    slug: 'flaky-lint',
    title: 'The lint stage fails on a file this branch never touched',
    'discovered-on': 'feature/a',
    blocking: 'no',
    status: 'open',
    'blamed-paths': '\n  - tools/lint.sh',
    ...fields,
  };
  const front = Object.entries(all)
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}:${value.startsWith('\n') ? '' : ' '}${value}`)
    .join('\n');
  return [
    '---',
    '# A comment the issue leaves out.',
    front,
    '---',
    '## What happened',
    '```',
    '$ pnpm lint',
    'tools/lint.sh: line 3: unbound variable',
    '```',
    '## Why this is not caused by the originating branch',
    'The branch changes only src/a.ts.',
    '## Hypothesis (UNVERIFIED)',
    'The script reads an unset variable.',
    '## What the receiving session must verify first',
    'Run it on main.',
    '## Sequencing',
    'Before the next push.',
    extra,
  ].join('\n');
}

/** How `ps -o lstart` prints a start time, in local time. */
function lstart(date: Date): string {
  const [day, month, dayOfMonth = '', year] = date.toDateString().split(' ');
  return `${day} ${month} ${dayOfMonth.padStart(2)} ${date.toTimeString().slice(0, 8)} ${year}`;
}
