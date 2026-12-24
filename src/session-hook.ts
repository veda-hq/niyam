import { CLI } from './names.ts';

/** A quoted part of a shell command: in double quotes, where a backslash escapes, or in single ones. */
const QUOTED = /"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'/g;

/**
 * A hook's command without its messages, to read what it runs: a quoted
 * part with a space in it is prose, such as what it prints, unless it holds
 * a `$(…)`, which runs. Any other quoted part, such as `"$cli"`, stays, its
 * quotes taken off. Read as text, so a command passed as one (`sh -c '…'`)
 * counts as prose.
 */
export function withoutMessages(command: string): string {
  return command.replaceAll(QUOTED, (_, double: string | undefined, single: string | undefined) => {
    const inside = double ?? String(single);
    return /\s/.test(inside) && !inside.includes('$(') ? "''" : inside;
  });
}

/** An assignment of the CLI, by its name or a path to it, to a shell variable: `cli=niyam`. */
const NAMES_CLI = new RegExp(String.raw`(?:^|[\s;&|(])(\w+)=(?:[^\s;&|()]*/)?${CLI}(?=[\s;&|)]|$)`, 'g');

/**
 * Whether a hook's command runs `niyam session-start`, whatever it prints:
 * the CLI by its name, a path to it, or a variable the command sets to
 * either, then the word session-start. onboard knows its SessionStart hook
 * by this, so one whose message a repository changed is still its own (#810).
 */
export function runsSessionStart(command: string): boolean {
  const text = withoutMessages(command);
  const variables = [...text.matchAll(NAMES_CLI)].map(([, name]) => String.raw`\$(?:${name}|\{${name}\})`);
  const cli = [String.raw`(?:[^\s;&|()]*/)?${CLI}`, ...variables].join('|');
  return new RegExp(String.raw`(?:^|[\s;&|(])(?:${cli})\s+session-start(?=[\s;&|)]|$)`).test(text);
}
