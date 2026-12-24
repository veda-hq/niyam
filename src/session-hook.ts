import { reachesGitHub } from './guard.ts';
import { CLI } from './names.ts';
import { commands } from './shell.ts';

/** What may stand before a command's own name: a shell's keywords, programs that run another, and assignments. */
const BEFORE = /^(?:if|then|else|elif|do|while|until|!|\{|exec|command|time|env|nohup|timeout|\d+[smhd]?)$|^\w+=/;

/** The simple commands a hook's command runs, each as its words from the program's name on. */
function programs(command: string): string[][] {
  return commands(command, () => undefined).map(({ words }) => {
    const texts = words.map(({ text }) => text);
    // Past the last word it reads as "undefined", which stands before nothing.
    while (BEFORE.test(String(texts[0]))) texts.shift();
    return texts;
  });
}

/** The CLI, by its name or a path to it. */
const IS_CLI = new RegExp(String.raw`^(?:[\s\S]*/)?${CLI}$`);
/** An assignment of the CLI to a shell variable, `cli=niyam`, as a word with its quotes taken off. */
const NAMES_CLI = new RegExp(String.raw`^(\w+)=(?:[\s\S]*/)?${CLI}$`);

/**
 * Whether a hook's command runs `niyam session-start`, read as a shell would
 * read it, so a message, an argument or a comment that names it does not
 * count: the CLI by its name, a path to it, or a variable the command sets
 * to either. onboard knows its SessionStart hook by this, so one whose
 * message a repository changed is still its own (#810).
 */
export function runsSessionStart(command: string): boolean {
  let line = command;
  for (const { text } of commands(command, () => undefined).flatMap(({ words }) => words)) {
    const name = NAMES_CLI.exec(text)?.[1];
    if (name !== undefined) line = line.replaceAll(new RegExp(String.raw`\$(?:${name}\b|\{${name}\})`, 'g'), CLI);
  }
  return programs(line).some(([program, argument]) => IS_CLI.test(String(program)) && argument === 'session-start');
}

/**
 * Whether a hook's command names `gh` or git's remote commands in what it
 * prints alone, as onboard's SessionStart hook tells a locked-out session
 * not to run them: no program in it but `echo` and `printf` is given them.
 */
export function onlySaysGitHub(command: string): boolean {
  return programs(command).every(([program, ...rest]) => program === 'echo' || program === 'printf' || !reachesGitHub([program, ...rest].join(' ')));
}
