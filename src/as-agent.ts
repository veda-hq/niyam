import {
  BASE_ENV,
  anyLogin,
  either,
  loadSettings,
  sameLogin,
  sessionEnv,
  pathsFor,
  sessionNames,
  sessionRecord,
  sessionFileIs,
} from './agent.ts';
import { AGENT_VAR } from './names.ts';
import { cloudToken } from './cloud.ts';
import { recordedAgent, reachesGitHub, refusal } from './guard.ts';
import { GUARD_COMMAND, HOOK_COMMAND, OLDER_GUARD_COMMANDS, OLDER_HOOK_COMMANDS } from './onboard.ts';
import { SARATHI_PATH } from './onboard-pull.ts';
import { onlySaysGitHub, runsSessionStart } from './session-hook.ts';
import { tokenStore, unsupported } from './token-store.ts';
import type { Output, Sys } from './types.ts';

/**
 * What `as-agent` exits with when it runs nothing because the session does
 * not work as the agent: 77, sysexits' EX_NOPERM. Not 0, 1 or 2, which mean
 * done, failed and bad usage here and blocking to Claude Code's hooks; not a
 * code gh (1, 2, 4, 8) or git (1, 128, 129) exits with, nor the shell's 126,
 * 127 or 128 plus a signal (docs/decisions.md, P-43).
 */
export const LOCKED = 77;

/** The arguments of `as-agent`: `--session <id> -- <command> [args...]`. */
export function asAgentArgs(args: readonly string[]): { sessionId: string; command: string; args: string[] } {
  const [flag, sessionId, dashes, command, ...rest] = args;
  if (flag !== '--session' || sessionId === undefined) throw new Error('as-agent needs --session <session_id> first');
  if (dashes !== '--') throw new Error('as-agent needs -- between the session id and the command');
  if (!command) throw new Error('as-agent needs a command after --');
  return { sessionId, command, args: rest };
}

/**
 * Run by a client's hook to run one command as the session's agent. Hooks
 * other than SessionStart, Setup, CwdChanged and FileChanged get no
 * CLAUDE_ENV_FILE, so they keep the lock the settings' `env` gives every
 * session, and their gh reaches GitHub as nobody. This runs the command, its
 * standard input, output and error and exit code passed straight through,
 * with the environment session-start gave the session's shells, but only
 * when session-start recorded that this session works as one of the repo
 * settings' agents. Otherwise it runs nothing, says why on standard error in
 * the guard's words, and exits LOCKED. The token goes only into the child's
 * environment, read from the token store now, and the owner's login is never
 * a fallback.
 */
export function asAgent(sys: Sys, io: Output, parsed: ReturnType<typeof asAgentArgs>): number {
  const env = agentEnv(sys, parsed.sessionId);
  if ('problem' in env) {
    io.err(refusal(env.problem));
    return LOCKED;
  }
  const result = sys.exec(parsed.command, parsed.args, { env: env.env, interactive: true });
  // With standard error passed through, what is left is why the command could not start.
  if (result.stderr) io.err(`niyam as-agent: ${parsed.command}: ${result.stderr.trim()}`);
  return result.code;
}

type Env = { env: Record<string, string> } | { problem: string };

/**
 * The environment `as-agent` gives its command for the session, with every
 * check it makes: session-start recorded one of the repo settings' agents
 * for this session, and the agent's token is in the store (or, in a cloud
 * session, the proxy's). A hook that reaches GitHub itself, such as
 * pr-autocreate's, takes its token from here.
 */
export function agentEnv(sys: Sys, sessionId: string, root?: string): Env {
  if (!sessionRecord(sys.home, sessionId)) return { problem: `"${sessionId}" is not a Claude Code session id` };
  const recorded = recordedAgent(sys, sessionId);
  if ('problem' in recorded) return recorded;
  let agents: readonly string[];
  try {
    agents = loadSettings(sys, root ?? repoRoot(sys)).agents;
  } catch (error) {
    return { problem: message(error) };
  }
  if (!anyLogin(agents, recorded.agent)) return { problem: `session-start recorded ${recorded.agent}, and the repo's settings name the agents ${either(agents)}` };
  return sys.env.CLAUDE_CODE_REMOTE === 'true' ? cloudEnv(sys, recorded.agent) : macEnv(sys, recorded.agent);
}

/**
 * The agent's variable before P-55, which an older release's shell may still
 * pass down: named only so the command never gets it (P-57).
 */
const LEFTOVER_AGENT_VAR = 'PROCESS_RULES_AGENT';

/** The hook's environment without the lock the settings' `env` gave it, or the agent's variable before P-55. */
function unlocked(sys: Sys): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(sys.env).filter(([name]) => !Object.hasOwn(BASE_ENV, name) && name !== LEFTOVER_AGENT_VAR));
}

