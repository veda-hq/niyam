import { KEYCHAIN, type TokenStore, tokenStore } from './token-store.ts';
import type { Finding } from './layout.ts';
import type { HttpResult, Sys } from './types.ts';
import { GITHUB_API, GITHUB_HOST_RE, GITHUB_NOREPLY, GITHUB_SSH, GITHUB_SSH_443, GITHUB_WEB } from './host.ts';
import { AGENT_VAR, CLI, CONFIG_DIR } from './names.ts';

/** The adopting repo's settings file, written by `onboard`. */
export const SETTINGS_PATH = '.github/niyam.json';

/** Whether a repo at `root` has a settings file. */
export function hasSettings(sys: Sys, root: string): boolean {
  return sys.exists(`${root}/${SETTINGS_PATH}`);
}
/** What GH_TOKEN holds when the token store has none, so nothing falls back to the owner. */
export const NO_TOKEN = 'niyam-no-agent-token';

/** Whether `token` is a lock's placeholder: no token at all. */
export function isNoToken(token: string | undefined): boolean {
  return token === NO_TOKEN;
}

/** The agent an agent session's environment names, or undefined in anyone else's shell. */
export function agentIn(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env[AGENT_VAR] || undefined;
}
export const API = GITHUB_API;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/** The GitHub remotes `repoAt` accepts: HTTPS, scp-like SSH, or SSH URLs, on GitHub's host only. */
const GITHUB_REMOTE = new RegExp(
  `^(?:https://(?:[^@/\\s]+@)?${GITHUB_HOST_RE}/|git@${GITHUB_HOST_RE}:|ssh://git@(?:ssh\\.)?${GITHUB_HOST_RE}(?::\\d+)?/)([^/\\s]+/[^/\\s]+?)(?:\\.git)?/?$`,
);
/** The owner/name a GitHub remote's url names; undefined for any other url. */
export function githubSlug(url: string): string | undefined {
  return GITHUB_REMOTE.exec(url.trim())?.[1];
}
/**
 * Installing a private package from GitHub Packages needs it, and `repo` does
 * not cover it. `machine` asks for it on every new token; a token stored
 * before #795 works without it, so there it is worth fixing, never a problem.
 */
export const PACKAGES_SCOPE = 'read:packages';
/** The classic-token scopes `machine` asks for on an agent's token (docs/decisions.md). */
export const TOKEN_SCOPES = ['repo', 'workflow', 'read:org', 'project', 'write:ssh_signing_key', PACKAGES_SCOPE];
/** Broader scopes that include one of those; GitHub then lists the broader one alone. */
const INCLUDED_BY: Record<string, string[]> = {
  'read:org': ['write:org', 'admin:org'],
  'write:ssh_signing_key': ['admin:ssh_signing_key'],
  [PACKAGES_SCOPE]: ['write:packages'],
};
/** Days before a token ends that `doctor` warns and `machine` offers a new one. */
export const EXPIRY_WARNING_DAYS = 14;
const DAY_MS = 86_400_000;
/** What a session runs instead of ssh: GitHub goes over HTTPS, so no SSH key of the owner's is used. */
export const NO_SSH = `echo '${CLI}: SSH is off in agent sessions; GitHub goes over HTTPS' >&2; false`;

