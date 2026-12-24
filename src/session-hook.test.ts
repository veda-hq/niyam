import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GUARD_COMMAND, HOOK_COMMAND } from './onboard.ts';
import { HOOK_COMMAND_0610, HOOK_COMMAND_069 } from './older-texts.test.ts';
import { onlySaysGitHub, runsSessionStart } from './session-hook.ts';

describe('runsSessionStart', () => {
  it("takes onboard's hook, whatever its messages say", () => {
    for (const command of [HOOK_COMMAND, HOOK_COMMAND_0610, HOOK_COMMAND_069]) {
      assert.equal(runsSessionStart(command), true, command);
      assert.equal(runsSessionStart(command.replaceAll('tell the owner', "ask Alok; don't go on")), true);
    }
  });

  it('takes the CLI by its name, a path to it, or a variable set to either, wherever a command may start', () => {
    for (const command of [
      'niyam session-start',
      '"$HOME/.config/niyam/bin/niyam" session-start',
      '"$HOME/Library/Application Support/niyam" session-start',
      "'/opt/a b/niyam' session-start",
      'command -v niyam >/dev/null && niyam session-start || exit 0',
      'timeout 60 niyam session-start 2>&1',
      'timeout 5m niyam session-start',
      'NIYAM_X=1 exec niyam session-start',
      '(niyam session-start)',
      '{ niyam session-start; }',
      'if ! niyam session-start; then exit 1; fi',
      'if true; then niyam session-start; else niyam env; fi',
      'while read -r x; do niyam session-start; done',
      'echo starting\nniyam session-start',
      'cli=niyam; "$cli" session-start',
      'export run="$HOME/bin/niyam"; ${run} session-start',
      'said=$(niyam session-start)',
      'echo "$(niyam session-start)"',
      "bash -c 'niyam session-start'",
    ]) {
      assert.equal(runsSessionStart(command), true, command);
    }
  });

  it('takes no hook that prints it, passes it on, or comments on it, nor one that runs something else', () => {
    for (const command of [
      GUARD_COMMAND,
      'echo niyam session-start',
      'echo "run niyam session-start by hand"',
      'echo "$(date); niyam session-start"',
      "printf '%s\\n' 'niyam session-start did not run'",
      'true # niyam session-start',
      '# then: niyam session-start\ntrue',
      'cat <<END\nniyam session-start\nEND',
      'command -v niyam session-start',
      'niyam session-starter',
      'niyam env session-start',
      'niyam env; other session-start',
      'my-niyam session-start',
      './time niyam session-start',
      '7zip niyam session-start',
      './x=y niyam session-start',
      '"$cli" session-start',
      '"$undefined" session-start',
      'cli=niyam; "$other" session-start',
      'cli=niyam; "$client" session-start',
      'cli=niyam-old; "$cli" session-start',
      'cli=my-niyam; "$cli" session-start',
      'bash .claude/hooks/start.sh',
      '',
    ]) {
      assert.equal(runsSessionStart(command), false, command);
    }
  });
});

describe('onlySaysGitHub', () => {
  it('passes what a hook prints, and no call it makes', () => {
    for (const command of [HOOK_COMMAND, 'echo "do not run gh here"', "if true; then printf '%s\\n' 'no git push'; fi", 'niyam session-start', '']) assert.equal(onlySaysGitHub(command), true, command);
    for (const command of ['gh pr list', 'echo hi; git push', "bash -c 'gh pr view'", 'echo "as $(gh api user)"', 'if gh auth status; then true; fi', 'GH_TOKEN=x gh pr list']) {
      assert.equal(onlySaysGitHub(command), false, command);
    }
  });
});