function defined(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/**
 * On a Mac: what the agent's session file gives a shell, checked as
 * session-start checks it, with the token read from the store now.
 */
function macEnv(sys: Sys, agent: string): Env {
  const store = tokenStore(sys);
  if (!store) return { problem: unsupported(sys) };
  const paths = pathsFor(sys.home, agent);
  let script: string;
  try {
    script = sys.read(paths.session);
  } catch {
    return { problem: `${paths.session} is missing or cannot be read` };
  }
  const names = sessionNames(script);
  if (!names || !sameLogin(names.agent, agent) || !sessionFileIs(script, names.agent, names.id, paths, store)) {
    return { problem: `${paths.session} is out of date, or not the file niyam machine writes, for ${agent}` };
  }
  const token = store.read(sys, names.agent);
  if (!token) return { problem: `${store.where} has no ${names.agent} token` };
  return { env: defined(sessionEnv(unlocked(sys), names.agent, names.id, token, paths)) };
}

/**
 * In a Claude cloud session: what session-start's lines give a shell there,
 * the proxy's placeholder token, which it swaps for the connected account's,
 * and the agent session-start checked that account is.
 */
function cloudEnv(sys: Sys, agent: string): Env {
  const token = cloudToken(sys);
  return { env: defined({ ...unlocked(sys), GH_TOKEN: token, GITHUB_TOKEN: token, [AGENT_VAR]: agent }) };
}

/** The settings files a client's hooks live in. */
const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
const OWN_COMMANDS = new Set([HOOK_COMMAND, GUARD_COMMAND, ...OLDER_HOOK_COMMANDS, ...OLDER_GUARD_COMMANDS]);

/**
 * The client's hooks, in the repo around the working directory, sarathi's
 * handlers among them (`clientHooks`), that reach GitHub outside `as-agent`, so get the lock's placeholder token: by the
 * hook's command, or by a script in the repo it names. Like the guard, it
 * reads text, so a script that runs another script is missed. Comments and
 * docstrings are left out, so prose that names gh or git push is not a call.
 * A script that loads a repo helper running `as-agent` is taken as routed
 * through it (`routedByHelper`). A script that sets its positional
 * parameters to `as-agent` running gh and runs `"$@"` is taken as routed,
 * its plain `set -- gh` being the cloud's (`withoutRoutedSetGh`); read as
 * text, so which `"$@"` runs which is not followed. A hook that runs
 * `niyam session-start` in a repository's own words and names gh only in what
 * it prints, telling a locked-out session not to run it, does not count
 * (#810). Outside a cloud session,
 * a script is read only up to a top-level line that exits there
 * (`CLOUD_ONLY`), before either form is looked for.
 */
export function hooksHittingLock(sys: Sys): string[] {
  const top = sys.exec('git', ['rev-parse', '--show-toplevel'], { cwd: sys.cwd });
  if (top.code !== 0) return [];
  const root = top.stdout.trim();
  const cloud = sys.env.CLAUDE_CODE_REMOTE === 'true';
  const found: string[] = [];
  for (const { file, event, command, kind } of clientHooks(sys, root)) {
    if (OWN_COMMANDS.has(command)) continue;
    const script = scriptOf(sys, root, command);
    // A routed script's own text is not judged; the command that runs it still is, and then names the hook.
    const judgedScript = script && !routedByHelper(sys, root, script.text) ? script : undefined;
    // The command, then the script it runs when that is judged, each read on its own up to a cloud-only line off the cloud.
    // A session-start hook that only says gh leaves its script alone to judge.
    const says = runsSessionStart(command) && onlySaysGitHub(command);
    if (says && !judgedScript) continue;
    const texts = (judgedScript ? (says ? [judgedScript.text] : [command, judgedScript.text]) : [command]).map(withoutComments);
    const judged = (cloud ? texts : texts.map(beforeCloudOnly)).join('\n');
    if (reachesGitHub(withoutAsAgent(withoutRoutedSetGh(judged)))) found.push(`${file} ${event} ${kind} ${judgedScript ? judgedScript.path : JSON.stringify(command)}`);
  }
  return found;
}

/** One command a client's hook runs: from a settings file's hooks, or a handler sarathi runs from its list. */
export interface ClientHook {
  file: string;
  event: string;
  command: string;
  kind: 'hook' | 'handler';
}

/**
 * Every command the client's hooks run, in the repo at `root`: the
 * settings files' hooks, then the handlers `.claude/sarathi.json` lists,
 * which sarathi runs for the settings (P-66). A file that is missing or not
 * JSON gives none.
 */
export function clientHooks(sys: Sys, root: string): ClientHook[] {
  const found: ClientHook[] = [];
  /** The file's `hooks`, read as JSON; a primitive has none, so only null needs the optional chain. */
  const hooksIn = (file: string): unknown => {
    let parsed: { hooks?: unknown } | null = null;
    try {
      parsed = JSON.parse(sys.read(`${root}/${file}`)) as { hooks?: unknown } | null;
    } catch {
      // Missing or not JSON: no hooks.
    }
    return parsed?.hooks;
  };
  /** Each event with a list of entries; an event whose value is not a list has none. */
  const events = (hooks: unknown): [string, unknown[]][] => Object.entries(hooks ?? {}).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
  for (const file of SETTINGS_FILES) {
    for (const [event, groups] of events(hooksIn(file))) {
      for (const group of groups) {
        const hooks = (group as { hooks?: unknown } | null)?.hooks;
        if (!Array.isArray(hooks)) continue;
        for (const hook of hooks) {
          const command = (hook as { command?: unknown } | null)?.command;
          if (typeof command === 'string') found.push({ file, event, command, kind: 'hook' });
        }
      }
    }
  }
  for (const [event, entries] of events(hooksIn(SARATHI_PATH))) {
    for (const entry of entries) {
      const command = (entry as { command?: unknown } | null)?.command;
      if (typeof command === 'string') found.push({ file: SARATHI_PATH, event, command, kind: 'handler' });
    }
  }
  return found;
}

/**
 * The text without its comments and docstrings, so prose that names gh or
 * git push is not taken for a call. A comment is a `#` outside quotes, at a
 * line's start or after a space or one of `;&|()`, to the line's end. A
 * docstring is a triple-quoted string that starts its line, as in the Python a
 * hook runs from a heredoc; one passed or assigned has code before it, so stays.
 */
function withoutComments(text: string): string {
  return text
    .replaceAll(/^[ \t]*("""|''')[\s\S]*?\1/gm, '')
    .split('\n')
    .map(withoutComment)
    .join('\n');
}

/** One line up to its comment, if it has one. Quotes are tracked within the line; a backslash escapes the next character. */
function withoutComment(line: string): string {
  let quote: string | undefined;
  let escaped = false;
  for (const [i, char] of line.split('').entries()) {
    if (escaped) escaped = false;
    else if (quote) {
      if (char === '\\' && quote === '"') escaped = true;
      else if (char === quote) quote = undefined;
    } else if (char === '\\') escaped = true;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '#' && (i === 0 || /[\s;&|()]/.test(line.charAt(i - 1)))) return line.slice(0, i);
  }
  return line;
}

/** `$CLAUDE_CODE_REMOTE`, quoted or not, braced or not, with or without `:-`. */
const REMOTE = String.raw`"?\$\{?CLAUDE_CODE_REMOTE(?::-)?\}?"?`;
const TRUE = String.raw`(?:"true"|'true'|true)`;
/**
 * A line that exits unless the session is a Claude cloud one:
 * `[ "$CLAUDE_CODE_REMOTE" = true ] || exit`, or `!= true ] && exit`, with
 * `[` or `[[`, at column 0.
 */
const CLOUD_ONLY = new RegExp(
  String.raw`^\[\[?[ \t]+${REMOTE}[ \t]+(?:==?[ \t]+${TRUE}[ \t]+\]\]?[ \t]*\|\||!=[ \t]+${TRUE}[ \t]+\]\]?[ \t]*&&)[ \t]*exit\b`,
);
/**
 * A line that opens no block, so one after it still runs at the top level: a
 * blank line, `set`, `shopt`, `export` and the like, a `.` or `source`, or an
 * assignment, not continued onto the next line.
 */
const PRELUDE = /^(?:|(?:set|shopt|export|readonly|declare|typeset|umask)\b.*|(?:\.|source)[ \t].*|[A-Za-z_]\w*=.*)(?<!\\)$/;

/**
 * The script's code up to its cloud-only line, when that line comes before
 * anything but prelude lines; otherwise all of it. Outside the cloud, bash
 * runs nothing after it, and a function must be defined before it is
 * called, so what follows never runs there. A guard after an `if`, a
 * function or any other command is not counted, since it may not run.
 */
function beforeCloudOnly(code: string): string {
  const lines = code.split('\n');
  for (const [at, line] of lines.entries()) {
    if (CLOUD_ONLY.test(line)) return lines.slice(0, at).join('\n');
    if (!PRELUDE.test(line)) return code;
  }
  return code;
}

/**
 * A Python import at a line's start: `from a.b import c, d as e` (the
 * module, then the names) or `import a, b.c as d` (the modules).
 */
const IMPORT = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+\(?([\w \t,]*)|import[ \t]([\w. \t,]+))/gm;

/** The names in `a, b as c`, each without its `as`: a part's first word. */
function importNames(list: string): string[] {
  return list
    .split(',')
    .flatMap((part) => part.trim().split(/[ \t]/, 1))
    .filter(Boolean);
}

/**
 * The files a script's Python imports may be, as repo paths under any
 * folder: `import a.b` is `a/b.py`; `from a import b` is `a.py` or
 * `a/b.py`. Relative imports are not followed.
 */
function importedPaths(code: string): string[] {
  // A match is one form or the other: `from` and its names, or the modules imported.
  const modules = [...code.matchAll(IMPORT)].flatMap(([, from, names, imported]) => {
    if (from === undefined) return importNames(imported as string).filter((name) => !name.startsWith('.'));
    return from.startsWith('.') ? [] : [from, ...importNames(names as string).map((name) => `${from}.${name}`)];
  });
  return [...new Set(modules.map((name) => `${name.replaceAll('.', '/')}.py`))];
}

/**
 * Whether the script imports a Python module tracked in the repo, found by
 * its path under any folder (`a.b` is `a/b.py`), whose code runs `as-agent`.
 * Such a helper is how a hook routes its gh and git through `as-agent`, so
 * the script is taken as routed, as a command that runs `as-agent` is. Read
 * as text, so a routed script that also calls gh on its own is missed.
 */
function routedByHelper(sys: Sys, root: string, script: string): boolean {
  const paths = importedPaths(withoutComments(script));
  if (paths.length === 0) return false;
  const listed = sys.exec('git', ['ls-files', '-z', '--', ...paths.map((path) => `:(glob)**/${path}`)], { cwd: root });
  if (listed.code !== 0) return false;
  // The empty name after the last NUL is the repository's folder, which reads as no file.
  return listed.stdout.split('\0').some((path) => {
    let text: string | undefined;
    try {
      text = sys.read(`${root}/${path}`);
    } catch {
      // Not readable: not a helper.
    }
    return text !== undefined && /\bas-agent\b/.test(withoutComments(text));
  });
}

/** A command that only puts gh in the positional parameters, for `"$@"` to run: `set -- gh …`, with no command substitution in it. */
const SET_GH = /^\s*(?:(?:then|else|do)\s+)?set\s+--\s+gh(?:\s(?:(?!\$\(|`).)*)?$/;
/** One that puts `as-agent` running gh there instead: `set -- "$cli" as-agent --session "$sid" -- gh …`. */
const SET_AS_AGENT_GH = /^\s*(?:(?:then|else|do)\s+)?set\s+--\s.*\bas-agent\s.*\s--\s+gh(?:\s|$)/;

/**
 * The text without its `set -- gh` commands, when it also has a
 * `set -- … as-agent … -- gh`: a script that builds its gh in the
 * positional parameters and runs it as `"$@"` has gh plain only where it
 * finds no niyam to run `as-agent` with, which is the cloud, whose proxy
 * authenticates it; a Mac with no launcher is `doctor`'s own ✗ already
 * (`launcherFinding`). Each other command is kept, so a plain `gh` call in
 * the same script is still judged, and so is a `set -- gh` that runs a
 * command substitution. Without the `as-agent` form, `set -- gh` is kept:
 * its `"$@"` runs gh plain.
 */
function withoutRoutedSetGh(text: string): string {
  const commands = text.split(/[;&|\n]/);
  if (!commands.some((command) => SET_AS_AGENT_GH.test(command))) return text;
  return commands.filter((command) => !SET_GH.test(command)).join('\n');
}

/** The text with each command that runs `as-agent` taken out, the rest of its line kept. */
function withoutAsAgent(text: string): string {
  return text.split(/[;&|\n]/).filter((command) => !/\bas-agent\b/.test(command)).join('\n');
}

/** The script in the repo a hook command runs, by its first word. The first match is at the start: it can match nothing first. */
function scriptOf(sys: Sys, root: string, command: string): { path: string; text: string } | undefined {
  const first = /\s*(?:(?:ba|z)?sh\s+|node\s+|python3?\s+)?(\S+)/.exec(command)?.[1];
  if (!first) return undefined;
  const path = first.replaceAll(/["']/g, '').replace(/^\$\{?CLAUDE_PROJECT_DIR\}?\//, '').replace(/^\.\//, '');
  if (path.startsWith('/') || path.startsWith('$') || path.startsWith('~')) return undefined;
  let text: string | undefined;
  try {
    text = sys.read(`${root}/${path}`);
  } catch {
    // Not in the repo: no script.
  }
  return text === undefined ? undefined : { path, text };
}

/** The top of the git repository the hook runs in. */
function repoRoot(sys: Sys): string {
  const dir = sys.env.CLAUDE_PROJECT_DIR ?? sys.cwd;
  const top = sys.exec('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
  if (top.code !== 0) throw new Error(`${dir} is not inside a git repository`);
  return top.stdout.trim();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