/** GitHub logins are case-insensitive. */
export function sameLogin(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** Whether `login` is one of `logins`. */
export function anyLogin(logins: readonly string[], login: string | undefined): boolean {
  return logins.some((one) => sameLogin(login, one));
}

/** Logins for a message: "A", "A or B", "A, B or C". */
export function either(logins: readonly string[]): string {
  return logins.length < 2 ? (logins[0] ?? '') : `${logins.slice(0, -1).join(', ')} or ${logins.at(-1) as string}`;
}

/** The settings' accounts: each a login or a list of them in the file, always a list here. */
export interface Settings {
  owners: string[];
  agents: string[];
  /** The repository's standing Approvals issue, where one owner comment answers a batch; none when the settings name none. */
  approvals?: number;
  /**
   * Each agent's cloud signing keys, as "type body", that `onboard` pinned
   * from the agent's own list on GitHub (#447): a cloud session's proxy
   * cannot read that list, so session-start checks NIYAM_SIGNING_KEY against
   * these. Keyed by the agent's login, as the settings spell it.
   */
  cloudSigningKeys?: Record<string, string[]>;
}

/** The settings' key for each agent's pinned cloud signing keys. */
export const CLOUD_SIGNING_KEYS = 'cloudSigningKeys';

/** The cloud signing keys `settings` pin for `login`, any case; none when they pin none. */
export function pinnedCloudKeys(settings: Settings, login: string): string[] {
  const pins = settings.cloudSigningKeys ?? {};
  return Object.entries(pins).find(([agent]) => sameLogin(login, agent))?.[1] ?? [];
}

/** Reads and checks the settings file at `root`; throws with the reason. */
export function loadSettings(sys: Sys, root: string): Settings {
  const path = `${root}/${SETTINGS_PATH}`;
  if (!sys.exists(path)) {
    throw new Error(`${SETTINGS_PATH} not found in ${root}`);
  }
  return settingsIn(sys.read(path));
}

/** Reads and checks the settings file's text, `text`; throws with the reason. */
export function settingsIn(text: string): Settings {
  const name = SETTINGS_PATH;
  const raw: unknown = JSON.parse(text);
  const owners = logins(raw, 'owner', name);
  const agents = logins(raw, 'agent', name);
  const both = owners.find((owner) => anyLogin(agents, owner));
  if (both) {
    throw new Error(`${name}: ${both} is named as both owner and agent; they must be different accounts`);
  }
  // `logins` threw unless the file holds an object.
  const { approvals: approvalsGiven, [CLOUD_SIGNING_KEYS]: pinsGiven } = raw as Record<string, unknown>;
  const approvals = approvalsIn(approvalsGiven, name);
  const cloudSigningKeys = cloudSigningKeysIn(pinsGiven, name);
  return { owners, agents, ...(approvals === undefined ? {} : { approvals }), ...(cloudSigningKeys === undefined ? {} : { cloudSigningKeys }) };
}

/** An OpenSSH public key as "type body", as `onboard` pins one. */
const PUBLIC_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,2}$/;

/** The cloud signing keys the settings pin, by agent, or undefined when they pin none; anything else is refused. */
function cloudSigningKeysIn(value: unknown, file: string): Record<string, string[]> | undefined {
  if (value === undefined) return undefined;
  const refused = `${file}: "${CLOUD_SIGNING_KEYS}" must map each agent's login to a list of OpenSSH public keys, "type body", as niyam onboard writes it`;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(refused);
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.every(([login, keys]) => LOGIN.test(login) && Array.isArray(keys) && keys.every((key) => typeof key === 'string' && PUBLIC_KEY.test(key)))) {
    throw new Error(refused);
  }
  // Logins are case-insensitive: one agent named twice would leave which pin counts to the file's order.
  const twice = entries.find(([login], i) => entries.findIndex(([other]) => sameLogin(login, other)) !== i);
  if (twice) throw new Error(`${file}: "${CLOUD_SIGNING_KEYS}" names ${twice[0]} twice, in any case; keep one entry for each agent`);
  return Object.fromEntries(entries as [string, string[]][]);
}

/** The Approvals issue the settings name as `"approvals": N`, or undefined when they name none; anything but an issue number is refused. */
function approvalsIn(value: unknown, file: string): number | undefined {
  if (value === undefined) return undefined;
  // Number.isSafeInteger is false for anything but a number.
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${file}: "approvals" must be the number of the repository's Approvals issue, such as 42`);
  }
  return value as number;
}

