import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GUARD_COMMAND, HOOK_COMMAND } from './onboard.ts';
import { HOOK_COMMAND_0610, HOOK_COMMAND_069 } from './older-texts.test.ts';
import { runsSessionStart, withoutMessages } from './session-hook.ts';

describe('runsSessionStart', () => {
  it("takes onboard's hook, whatever its messages say", () => {
    for (const command of [HOOK_COMMAND, HOOK_COMMAND_0610, HOOK_COMMAND_069]) {
      assert.equal(runsSessionStart(command), true, command);
      assert.equal(runsSessionStart(command.replaceAll('tell the owner', 'ask "Alok" nothing')), true);
    }
  });

  it('takes the CLI by its name, a path to it, or a variable set to either', () => {
    for (const command of [
      'niyam session-start',
      '"$HOME/.config/niyam/bin/niyam" session-start',
      "'/opt/a b/niyam' session-start; niyam session-start",
      'command -v niyam >/dev/null && niyam session-start || exit 0',
      'timeout 60 niyam session-start 2>&1',
      '(niyam session-start)',
      'cli=niyam; "$cli" session-start',
      'export run="$HOME/bin/niyam"; ${run} session-start',
      'said=$(niyam session-start)',
    ]) {
      assert.equal(runsSessionStart(command), true, command);
    }
  });

  it('takes no hook that only names it, runs another command of the CLI, or runs another program', () => {
    for (const command of [
      GUARD_COMMAND,
      'echo "run niyam session-start by hand"',
      "printf '%s\\n' 'niyam session-start did not run'",
      'niyam session-starter',
      'niyam env; other session-start',
      'my-niyam session-start',
      '"$cli" session-start',
      'cli=niyam; "$other" session-start',
      'cli=niyam-old; "$cli" session-start',
      'cli=niyam; "$client" session-start',
      'bash .claude/hooks/start.sh',
      '',
    ]) {
      assert.equal(runsSessionStart(command), false, command);
    }
  });
});

describe('withoutMessages', () => {
  it('leaves out quoted prose, and keeps quoted words and what a quoted text runs', () => {
    assert.equal(withoutMessages('"$cli" run \'one\' "" "two words" \'three words here\''), "$cli run one  '' ''");
    assert.equal(withoutMessages('echo "as $(gh api user)"'), 'echo as $(gh api user)');
    assert.equal(withoutMessages('echo "a \\" gh b" next'), "echo '' next", 'an escaped quote ends nothing');
    assert.equal(withoutMessages('echo "a\\ gh" next'), "echo '' next", 'nor does an escaped space');
    assert.equal(withoutMessages("echo 'a \" b' \"c\""), "echo '' c", 'nor does the other kind');
  });
});