function logins(raw: unknown, name: string, file: string): string[] {
  const value =
    typeof raw === 'object' && raw !== null && name in raw
      ? (raw as Record<string, unknown>)[name]
      : undefined;
  const list = Array.isArray(value) ? (value as unknown[]) : [value];
  if (list.length === 0 || !list.every((login) => typeof login === 'string' && LOGIN.test(login))) {
    throw new Error(`${file}: "${name}" must be a GitHub login or a non-empty list of them`);
  }
  // A login listed twice, in any case, is one account.
  return (list as string[]).filter((login, i) => list.findIndex((other) => sameLogin(login, other as string)) === i);
}

/** The agent accounts `machine` has set up on this machine, as their session files spell them, once each. */
export function agentsSetUp(sys: Sys): string[] {
  const dir = configDir(sys.home);
  const found = sys.list(dir).flatMap((name) => {
    const session = `${dir}/${name}/session.sh`;
    const agent = sys.exists(session) ? sessionNames(sys.read(session))?.agent : undefined;
    return agent ? [agent] : [];
  });
  return found.filter((agent, i) => found.findIndex((other) => sameLogin(agent, other)) === i);
}

/** What the config folder holds beside the agents' folders: the launcher's, the session records' and the locked gh folder's. */
export const NOT_AGENTS: readonly string[] = ['bin', 'sessions', 'locked'];

/** The folder this Mac's files are in. */
export function configDir(home: string): string {
  return `${home}/${CONFIG_DIR}`;
}

/**
 * The one agent of `agents` sessions on this machine work as: with one in
 * the list, that one; with more, the one `machine` set up here. None set up,
 * or more than one, is a problem: never a guess.
 */
export function agentHere(sys: Sys, agents: readonly string[]): { agent: string } | { problem: string } {
  if (agents.length === 1) return { agent: agents[0] as string };
  const here = agents.filter((agent) => anyLogin(agentsSetUp(sys), agent));
  if (here.length === 1) return { agent: here[0] as string };
  return {
    problem: here.length === 0
      ? `${SETTINGS_PATH} names the agents ${either(agents)}, and niyam machine has set up none of them on this machine`
      : `${SETTINGS_PATH} names the agents ${either(agents)}, and niyam machine has set up ${here.join(' and ')} on this machine, so which one this session works as cannot be told; remove the others' folders under ~/${CONFIG_DIR}`,
  };
}

/**
 * The agent account a command acts for: the login named after it, else the
 * one of the agents the settings file of the repo around the working
 * directory names that sessions here work as (`agentHere`).
 */
export function agentFrom(sys: Sys, named: string | undefined): string {
  if (named !== undefined) {
    if (!LOGIN.test(named)) throw new Error(`"${named}" is not a GitHub login`);
    return named;
  }
  const top = sys.exec('git', ['rev-parse', '--show-toplevel'], { cwd: sys.cwd });
  const root = top.stdout.trim();
  if (top.code !== 0 || !hasSettings(sys, root)) {
    throw new Error(`name the agent account after the command, or run it in a repo whose ${SETTINGS_PATH} names one`);
  }
  const here = agentHere(sys, loadSettings(sys, root).agents);
  if ('problem' in here) throw new Error(`${here.problem}; name the agent account after the command`);
  return here.agent;
}

/** Whether `value` can be a GitHub login. */
export function isLogin(value: string): boolean {
  return LOGIN.test(value);
}

/** The git repository containing the working directory, and its GitHub slug. */
export function repoAt(sys: Sys): { root: string; slug: string } {
  const top = sys.exec('git', ['rev-parse', '--show-toplevel'], { cwd: sys.cwd });
  if (top.code !== 0) throw new Error('not inside a git repository');
  const root = top.stdout.trim();
  const url = sys.exec('git', ['remote', 'get-url', 'origin'], { cwd: root }).stdout.trim();
  const match = GITHUB_REMOTE.exec(url);
  if (!match?.[1]) throw new Error(`origin is not a GitHub repository: "${url}"`);
  return { root, slug: match[1] };
}

export interface Paths {
  key: string;
  dir: string;
  session: string;
  gh: string;
}

/** Where `machine` keeps an agent account's files on this machine: one folder per account, in the config folder. */
export function pathsFor(home: string, agent: string): Paths {
  const dir = `${configDir(home)}/${agent.toLowerCase()}`;
  return {
    key: `${home}/.ssh/${agent.toLowerCase()}_signing`,
    dir,
    session: `${dir}/session.sh`,
    gh: `${dir}/gh`,
  };
}

/** GitHub's no-reply address for an account: always verified on it. */
export function noreplyEmail(id: number, login: string): string {
  return `${id}+${login}@${GITHUB_NOREPLY}`;
}

/** What an agent session must not inherit from the owner's shell. */
const UNSET = ['GITHUB_TOKEN', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_ASKPASS', 'SSH_ASKPASS'];

/**
 * Git config that keeps GitHub on HTTPS, drops every credential helper
 * configured before it (the keychain's, gh's) and any configured askpass
 * program, so git has no login to give.
 */
const LOCKED_CONFIG: [string, string][] = [
  ['credential.helper', ''],
  // Empty, git asks no program; GIT_TERMINAL_PROMPT=0 then fails the prompt.
  ['core.askpass', ''],
  [`url.${GITHUB_WEB}/.insteadOf`, `${GITHUB_SSH}:`],
  [`url.${GITHUB_WEB}/.insteadOf`, `ssh://${GITHUB_SSH}/`],
  [`url.${GITHUB_WEB}/.insteadOf`, `ssh://${GITHUB_SSH}:22/`],
  [`url.${GITHUB_WEB}/.insteadOf`, `ssh://${GITHUB_SSH_443}:443/`],
];

/** Git config, as the GIT_CONFIG_COUNT variables that carry it over every config file. */
export function configVars(config: [string, string][]): [string, string][] {
  return [
    ['GIT_CONFIG_COUNT', String(config.length)],
    ...config.flatMap(([key, value], i): [string, string][] => [
      [`GIT_CONFIG_KEY_${i}`, key],
      [`GIT_CONFIG_VALUE_${i}`, value],
    ]),
  ];
}

/**
 * The variables naming the agent in the session file machine 0.6.10 wrote:
 * NIYAM_AGENT, and beside it the name before P-55 for older readers. Data a
 * session file is compared against, as onboard's OLDER_ hook texts are; no
 * release since sets or reads that name (P-57).
 */
const AGENT_VARS_0610 = [AGENT_VAR, 'PROCESS_RULES_AGENT'];

/**
 * The variables that make the agent the author and committer of a session's
 * commits, over any `user.name` and `user.email` git config: the same in a
 * local session's file and a cloud session's env file.
 */
export function authorVars(agent: string, id: number): [string, string][] {
  const email = noreplyEmail(id, agent);
  return [
    ['GIT_AUTHOR_NAME', agent],
    ['GIT_COMMITTER_NAME', agent],
    ['GIT_AUTHOR_EMAIL', email],
    ['GIT_COMMITTER_EMAIL', email],
  ];
}

/** Git config that signs commits and tags with the SSH key whose public half is at `pub`. */
export function signingConfig(pub: string): [string, string][] {
  return [
    ['gpg.format', 'ssh'],
    ['user.signingkey', pub],
    ['commit.gpgsign', 'true'],
    ['tag.gpgsign', 'true'],
  ];
}

/** `vars` as shell lines exporting each, quoted. */
export function exportLines(vars: readonly [string, string][]): string[] {
  return vars.map(([name, value]) => `export ${name}=${quote(value)}`);
}

/** The variables an agent session gets, except GH_TOKEN. */
function identityVars(agent: string, id: number, paths: Paths, agentVars: readonly string[] = [AGENT_VAR]): [string, string][] {
  const helper = `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' ${agent} "$GH_TOKEN"; }; f`;
  const [reset, askpass, ...https] = LOCKED_CONFIG as [[string, string], [string, string], ...[string, string][]];
  return [
    ...agentVars.map((name): [string, string] => [name, agent]),
    ['GH_CONFIG_DIR', paths.gh],
    ...authorVars(agent, id),
    ['GIT_TERMINAL_PROMPT', '0'],
    // Any SSH remote left (a host alias in ~/.ssh/config) fails instead of using the owner's key.
    ['GIT_SSH_COMMAND', NO_SSH],
    ...configVars([
      ...signingConfig(`${paths.key}.pub`),
      // After the reset, the agent's token goes to GitHub's host only.
      reset,
      [`credential.${GITHUB_WEB}.helper`, helper],
      askpass,
      ...https,
    ]),
  ];
}

/**
 * The lock as plain values, for the `env` of a client's Claude Code
 * settings: every session there starts locked out of GitHub before any hook
 * runs, so a session whose hook never ran or failed reaches GitHub as nobody.
 * The settings file is shared by every machine, so nothing in it names a
 * home folder; GH_TOKEN alone keeps gh off its stored logins. Cloud sessions
 * get it too, and their SessionStart hook unsets it (`onboard`'s HOOK_COMMAND).
 */
export const BASE_ENV: Record<string, string> = Object.fromEntries([
  ['GH_TOKEN', NO_TOKEN],
  ['GITHUB_TOKEN', NO_TOKEN],
  // Settings cannot unset a variable; empty, these bring back no helper and ask no program.
  ['GIT_CONFIG_PARAMETERS', ''],
  ['GIT_ASKPASS', ''],
  ['SSH_ASKPASS', ''],
  ['GIT_TERMINAL_PROMPT', '0'],
  ['GIT_SSH_COMMAND', NO_SSH],
  ...configVars(LOCKED_CONFIG),
]);

/** Where session-start records how it left one Claude Code session, for the guard to read; undefined for an id that is not one. */
export function sessionRecord(home: string, sessionId: string): string | undefined {
  return /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? `${configDir(home)}/sessions/${sessionId}.json` : undefined;
}

/** The launcher `machine` writes, which hooks run, so they need no node on PATH. */
export function launcherPath(home: string): string {
  return `${configDir(home)}/bin/${CLI}`;
}

/**
 * The launcher's lines: the CLI run with the node that ran `machine`, found
 * by its real path, not a per-shell one such as a version manager's. With the
 * package manager's command for the CLI it runs that, which stays put across
 * upgrades, with that node first on PATH; else the CLI's own script.
 */
export function launcherScript(node: string, cli: string, command?: string): string {
  const dir = node.slice(0, node.lastIndexOf('/'));
  return [
    '#!/bin/sh',
    `# Written by ${CLI} machine: the CLI for hooks, with the node that ran machine, so they need no node on PATH.`,
    `PATH=${quote(dir)}:"$PATH"`,
    'export PATH',
    command ? `exec ${quote(command)} "$@"` : `exec ${quote(node)} ${quote(cli)} "$@"`,
    '',
  ].join('\n');
}

/**
 * The shell lines an agent session sources at start. They hold no secret:
 * the token is read from the token store (the macOS keychain unless named)
 * each time, and when it is missing GH_TOKEN is a value GitHub refuses, so
 * gh and git fail instead of using the owner's login. GH_CONFIG_DIR is empty
 * for the same reason.
 */
export function sessionScript(agent: string, id: number, paths: Paths, store: TokenStore = KEYCHAIN, read: string = store.readCommand(agent)): string {
  return sessionText(agent, id, paths, read);
}

function sessionText(agent: string, id: number, paths: Paths, read: string, agentVars: readonly string[] = [AGENT_VAR]): string {
  return [
    `# Written by ${CLI} machine. Makes this shell act as ${agent} on GitHub.`,
    `export GH_TOKEN="$(${read})"`,
    `[ -n "$GH_TOKEN" ] || export GH_TOKEN=${NO_TOKEN}`,
    // Inherited `git -c` and config-file injection could bring back a helper; askpass could prompt.
    `unset ${UNSET.join(' ')}`,
    ...exportLines(identityVars(agent, id, paths, agentVars)),
    '',
  ].join('\n');
}

/**
 * Whether `script`, in the agent's folder `paths`, is a session file
 * `machine` writes for the agent: this release's, or the one 0.6.10 wrote
 * there, which also set the agent's variable under its name before P-55
 * and read the token from the keychain's entry before niyam where the
 * `niyam` one is missing (`olderReadCommands`). That one still works, so a
 * session started between the upgrade and `machine` is not locked out;
 * `doctor` says so, and `machine` writes this release's.
 */
export function sessionFileIs(script: string, agent: string, id: number, paths: Paths, store: TokenStore = KEYCHAIN): 'current' | 'older' | undefined {
  if (script === sessionScript(agent, id, paths, store)) return 'current';
  const older = store.olderReadCommands?.(agent).some((read) => script === sessionText(agent, id, paths, read, AGENT_VARS_0610));
  return older ? 'older' : undefined;
}

/** The environment `sessionScript` gives a shell, for running git as the agent from here. */
export function sessionEnv(
  base: Readonly<Record<string, string | undefined>>,
  agent: string,
  id: number,
  token: string,
  paths: Paths,
): Record<string, string | undefined> {
  return {
    ...base,
    ...Object.fromEntries(identityVars(agent, id, paths)),
    ...Object.fromEntries(UNSET.map((name) => [name, undefined])),
    GH_TOKEN: token,
  };
}

/**
 * The shell lines that lock GitHub out of a session: a token GitHub refuses,
 * no credential helper, nothing inherited that could bring one back, GitHub
 * remotes on HTTPS and SSH off. gh and git then reach GitHub as nobody.
 */
export function lockScript(home: string): string {
  const vars: [string, string][] = [
    ['GH_CONFIG_DIR', `${configDir(home)}/locked/gh`],
    ['GIT_TERMINAL_PROMPT', '0'],
    ['GIT_SSH_COMMAND', NO_SSH],
    ...configVars(LOCKED_CONFIG),
  ];
  return [
    `# Written by ${CLI} session-start. GitHub is locked out unless an agent identity below replaces this.`,
    `export GH_TOKEN=${NO_TOKEN}`,
    `unset ${UNSET.join(' ')}`,
    ...exportLines(vars),
    '',
  ].join('\n');
}

/** The agent and account id a session file names, or undefined when it names none. */
export function sessionNames(script: string): { agent: string; id: number } | undefined {
  const agent = new RegExp(`^export ${AGENT_VAR}='([^']*)'$`, 'm').exec(script)?.[1];
  const id = /^export GIT_AUTHOR_EMAIL='(\d+)\+/m.exec(script)?.[1];
  return agent && id ? { agent, id: Number(id) } : undefined;
}

/** `value` as one shell word, in single quotes. */
export function quote(value: string): string {
  return `'${value.replaceAll(`'`, `'\\''`)}'`;
}

/** The agent's token from this machine's token store, or undefined, as on a platform with none. */
export function readToken(sys: Sys, agent: string): string | undefined {
  return tokenStore(sys)?.read(sys, agent);
}

/**
 * What GitHub's refusal says when it is its rate limit, a 403 or 429 with
 * `x-ratelimit-remaining: 0`, whose limit ran out, with no token the 60 an
 * hour every request from this address shares (#546), and when it resets,
 * from `x-ratelimit-reset` in UTC epoch seconds. Undefined for any other
 * answer. GitHub's REST docs, "Rate limits for the REST API", section
 * "Exceeding the rate limit" (read 2026-11-22; the link is on #546's PR).
 */
export function rateLimited(answer: HttpResult, token: string | undefined): string | undefined {
  const headers = answer.headers ?? {};
  if ((answer.status !== 403 && answer.status !== 429) || headers['x-ratelimit-remaining'] !== '0') return undefined;
  const reset = Number(headers['x-ratelimit-reset']);
  const until = Number.isInteger(reset) && reset > 0 ? ` until ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC` : '';
  const whose = token ? "GitHub's rate limit for the token" : "GitHub's limit for requests with no token, 60 an hour from this address,";
  return `${whose} has run out${until} (HTTP ${answer.status})`;
}

/**
 * A read of GitHub's public API asked with `token`, so it counts against the
 * token's limit rather than the one this address shares with no token (#546),
 * and asked again with none only when GitHub refuses the token (401): a
 * public read is answered without one. A `timeoutMs` bounds both asks
 * together, the second getting what the first left, and none left gives the
 * 401. Gives the token the answer came with.
 */
export async function publicRead(sys: Sys, url: string, token: string | undefined, options: { timeoutMs?: number } = {}): Promise<{ answer: HttpResult; token: string | undefined }> {
  if (!token) return { answer: await sys.http(url, options), token: undefined };
  const started = sys.now().getTime();
  const answer = await sys.http(url, { ...options, token });
  if (answer.status !== 401) return { answer, token };
  if (options.timeoutMs === undefined) return { answer: await sys.http(url, options), token: undefined };
  const left = options.timeoutMs - (sys.now().getTime() - started);
  return left > 0 ? { answer: await sys.http(url, { ...options, timeoutMs: left }), token: undefined } : { answer, token };
}

/**
 * An account's numeric id and its login as GitHub spells it, from the public
 * API. Logins are case-insensitive; the stored token's item, the session file and
 * commits all use GitHub's spelling, whatever case the login was typed in.
 * A refusal or a passing failure (403, 429, 5xx) is asked again after each of
 * ACCOUNT_WAITS_MS; only a 404 says the account does not exist, and a rate
 * limit run out, which no wait of seconds fixes, is said at once.
 */
export async function account(sys: Sys, login: string, token?: string): Promise<{ id: number; login: string }> {
  for (let tries = 0; ; tries++) {
    const { answer, token: used } = await publicRead(sys, `${API}/users/${login}`, token);
    const { status, json } = answer;
    if (status === 404) throw new Error(`GitHub has no account "${login}" (HTTP 404)`);
    const limited = rateLimited(answer, used);
    if (limited) throw new Error(`GitHub did not answer who account "${login}" is: ${limited}`);
    const wait = ACCOUNT_WAITS_MS[tries];
    if ((status === 403 || status === 429 || status >= 500) && wait !== undefined) {
      await sys.sleep(wait);
      continue;
    }
    const found = json as { id?: unknown; login?: unknown } | null;
    if (status !== 200 || typeof found?.id !== 'number' || typeof found.login !== 'string') {
      throw new Error(`GitHub did not answer who account "${login}" is (HTTP ${status})`);
    }
    return { id: found.id, login: found.login };
  }
}

/** How long account() waits before each new ask when GitHub refuses or fails one. */
export const ACCOUNT_WAITS_MS = [1000, 2000, 4000];

export interface TokenInfo {
  login: string;
  /** Undefined when GitHub reports none: not a classic token. */
  scopes: readonly string[] | undefined;
  /** Undefined when the token never expires. */
  expires: Date | undefined;
}

/** What GitHub says about a token, or undefined when it refuses it. */
export async function tokenInfo(sys: Sys, token: string): Promise<TokenInfo | undefined> {
  const { status, json, headers = {} } = await sys.http(`${API}/user`, { token });
  const login = (json as { login?: unknown } | null)?.login;
  if (status !== 200 || typeof login !== 'string') return undefined;
  const scopes = headers['x-oauth-scopes'];
  // No header gives an invalid date, as a header that is no date does.
  const expires = new Date(headers['github-authentication-token-expiration'] ?? NaN);
  return {
    login,
    scopes: scopes === undefined ? undefined : scopes.split(',').map((scope) => scope.trim()).filter(Boolean),
    expires: Number.isNaN(expires.getTime()) ? undefined : expires,
  };
}

/** Why a token cannot be the agent's, or, when it can, the whole days it has left and whether it installs private packages. */
export type TokenCheck = { problem: string } | { problem: undefined; days: number; packages: boolean };

/** What is wrong with a token short of `scopes`. */
export function lacksScopes(scopes: readonly string[]): string {
  return `the token lacks the scopes ${scopes.join(', ')}`;
}

/** A stored token that works but has no PACKAGES_SCOPE: worth fixing on GitHub, with no new token. */
export function packagesFinding(agent: string): Finding {
  return {
    mark: '▲',
    text: `token lacks ${PACKAGES_SCOPE}, so it cannot install private packages from GitHub Packages`,
    fix: `signed in as ${agent}, tick it on the token at ${GITHUB_WEB}/settings/tokens and press Update token`,
  };
}

export function checkToken(token: string, info: TokenInfo | undefined, agent: string, now: Date): TokenCheck {
  if (!info) return { problem: 'GitHub refuses the token (expired or revoked?)' };
  if (!sameLogin(info.login, agent)) return { problem: `the token acts as ${info.login}, not ${agent}` };
  if (!token.startsWith('ghp_') || !info.scopes) {
    return { problem: 'it is not a classic token, which niyam needs (see its docs/decisions.md)' };
  }
  const { scopes } = info;
  const missing = TOKEN_SCOPES.filter(
    (scope) => !scopes.includes(scope) && INCLUDED_BY[scope]?.some((wider) => scopes.includes(wider)) !== true,
  );
  if (missing.some((scope) => scope !== PACKAGES_SCOPE)) return { problem: lacksScopes(missing) };
  if (!info.expires) return { problem: 'the token never expires; create one with an expiry (90 days recommended)' };
  return { problem: undefined, days: Math.floor((info.expires.getTime() - now.getTime()) / DAY_MS), packages: missing.length === 0 };
}

/**
 * The signing keys GitHub lists for an account, as "type body". With the
 * account's own token the list is read fresh; GitHub's public list is cached
 * for up to a minute, so a key just added may not show there yet.
 */
export async function signingKeys(sys: Sys, login: string, token?: string): Promise<string[]> {
  const { status, json } = await sys.http(
    token ? `${API}/user/ssh_signing_keys` : `${API}/users/${login}/ssh_signing_keys`,
    token ? { token } : {},
  );
  if (status !== 200 || !Array.isArray(json)) {
    throw new Error(`cannot list ${login}'s signing keys (HTTP ${status})`);
  }
  return json.flatMap((entry: unknown) => {
    const key = (entry as { key?: unknown } | null)?.key;
    return typeof key === 'string' ? [keyBody(key)] : [];
  });
}

/** "type body" of an OpenSSH public key line, without its comment. */
export function keyBody(line: string): string {
  return line.trim().split(/\s+/).slice(0, 2).join(' ');
}

/** What is wrong with the signing key pair at `key`, or undefined when its halves match. */
export function keyPairProblem(sys: Sys, key: string): string | undefined {
  if (!sys.exists(key)) return `${key} is missing`;
  const derived = sys.exec('ssh-keygen', ['-y', '-f', key]);
  if (derived.code !== 0) return `${key} is not a usable private key`;
  if (!sys.exists(`${key}.pub`)) return `${key}.pub is missing`;
  if (keyBody(sys.read(`${key}.pub`)) !== keyBody(derived.stdout)) {
    return `${key}.pub does not match ${key}`;
  }
  return undefined;
}
