# niyam

niyam (नियम, rule) was named process-rules until 0.6.3. Its repository moved
from athya-hq/process-rules to veda-hq/niyam, and GitHub forwards the old
address. Since P-57 no release reads or writes the old names: see
[Renamed from process-rules](#renamed-from-process-rules).

Work rules for a repository that tracks its work in GitHub Issues and a GitHub
Project, with an owner account that approves and an agent account that builds.

Any repository can adopt it. No server, database or dashboard: a CLI, git
hooks and a shared GitHub Actions workflow.

## Status

Early. The CLI runs `machine`, `doctor`, `session-start`, `guard`, `onboard`, `propose`, `upgrade` and `owner-step`. What comes next, and in what
order: the Slice issues under
[niyam roadmap v1](https://github.com/veda-hq/niyam/issues/22),
on the Project [process-rules work](https://github.com/orgs/athya-hq/projects/2) (its title from before the rename);
[docs/roadmap.md](docs/roadmap.md) keeps version v1 as approved. Decisions:
[docs/decisions.md](docs/decisions.md). Traps learned while building it:
[docs/lessons.md](docs/lessons.md).

GitHub means github.com: it is the only supported host. GitHub Enterprise
Server and GitHub Enterprise Cloud with data residency (GHE.com) are not
supported yet; every GitHub address in the CLI comes from one host constant,
so a host setting can be added later.

Claude Code is one agent runner among others. Its SessionStart hook gives a
session the agent identity and the GitHub lock; an agent run from any other
tool on a Mac (Codex, Cursor, Copilot's agent, Aider, a plain script) gets
the same through `niyam env` (see Agents outside Claude Code below).

## Agent identity on a Mac

macOS is the supported platform: the agent's token lives in the macOS
keychain. On any other platform `machine` and `doctor` refuse, and
`session-start` keeps GitHub locked out of the session; Claude cloud sessions
need no keychain and work as before, and `doctor` runs its cloud checks there
(see Claude cloud sessions below). The token is read and stored through
one token-store interface (`src/token-store.ts`), so a Linux or Windows store
can be added there when an adopter needs one.

The adopting repo names its accounts in `.github/niyam.json`:

```json
{ "owner": "example-owner", "agent": "ExampleBot" }
```

Each of `"owner"` and `"agent"` is a login or a non-empty list of logins,
such as `"owner": ["example-owner", "second-owner"]`; no account may be both.
Every check accepts anyone in a list: an approval, a 👍 or a `Decision:`
comment from any owner counts, and proposals, commits, pushes and pull
requests from any agent count as agent work. A Mac's agent sessions work as
one agent: the only one listed, or else the one listed that `machine` set up
on that Mac; with none of them set up there, or more than one, session-start
keeps GitHub locked out rather than guess. Messages that send someone to fix
a setup name the first owner. `onboard` writes the one-login form, and on a
repo whose settings list several it works as the owner named, else the
one the run's browser sign-in is, which must be listed, and the agent named,
else the one set up on the Mac; it leaves the lists as they are.

`niyam machine ExampleBot`, run once per Mac and agent account (inside
an adopting repo the name can be left out), needs no client repo. It makes the
agent's signing key (`~/.ssh/<agent, lowercased>_signing`), opens GitHub's
classic-token page with the scopes filled in (`repo`, `workflow`, `read:org`,
`project`, `write:ssh_signing_key`, `read:packages`) and reads the token through a hidden prompt
into the keychain (service `niyam`), refusing a fine-grained token,
missing scopes or no expiry. `read:packages` lets it install the private packages
on GitHub Packages that the agent account may read, which `repo` does not cover.
A token stored before niyam asked for that scope (#795) keeps working: `machine`
leaves it in place, and it and `doctor` mark it `▲` until you tick the scope on
the token at https://github.com/settings/tokens, signed in as the agent, and
press Update token. GitHub's docs do not say whether the token then keeps its
value; it did when we tried it on 17 December 2026, so nothing needed pasting
again. If GitHub ever refuses the stored one after an edit, `doctor` says so
and `machine` takes a new one. It then registers the key as the agent's signing key, writes
`~/.config/niyam/<agent, lowercased>/session.sh`, and writes the
launcher `~/.config/niyam/bin/niyam`, which the Claude Code
hooks and the pre-push git hook run. Releases before P-55 wrote both under
`~/.config/process-rules/`, which nothing reads since P-57: `machine` removes
that folder, whole, once it has written the new one, and deletes the keychain
entry under the service `process-rules` once the `niyam` one holds the same
token (see Renamed from process-rules). The launcher names the node that ran `machine` by its real path (not a version
manager's per-shell one, which the Claude app's hooks may not have), so the
hooks need no node on their `PATH`. Why a classic token: [docs/decisions.md](docs/decisions.md).

`machine` first works out what it would change, changing nothing, and shows
one plan, in the same layout as `onboard`, listing only what changes. Then it
asks once:

```
◆  niyam machine   AGENT
│
◇  This Mac
│    signing key   ~/.ssh/agent_signing (new)
│    token         classic, in the keychain (new)
│    session file  new
│    launcher      ~/.config/niyam/bin/niyam
│
◇  GitHub — as AGENT
│    signing key  register
│
◆  Go ahead?   ● Yes  ○ No
```

No changes nothing. `--yes` goes ahead without asking, and `--dry-run` shows
the plan and stops. When nothing would change, it asks nothing and says
`◇  This Mac is set up for AGENT`, with or without a terminal. Otherwise,
with no terminal it refuses in one line unless given `--yes` or `--dry-run`.
A stored token GitHub refuses, or one that ends within 14 days, shows in the
plan as replaced. After the yes, each step shows as one `◇` line, or `■`
with why when it fails. The token's step opens GitHub's page, says in a few
short lines what to do there, and asks for the paste, hidden. A failed key,
token or key registration stops the run there, and nothing after it changes.
A failed lockout step stops nothing and goes under "Worth fixing". A run
that finishes ends with that group of `▲` lines, each with its one-line fix,
and `└  AGENT is ready on this Mac`. The SessionStart hook sources the
session file, so nothing is left to do by hand.

The trade-off, for adopters: the agent account holds one classic token, and
its `repo` scope reaches every repository the agent account can access, not
only the adopting one. Invite a dedicated agent account to the repositories
it works in and nothing else; the expiry bounds the rest. It is classic for
now because a fine-grained token waits on an organisation owner's approval
wherever the organisation requires it, reaches no repository where the agent
is only an outside collaborator, takes one token per organisation, and
cannot register the agent's signing key when an organisation owns it. An organisation or
enterprise that blocks classic tokens cannot adopt niyam yet:
`onboard` names the block and that an organisation owner can allow classic
tokens under Settings → Personal access tokens. A fine-grained token or a
GitHub App waits for adoption outside Athya.

A client's `.claude/settings.json` locks GitHub out of every session before
any hook runs: its `env` holds the lock's variables (a `GH_TOKEN` GitHub
refuses, no credential helper, GitHub's SSH remotes on HTTPS and every other
SSH remote refused), so a session whose hook never ran or failed reaches
GitHub as nobody, never as the owner. In a Claude cloud session the
SessionStart hook lifts it only once GitHub says the session is the agent
(see Claude cloud sessions below).

In Claude Code, the client's SessionStart hook runs `niyam
session-start`. It appends a lock to `CLAUDE_ENV_FILE`: a token GitHub refuses,
no credential helper, nothing inherited that could bring one back (`git -c`
injection, `GIT_CONFIG`, askpass), GitHub's SSH remotes on HTTPS and every
other SSH remote refused. Then, when this Mac has the session file `machine`
wrote for the agent the repo's settings name, exactly as `machine` writes it,
it appends that file, which replaces the lock with the agent's identity. Any
other outcome leaves GitHub locked out and says why, so a session never falls
back to the owner's login. When the CLI is missing or fails, the hook still
tells the session to stop, with what the CLI printed.

The line that tells a local session it works as the agent also tells it to
turn Auto-fix on for each pull request it opens. The Claude desktop app's
Auto-fix wakes a session on CI failures, merge conflicts and review comments,
and the app turns it on for a new pull request by itself only while that
session is open on screen, so a session started in the background (as a
coordinator starts its slice sessions) opens its pull request with Auto-fix
off. So after `gh pr create`, when the app's `ccd_pr` tools are there and
`get_status` shows `auto_fix` off, the session turns it on with
`set_monitor`. The app checks that the session opened the pull request and
that its `gh` login wrote it, which holds for the agent's own pull requests.
In auto mode the classifier refuses those calls unless the repo's
`.claude/settings.json` allows them, so `onboard` adds `mcp__ccd_pr__bind_pr`,
`mcp__ccd_pr__get_status` and `mcp__ccd_pr__set_monitor` to its
`permissions.allow`, and `doctor` warns under "This repo" (`▲`) about each
one an onboarded repo's file lacks. They reach the app only, not GitHub.
Claude Code applies deny before allow, so where the file's
`permissions.deny` matches one of the tools (by its name, `mcp__ccd_pr`,
`mcp__ccd_pr__*` or another glob after `mcp__ccd_pr__`, `mcp__*` or `*`),
`onboard` adds no rule for it and says so in its plan, and `doctor` marks it
denied on purpose (`✓`). A group denied whole leaves nothing to fix; in a
group denied in part, `doctor` still warns (`▲`) about each other rule the
file lacks.

Before each Bash command, the client's PreToolUse hook runs `niyam
guard`: a command running `gh` or a git command that reaches a remote (push,
fetch, pull, clone, ls-remote, submodule, and `remote` update, prune, show (not `-n`),
`add -f`/`--fetch` (unless a later `--no-fetch`) and `set-head -a`/`--auto`;
not `remote get-url` and the other local `remote` subcommands) is refused,
with the reason,
unless session-start gave this session the agent identity. Hooks cannot see
the variables session-start gives the session's shells, so session-start
records how it left each session in
`~/.config/niyam/sessions/<session id>.json` and the guard reads that.
A command not naming `gh` or `git` as a word goes ahead without starting the CLI;
when the CLI cannot run, every command naming either is refused.

The guard also reads each comment an agent session posts or edits through
`gh`: `gh issue comment`, `gh pr comment`, and `gh api` on a comments
endpoint or in a GraphQL comment mutation, its body inline, in a heredoc, in
`$(cat file)`, or from `--body-file`, `-F body=@file` or `--input`. A
comment that asks the owner (it opens with `Needs you:` or `Proposal:`, past
any Markdown emphasis, or names an owner login, with or without `@`) must
link a published page (`https://pages.athya.fashion/…`, a site of the owner's
own, or `https://claude.ai/artifact/…` or `https://claude.ai/code/artifact/…`)
and fit 500 characters; otherwise it is
refused, naming the rule and the fix: publish the page, then post the
question, the link and how to answer. In auto mode the classifier refuses
the publish as communication unless the repo's `.claude/settings.json`
allows it, so `onboard` adds `mcp__claude-artifacts__publish_version`,
`mcp__claude-artifacts__publish_files` and
`mcp__claude-artifacts__edit_version` to its `permissions.allow` (none
where `mcp__claude-artifacts` or `mcp__claude-artifacts__*` allows the whole
server), and `doctor` warns (`▲`) about each one an onboarded repo's file
lacks. A repo that publishes its pages another way may deny the artifacts
server on purpose. Where the file's `permissions.deny` matches one of the
three, as for the Auto-fix rules above, `onboard` adds no rule for it and
its plan says so, and `doctor` marks it denied on purpose (`✓`). A deny of
the built-in `Artifact` tool matches all three: the Claude CLI then never
adds the artifacts server to a session (`artifact_tool_denied`,
veda-hq/veda#677), so `Artifact` alone is enough. Only the bare name
counts, not `Artifact(…)` or `ArtifactData`. A new page is private to its owner; a republish to a page already
shared changes what its readers see, with no prompt. A body the guard cannot read in full
(a variable, a command substitution other than `cat`) is judged by what it
spells out; where that asks the owner, or the body opens with the unknown
part, it is refused with how to write it so the guard can read it; so is a comment with no body in the command, which gh would take from an editor, a prompt or the browser. Commands inside `$(…)`, backquotes and `sh -c` are read too. `propose`
posts through GitHub's API, not through `gh`, so this check does not see
it; `propose` holds its own comments to the same rule before posting them.

The session file holds no secret: `GH_TOKEN` is read from the keychain on each
use, and is a value GitHub refuses when the keychain has none. Git gets a
credential helper that drops every earlier one and hands the agent's token to
github.com only, commits as the agent's no-reply address and signs with its
key.

The lock lives in the session's environment, which a session that ignores it
could change. So `machine` also locks the owner away, as optional hardening
for a machine that runs agents. Its plan lists signing `gh` out of every
account other than the agent's, active or not, and removing a git password
for github.com saved in the macOS keychain. The one yes covers them, and a no
leaves them in place with everything else. On a laptop you also use for your
own work, saying yes signs you out of your own GitHub tooling. The stronger
alternative is a separate macOS user that runs only the agent sessions: none
of your logins, keychain or SSH keys are in it, and nothing of yours is signed
out. A sign-out that fails stops nothing; it goes under "Worth fixing". So
does each SSH key in `~/.ssh` with no passphrase, with
`ssh-keygen -p -f <key>` to add one; agents' signing keys are left out,
since sessions sign with them and they have no passphrase on purpose. The owner's SSH access is left alone,
since it is the owner's own way to GitHub (docs/decisions.md). Agent sessions
send GitHub over HTTPS and refuse SSH, and the pre-push hook refuses their
pushes over SSH. `doctor` names the account SSH reaches GitHub as without
asking (a key in the SSH agent or the keychain), as fine.

Releases before 0.5.21 asked about each lockout step on its own, and recorded
what was declined in
`~/.config/niyam/<agent, lowercased>/lockout-declined.json` (under
`~/.config/process-rules/` before P-55, which nothing reads since P-57).
`doctor` reports a login or password in that record as your choice instead of
warning, and an account signed in later is still a warning. Once a `machine`
run locks them away, the record goes.

When `machine` signs an account out of `gh`, "Worth fixing" ends with two
steps only you can take. Restart the Claude desktop app: it keeps the `gh`
token it read before the move until it restarts, so until then its own
GitHub actions (Auto-fix, the PR bar) run as you, and Auto-fix refuses the
agent's pull requests. And revoke the old token on GitHub (Settings →
Applications → Authorized OAuth Apps → GitHub CLI): `gh auth logout` deletes
it from the Mac but does not revoke it. `machine` records the move in
`~/.config/niyam/<agent, lowercased>/gh-moved.json`, and `doctor`
repeats both steps while the desktop app was started before it. `doctor`
cannot see whether the token was revoked, so once the app has restarted it
no longer reminds you to revoke it.

The owner is never signed in to `gh`, and needs no sign-in kept anywhere on
the Mac. When a run of `onboard` (or `onboard --add`) reaches a step that
acts as the owner (giving the agent access, setting up the board, or
setting the `FIGMA_LIBRARY` secret from an older setting), it
asks for one browser approval, which serves the rest of that run; a run
with no such step asks for none. That approval comes after the plan's yes,
unless only it can tell what the plan is: which of several owners the
settings list ran it, or, on a first run with no owner named, whom to
suggest; the pull request then says so. It runs `gh auth login --web` into a
fresh temporary `gh` folder, asking for gh's own scopes (`repo`,
`read:org`, `gist`) plus only those the run's features add (`project` for
the board, and `admin:org` in an organisation), reads the token from
there, refuses it unless it is the owner's, and deletes the folder
whatever happens. Its line names the account to sign in as (each owner the
settings list, while the run has not chosen one). `onboard` reads `gh`'s
output rather than showing it: it shows the one-time code and opens the
link in the browser, drops `gh`'s tips and its notes about setting up that
temporary folder, and shows any other line, an error included, as `gh`
wrote it. When GitHub answers `request_failed` before it gives a one-time
code, `onboard` waits 3 seconds and asks once more, and so does
`owner-step`. The
token lives in the command's memory for that run; the owner's own `gh`
config and keychain are never read or written, so there is nothing to sign
out of afterwards.

A request to GitHub or Figma that gets no answer at all stops the command
with which request it was and why, such as `GET
api.github.com/repos/…/actions/secrets/public-key could not be made:
ECONNRESET (other side closed)`, never its query or token. A GET, PUT or
DELETE, which can be repeated safely, is tried once more a second later
first; a POST or PATCH never is. A call with a time limit keeps it for
both tries, and one that runs out of time stops with that, not tried
again.

`niyam doctor` only reads. It re-checks the key, the token and its
scopes (`▲` for one with neither `read:packages` nor the wider `write:packages`, `✗` for any other missing), the key's registration, the session file, that the launcher runs,
that the CLI is the newest release (`▲` when a newer one is out, fixed by
`niyam upgrade`) and the only `niyam` on `PATH` (`✗`
otherwise, naming each copy and its version), anything left from before
niyam (`~/.config/process-rules/`, or a keychain entry under the service
`process-rules`: `▲`, which `niyam machine` removes), and
what of the owner's an agent session could reach, any `owner-step` folder
left behind (`▲`, saying whether it still holds a token; see Owner steps), and, in a repository with
the board on, the organisation's issue types (see Issue types), and, in every
onboarded repository, that GitHub deletes a merged pull request's branch
(`delete_branch_on_merge`: `✗` when off, naming the repository's settings
page for the owner, since turning it on takes an admin; #557), and, where the settings turn
`work-rules` on, the shared Guard's caller (`✗` when it is missing or not
as `onboard` writes it at `niyam.yml`'s release; with `work-rules` off none is
missing, and one still there is `▲`, since `onboard` no longer moves its pin;
see The shared Guard). It shows them grouped as
This Mac, GitHub and This repo, one line each: `✓` fine, `▲` worth fixing,
`✗` broken. Each problem line ends with its fix:

```
◆  niyam doctor   AGENT
│
◇  This Mac
✓  signing key ~/.ssh/agent_signing
✓  session file
✗  launcher missing, so hooks need node on PATH → niyam machine
▲  niyam 0.5.20 runs here; 0.5.30 is out → niyam upgrade
│
◇  GitHub — as AGENT
▲  token ends in 11 days → niyam machine
✓  signing key registered
│
└  3 to fix
```

It closes with `└  All good` or `└  N to fix`, and exits 1 when anything is
`✗`. A token that ends within 14 days is `▲`, and still exits 0. It needs no
terminal. In a Claude cloud session it runs the cloud checks instead (see
Claude cloud sessions below).

### Agents outside Claude Code

`niyam env` gives any shell the lines session-start gives a Claude Code
session: the GitHub lock, then, when this Mac has the session file `machine`
wrote for the repo's agent, exactly as `machine` writes it, that file, which
replaces the lock with the agent's identity. Run it in the repo, with the
agent's runner started from it:

```sh
niyam env -- codex
niyam env -- aider --model sonnet
```

`niyam env -- <command>` runs the command under those lines through
`/bin/sh`, so a runner started this way cannot start without niyam. To give
a shell itself the identity, as a runner's own startup script would:

```sh
eval "$(niyam env)"
```

Lead with the first form for runners: when niyam is missing from PATH,
`eval "$(niyam env)"` evaluates nothing and leaves the shell acting as the
owner. A script can guard it with `lines=$(niyam env) || exit` before
`eval "$lines"`, which also stops when GitHub stays locked out. A shell
tracing its commands (`set -x`) prints the token as `eval` exports it, so
turn tracing off around it, or use the wrapper, whose shell traces nothing.

One line on standard error says which account the shell works as, or why
GitHub stays locked out, with the fix; printing exits 0 as the agent and 77
when locked, and every failure still prints the lock, never the owner's
login. Run with a command, it runs the command locked when it cannot work as
the agent, and exits with the command's code. The token is never in its
output: the session file holds the keychain command that reads it, and the
shell runs that command itself.

The session file sets `NIYAM_AGENT`, so the pre-push hook checks every push
from such a shell, as it does in Claude Code. What other runners lack is
Claude Code's PreToolUse guard; the lock and the pre-push hook hold there,
as they hold for what a script runs inside Claude Code. A runner started
without `niyam env` acts as the owner, since nothing on the Mac tells its
shell from the owner's (P-18), and only PR identity catches its work, after
the push. Claude cloud sessions keep session-start's cloud path; there, and
on any platform without a token store, `niyam env` prints the lock alone.

## Adopting

1. On each Mac that runs agent sessions: `niyam machine <agent>`.
   Only you can run it: it asks for the agent's token and makes its signing
   key. `onboard` refuses on a Mac it has not set up, naming what is missing.
2. In the client repository, as its owner: `niyam onboard`. It
   suggests the owner from the run's browser sign-in (below) and the agent from the accounts
   `machine` set up on this Mac, for you to confirm (or name them:
   `niyam onboard <owner> <agent>`). It first works out everything
   it would change, changing nothing, and prints that as one plan, then asks
   once:

   ```
   ◆  niyam onboard   v0.5.17 → v0.5.20
   │  owner/repo · owner OWNER · agent AGENT
   │
   ◇  Pull request
   │    workflow        pins → v0.5.20
   │    guard caller    new, the shared Guard at v0.5.20
   │    cloud-setup.sh  new, installs v0.5.20
   │    auto-merge      when checks pass
   │
   ◇  GitHub — one sign-in as OWNER
   │    board             set up or check
   │    issue types       org-wide: retype 1, disable 3
   │      example-app#12  Task → Brief
   │      disable         Task, Bug, Feature
   │
   ◇  This Mac
   │    pre-push hook  new
   │
   ◇  Claude cloud — by hand, once per claude.ai account
   │    claude.ai's GitHub  as AGENT
   │
   ◇  Check
   │    one signed test commit by AGENT, deleted after
   │
   ◆  Go ahead?   ● Yes  ○ No
   ```

   It shows only what changes, in a few words each; the pull request's
   description holds each change in full. No changes nothing and opens no
   pull request. `--yes` goes ahead without asking, and `--dry-run` prints
   the plan and stops, changing nothing and signing in to nothing, so where
   only a sign-in could tell which of the settings' owners runs it, a dry
   run asks you to name the owner. Without a terminal, `onboard` refuses
   unless given `--yes` or `--dry-run`. After the yes it shows one line per step, a
   spinner while it works, then a "By hand" group of what GitHub's and
   Claude's APIs cannot do, and last the pull request. Each step there is
   numbered and wrapped to 80 characters, where a link too long for a line
   takes one of its own and may run past it. Each says the whole step: how
   often (now, once for the repository, once per claude.ai account), what
   to do, and its link where it has one. A first onboarding with the review
   routine ends:

   ```
   │
   ◇  By hand
   │    1. Once for owner/repo: in Claude Code, run /schedule and create a
   │       weekly routine on it, with claude.ai's GitHub connected as AGENT and
   │       the prompt below the line in
   │       https://github.com/veda-hq/niyam/blob/v0.6.15/routines/review.md; skip
   │       it if done.
   │
   │    2. Once per claude.ai account: sign in at https://claude.ai/code and
   │       connect GitHub as AGENT (or change it at
   │       https://claude.ai/customize/connectors); skip it if done.
   │
   └  https://github.com/owner/repo/pull/12  merges itself when checks pass
   ```

   It writes `.github/niyam.json`, adds to `.claude/settings.json`
   the lock in `env`, a SessionStart hook running `niyam session-start`, a
   PreToolUse hook running `niyam guard` (each through the launcher `machine`
   writes, else `niyam` on PATH; hooks an older release wrote are replaced
   in place, 0.6.10's too; where sarathi runs the hooks, both go to
   `.claude/sarathi.json`, below), and `permissions.allow` rules
   for `niyam review-thread` (replacing the rule under the old command) and for
   the app's `mcp__ccd_pr__bind_pr`, `mcp__ccd_pr__get_status` and
   `mcp__ccd_pr__set_monitor`, which turn Auto-fix on, and for
   `mcp__claude-artifacts__publish_version`, `publish_files` and
   `edit_version`, which publish the page an ask to the owner links (a
   rerun adds only the ones missing; a file allowing a whole server gets
   none of its rules, and a rule the file's `permissions.deny` overrides is
   left out, the plan saying so), and
   writes `.github/workflows/niyam.yml`, which calls this repository's
   shared checks (`.github/workflows/checks.yml`) from two jobs: `niyam`
   on pull requests and pushes, read-only, and `niyam-weekly` on the
   weekly run, the only one that writes to issues. Each job carries a
   `name:` (`niyam`, `niyam-weekly`, …), so its checks read
   `niyam / Work rules`. With identity alone `onboard` writes no `niyam.yml`.
   With `work-rules` on, it also writes `.github/workflows/niyam-guard.yml`,
   the shared Guard's caller (see The shared Guard below): run by
   `pull_request_target` on pull requests to the default branch, read-only,
   its one job `niyam-guard` only calling
   `veda-hq/niyam/.github/workflows/shared-guard.yml` at the release
   `niyam.yml` pins, passing it the runner alone (see Choosing the runner
   below), so its check is `niyam-guard / judge`. A run again moves
   its pin with the rest, and its branch when the default branch changes.
   `onboard` rewrites a caller it wrote, even one edited by hand, so long as
   its header is still `onboard`'s. Where the repo has a `niyam-guard.yml`
   that `onboard` did not write, it refuses, naming the file, and changes
   nothing. With `work-rules` off it leaves a file of that name alone. In a
   public repository "By hand:" adds one step, once: allow
   `pull_request_target` for the caller under Settings → Actions → Policies,
   since from 2026-12-02 GitHub blocks it there without such a policy. It writes
   `.github/niyam/cloud-setup.sh`, which installs the CLI in Claude
   cloud sessions at the version the workflow pins, or with no workflow at
   its own, and writes it again on
   every run (see Claude cloud sessions below); a cloud session with no
   niyam runs it from the SessionStart hook, so there is nothing to paste,
   and the first time, the plan lists the one connection of claude.ai's
   GitHub as the agent, once per claude.ai account. When the agent has no
   signing key on GitHub titled `niyam cloud signing`, the plan's Claude
   cloud group also lists one, "signing key  for AGENT, on the clipboard":
   as its last step, after the pull request opens, `onboard` registers it as
   `niyam cloud-key` does (below), and "By hand:" starts with the paste
   into each cloud environment's variables. It makes the key in memory when
   it plans, so the pull request's `.github/niyam.json` pins the key's
   public half among the agent's cloud signing keys, which cloud sessions
   check theirs against (see Claude cloud sessions below). The key is the
   agent's, not the repository's, so onboarding a second repository finds
   it, pins it there and makes none. A key that fails only warns, leaving
   the pull request and every step before it in place; no environment holds
   the key it pins. "By hand:" then names `niyam cloud-key <agent>` and
   another `onboard` run instead; so does a run where `cloud-key` would
   refuse, in a Claude Code or cloud session. A dry run plans no key. Where the
   repo still has `.github/process-rules/cloud-setup.sh`, which releases up
   to 0.6.10 wrote beside it, the pull request deletes it, but only where it
   leaves `.github/niyam/cloud-setup.sh` (one the run could not write, as
   when GitHub names no sha256 for the release, keeps the old file too), and
   the description says to delete niyam's part of a Setup script pasted
   before 0.6.10. It checks the agent can
   push. With no access, or read access only (a public repo, or an
   organisation's base permission), the plan gives it write access as you
   and accepts the invitation as the agent; and `onboard` names
   an organisation that
   requires SAML authorisation or blocks classic tokens. As the owner (with
   the `project` scope, and `admin:org` in an organisation), it sets up the
   work board: the organisation's issue types
   (Work item, Slice, State, Decision, Brief; see Issue types below), the repo's labels (`approved`,
   `needs-owner`, `mechanical`, `veto`, `expiring`, `cannot-run-here`), and a
   Project "<repo> work" linked to the repo. It makes that Project by copying
   the product's public [niyam template](https://github.com/orgs/athya-hq/projects/4),
   which holds the fields Step (Frame, Specify, Slice, Build, Done), Decision
   and Review date and the views Needs
   you (`label:needs-owner is:open`), Board (`type:Slice,Brief`, by Status,
   showing linked pull requests), Work items (`type:"Work item"`, grouped by Step), Decisions
   (`type:Decision`, grouped by Decision) and Reviews due (`"Review
   date":<=@today`), with its workflows. A copy lacks one workflow: Auto-add
   to project, which names a repository, and which GitHub's API can neither
   create nor set. Without it, a Work item or Slice an agent opens is on no
   board, so "By hand:" names it, and Auto-add sub-issues to project when a
   Project lacks that too, with the repository and the filter
   `is:issue is:open` to give it. What the board lacks is known only once you have signed in, so the
   plan says "set up or check"; issue types are an organisation-wide
   setting, so the plan says "org-wide" and lists what it would change. If
   a copy's workflows arrive off, "By hand:" links where to turn them on.
   Auto-add adds an issue only as it opens or changes, never one already
   open: `niyam board-audit` (below) lists those. A
   Project of that title made before the template is left as it is: the plan's
   yes does not replace it. When GitHub refuses the copy, or for such an
   older Project, `onboard` adds the fields and makes or updates the views
   itself, and "By hand:" links the Project for the three things GitHub's API
   cannot set: the Type column on Needs you (`+` at the right of the
   headers → Type, then Save), the grouping, and the auto-archive workflow.
   GitHub's API cannot even see a Type column, so `onboard` sends a view's
   columns only when they differ from what it asks for: a rerun keeps Type.
   When it does set Needs you's columns, it says Type may be gone and how to
   add it again. On any Project it
   adds an option a field lacks, such as Step's Done on one made before it,
   sending each option it keeps with its id, so no item loses its value. The Board keeps a
   closed slice or brief in Done until that workflow archives it, with the
   filter `is:closed updated:<@today-7d`: a week. A view's filter cannot do
   this, since GitHub's Project filters join different fields with AND alone
   and have no closed date, and GitHub's API can neither read nor set a
   workflow's filter. Last, it pushes
   one signed test commit as the agent to a throwaway branch, checks GitHub
   shows it Verified by the agent (asking again when the network or GitHub
   fails for a moment), and deletes the branch. The steps that act as you
   (giving the agent access, the board, the `FIGMA_LIBRARY` secret) share one browser approval, for
   that run only. The token is read from that throwaway gh folder's own
   `hosts.yml`, never through `gh auth token`, which reads your own gh
   login in the macOS keychain first. When the token lacks a scope the run
   asked for, `onboard` asks for the missing ones once more, a second
   approval, with `gh auth refresh` in the same folder. The files git tracks in your checkout are never changed: once every step has run,
   `onboard` commits the files it changes as the agent, signed, on the
   branch `niyam/onboard` from the default branch's tip, in a
   temporary repository it deletes afterwards, pushes it as the agent and
   opens the agent's pull request (or updates the one an earlier run opened),
   titled `chore(niyam): onboard at v<version>`, as Conventional
   Commits reads it, and its commit the same. Where most of the default
   branch's latest 20 commit subjects, merge commits aside, lead with an
   emoji or a gitmoji shortcode, so does the title: the one an earlier
   onboard commit had, else the one the repo puts most on chores, else `🔧`
   (`:wrench:` where shortcodes are the style). Where the default branch's
   Mergify configuration (the first of `.mergify.yml`, `.mergify/config.yml`
   and `.github/mergify.yml`) has a queue rule and queues pull requests by
   itself, through a rule whose actions hold `queue` and whose conditions
   ask for no label, or merge protections' `auto_merge_conditions` set to
   `true` or to conditions that ask for no label, the merge queue merges the pull
   request, and the run ends "<url> the merge queue merges it when checks
   pass". Otherwise it turns on GitHub's
   auto-merge for that pull request as the agent, squashing where the repo
   allows it (else rebasing, else merging), so it merges itself once its
   checks pass, and any review the repo's rules require is given. Where the
   repo does not allow auto-merge, or GitHub refuses it (as it does for a
   pull request already clean to merge), the run still succeeds: it ends
   "Merge <url>", and "By hand:" says why. A run
   that changes no file, or that stops, opens none. A file the default branch has otherwise than your
   checkout is refused, so bring the checkout up to date first. The pre-push
   git hook, which git does not track, is written in place. The work rules
   pass that pull request without a `Slice:` line while it changes only the
   files `onboard` writes. `onboard` leaves the repo's CODEOWNERS as it is:
   when a rule there names you, GitHub asks you to review the agent's pull
   requests that change the files it matches, and the repo's own rules
   decide whether that review is required. An existing `.claude/settings.json`
   keeps its layout: `onboard` adds only its entries, and replaces the hook
   entries an older release wrote where they stand.

   **A `SessionStart` hook in your own words.** `onboard` knows its hook by
   what it runs, `niyam session-start`, in either file, so you may change a
   message it prints: the hook then stays as you wrote it, the plan says so,
   and no second one is added. Such a hook does not get a later release's
   changes to it, so take it out and run `onboard` for those.

   **Under sarathi.** A project that runs its hooks through sarathi, as veda
   does, keeps one settings entry per event, sarathi's, and lists the
   handlers in `.claude/sarathi.json`. For each event where that file exists
   and `.claude/settings.json` runs `sarathi hook <Event>` or
   `.claude/hooks/sarathi.sh <Event>`, with a matcher that lets niyam's hook
   fire, `onboard` writes the hook into `.claude/sarathi.json` instead:
   `SessionStart` as `{ "command": …, "timeout": 600 }` (the time Claude Code
   gives it in the settings, for session-start's installs), and `PreToolUse`
   as `{ "matcher": "Bash", "command": …, "failClosed": true }`. It replaces
   an older release's command there in place, takes niyam's hooks out of
   `.claude/settings.json`, and raises sarathi's own entry's timeout to the
   handler's when it is shorter, as `sarathi check --settings` asks. The lock
   and the `permissions` rules stay in `.claude/settings.json`. The work
   rules count `.claude/sarathi.json` as one of the files `onboard` writes.
   `niyam doctor` warns under "This repo" (`▲`) about a hook in both files
   for the same event, which then runs twice: `onboard` again moves
   niyam's own; any other is the repo's to take out of
   `.claude/settings.json`. The repository needs at
   least one commit. The pull request checks read the settings from the base
   branch, so a pull request cannot rename the agent it is checked against.
   The pull request that first commits them, `onboard`'s, passes PR identity, Work rules
   and Design frames, saying the repo is not adopted on its base yet, as for
   a feature that is off; they apply from the next pull request.

The shared checks run five jobs. **Settings** validates
`.github/niyam.json`, and fails when a job's `niyam-ref`
names another release than the `checks.yml@` line it calls (see Releases and
upgrading). **PR identity** runs on pull requests: every
commit that claims the agent (its login or its no-reply address) must be
Verified as the agent, and agent commits must be pushed by the agent, so agent
work pushed with the owner's login fails. Who pushed comes only from GitHub's
record of the pushes to the pull request's branch (the fork's, for a fork),
never from whoever started the run, so an edit, a reopen or a re-run by anyone
gives the result the push gave. A push GitHub has not recorded yet is waited
for about a minute, then fails until a re-run finds it. A `merge_group` run
passes with nothing to check, since each queued pull request was checked on its
own. So does Mergify's merge-queue draft, but only when it carries nothing else
(#524). That draft is a pull request `mergify[bot]`, a Bot, opened from a
`mergify/merge-queue/` branch of the repository itself, whose title names the
pull requests it tests (for a deep stack, the title counts those ahead and the
body's list names them), as Guard reads it (see Guard). Every commit on it must be
one of two kinds:
- one GitHub lists for a pull request it tests;
- Mergify's own merge of one: two parents, `Merge of PR N`, by `mergify[bot]`
  and Verified as committed by `mergify-commit-signer`, which only Mergify can
  sign as.

Anything else, including a draft a tested pull request's 250-commit limit hides
commits from, is checked as any pull request, saying why. So is anyone else's
pull request on such a branch. **Work rules** runs on the agent's
pull requests: each names exactly one slice, as a line `Slice: #N`, and that
slice may be built:

- it is a Slice issue under a Work item the owner labeled `approved`;
- if it was added to the work item after the approval, the owner approved
  it: a 👍 on the agent's proposal for it, made after it was added, a
  comment starting `Decision:` naming it, or the owner's own request: a
  comment they wrote on the work item before the slice was last added,
  which the slice's body links (`…/issues/<work item>#issuecomment-<id>`)
  and they have not edited since. Which comment asked for the slice is the
  agent's claim, shown in the slice's body: the comment came first, so it
  cannot name the slice;
- each of its State sub-issues closed as not planned after the approval
  carries the owner's approval: a 👍 on the agent's proposal for it, or a
  `Decision:` comment;
- no other open pull request names it. The refusal gives that pull
  request's full address and, for a branch in the repository, the command
  that deletes its branch once it is closed as superseded,
  `git push origin --delete <branch>`: the agent does that itself (#557);
- each State it names with a line `State: #N` is a State sub-issue of the
  slice, and when the slice is closed already, so the pull request is a fix,
  it names at least one open State: the one the fix is filed as.

A pull request already merged or closed merges nothing more, so Work rules
passes it unjudged, saying so: `pr-work-rules: #N is merged; nothing to
judge`, or `is closed` for one closed without merging. Work rules skips
the `closed` event itself, but an event after it, such as an edit to a
merged pull request's description, would otherwise read the slice the
merge closed as a fix still owed (#649).

A refusal that sends the agent to the owner about an issue or a comment,
here, in Guard, in `propose` and in the needs-owner job, names its full
`https://github.com/…` address, once, where it first names it: the
proposal comment's own `#issuecomment-` link where there is one, else the
issue's, and the Approvals issue's. The agent passes that link on, never a
bare number (#557). Guard's refusal for a pull request that names no slice
has no issue to link yet: it says to add the `Slice:` line first.

**A slice in another repository.** A repository whose work is planned in
another one names that repository's slice as `Slice: owner/name#N` or by its
address, `Slice: https://github.com/owner/name/issues/N`, and its States as
`State: owner/name#N`; a bare `#N` is always this repository's. The slice is
read there by the same rules, judged by this repository's owners, with that
repository's own Approvals issue. It counts only where the token reads that
repository. A workflow's own token reads no private repository but its own,
so the pull request check refuses a slice in another private repository,
saying so. The pre-push hook, on the agent's token, can pass it. Slice done
leaves it to its own repository.

**One comment answers a batch.** Settings that name the repository's standing
Approvals issue (`"approvals": N`) let the owner answer many asks at once:
an owner's comment there whose first line opens `Decision: approve`, then
`#N` for each issue it approves (`Decision: approve #31 #12 #40`). Only that
line approves; the lines under it are reasons, so `Not #44 yet` approves
nothing. The work rules take it for a slice added after the approval when it
names the slice and was made after the slice was last added, and for a
dropped State when it names the State and was made after the State was
closed. They read the Approvals issue's comments once a check, only when a
decision is owed. If GitHub cannot find the Approvals issue, it answers
nothing and the check goes on. The shared Guard takes the same answer, if it
is unedited, for a slice added after the approval (#501; see Guard).

A `Decision:` comment, a batch answer included, counts only while it says
what owners wrote: unedited, or edited by owners alone. Repo writers, agents included, can edit anyone's
comment, and only GitHub's GraphQL API (`userContentEdits`) names who made
each edit, so the work rules read it for an owner's edited `Decision:` alone;
an unedited one is read through REST, as before. Where GraphQL is refused, as
in a Claude cloud session, an edited `Decision:` does not count, and the
refusal says why.

**The board follows the work.** When an agent session's push names a slice
the work rules let it build, pre-push moves the board on, as the agent, on
every open Project of the repository's owner that holds the issues: the
slice's Status to In Progress; its work item's Step to Build, since its first
slice has started; and every other Work item of the repository to the Step
GitHub's facts give it. A closed work item is at Done; an open one is at
least Frame, where a new one starts, at least Slice once it has sub-issues,
and at least Build once one of them is closed. Nothing on GitHub marks
Specify, so the owner sets it by hand and it stays. A Step moves only
forward, except that a reopened work item leaves Done, and an option the
owner added to Step is left alone. So once Step has Done, the Work items
view groups no closed work item under Frame, Specify, Slice or Build, and
none under "No Step", but for one the owner put at an option of their own. The items it reads
hold their issues, so this reads no issue on its own. A Project whose Step
has no Done, made before it, gets one line saying so, and `onboard` adds the
option, keeping every item's Step. A workflow's `GITHUB_TOKEN` cannot write to a Project, so the
agent's push does this, with the agent token's `project` scope, with `board`
on, through GitHub's REST API for Projects alone.
A board it cannot read, or a move GitHub refuses, is said and does not stop
the push; a push for a closed slice, such as a fix, moves nothing. A Claude
cloud session's GitHub proxy lets through only `repos/{owner}/{repo}/…`, so
its push never reaches an organization's Projects and says only that the
workflow moves the slice. Once Work rules passes for a pull request from the
repository, the shared workflow's Slice started job makes the same moves,
under the same conditions, with a token from the board GitHub App. It runs
after Work rules on every event Work rules runs on (the pull request opening
or reopening, a push to it, an edit of it) and again when a failed Work rules
is re-run, so a slice that could not be built when its pull request opened
moves once it can. A slice and work item already where they belong are not
written again. A slice no open Project holds gets a line saying it is not
on the board, and one on a Project whose Status has no In Progress option
gets a line naming that Project. The client's
workflow passes it the app's client id and private key as the
`NIYAM_BOARD_APP_ID` and `NIYAM_BOARD_APP_KEY` secrets. With `board` on,
onboard writes them under the `niyam` job's secrets, the pull request job
alone. Where the repository lacks either, its own or its organization's,
and the owner runs onboard at their own terminal, onboard sets the app up as
the owner. If the organization has the app's secrets, onboard shares them,
and the app's installation, with the repository, with no click. If it does
not, the browser opens on GitHub's new-app page with the app filled in
(`niyam board <org>`, organization Projects read and write and Issues read,
no webhook). The owner clicks Create; onboard gets the client id and private
key back from GitHub on 127.0.0.1 and sets them as organization secrets
visible to the repository. The browser goes on to the install page, and the
owner clicks Install. The key is never printed or written to disk. Without a
terminal, in an agent's or a cloud session, or where GitHub refuses a step,
the by-hand list and the pull request say what is left. `niyam doctor` marks
a missing secret ▲.
Without them, the job says so in one line and passes, as it does when the
board refuses: the board never fails a pull request. When a pull request naming a slice merges into the default branch,
the shared workflow comments on the slice, linking the pull request, and
closes it, and the Project's Item closed workflow moves it to Done: a
`Slice: #N` line is not one of GitHub's closing keywords, so GitHub does not
close it. Each State under that slice the pull request names with a line
`State: #N` gets the same comment and is closed as completed too; a State
named only in prose stays open, a State closed as not planned is left as it
is, and so is one under a slice the pull request does not name. A slice or
State GitHub closed already, through a closing keyword such as "Closes #N"
beside it, still gets the comment; one that has it gets no second one.
Then the same job judges the Work item above each slice the pull request
names, and closes it as completed, after a comment naming its sub-issues
and the pull request, once all of these hold: it is open with an owner's
`approved` label on it; its body has a line `**Slices:** all filed`, which
whoever files its last slice adds, since until then it may have slices still
to file; every sub-issue is closed, and so is every State under each Slice;
at least one Slice closed as completed, since one whose slices were all
dropped built nothing and is the owner's to close; no ask waits on it
(`needs-owner`); and it was not reopened after the last of its sub-issues
closed. Otherwise the job says in one line why it stays open. A Work item in
another repository is left to that repository's own jobs, and one with
sub-issues GitHub does not list to the token stays open. That job alone of a pull request's runs writes to issues. It runs only for
pull requests from the repository itself: a fork's run gets a read-only token, so
a slice a fork's pull request builds is closed by hand.

**Work item done, hourly.** A last slice closed by hand, dropped as not
planned, or closed by a pull request in another repository starts no Slice
done run here, and a close made with a workflow's GITHUB_TOKEN starts no run
at all, so no `issues: closed` event could catch it. So the shared
workflow runs `niyam work-done` on the asks job's hourly cron
(`41 * * * *`), as the Hourly job's last step, with that job's
`issues: write`, and on a run by hand, as the Work item done job, with the
weekly job's. It lists the repository's open Work items,
reads further only those whose body says `**Slices:** all filed`, and
closes each one that is done by the rules above, with the same comment,
naming no pull request. It prints one line for each Work item it judged, or
one line when none says its slices are all filed. No client workflow
changes: a client gets the job when its pin moves to a release with it.

**The hourly sweep is one job.** On the asks job's hourly cron
(`41 * * * *`) the shared workflow runs one job, Hourly, since GitHub bills
each job a whole minute however short (#784). It runs `niyam needs-owner`,
`niyam issue-type` and `niyam work-done` in turn, each even if an earlier
one failed, and fails if any did. It takes Work item done's concurrency group
(`niyam-work-done-<repository>`, never cancelled), a 10-minute timeout and
the asks job's permissions. Needs you, Issue type and Work item done run on
their other triggers alone, and Settings skips the hourly cron: every pull
request, push and weekly run still checks the caller's `niyam-ref`. A
client's hourly run so bills one job-minute where it billed four.

**Checking the board.** `niyam board-audit [owner/repo] [--project <title>]`
compares a repository with its Project and changes nothing: the open issues
not on it, the unarchived items whose Status disagrees with their issue
(open but Done, or closed but not Done), and whether Auto-add to project
and Auto-add sub-issues to project are on. Open issues archived on the
Project are listed in one line but not counted, since the audit cannot tell
an archive made on purpose from one made before the issue reopened. The
repository is the clone's here when none is named, and the Project is the
one `.github/niyam.json`'s `"project"` names, else "<repo> work". GitHub's
API shows a workflow's name and whether it is on, not the repository or
filter it adds from, so the audit says so. It reads with `GH_TOKEN`, which
needs read access to the Project, as an agent session has it. Without one,
as in the owner's terminal, it reads as the agent, with the token `machine`
keeps in the keychain: the agent the clone's settings name, or outside a
clone the one `machine` set up on this Mac. So it needs no `gh` signed in,
and never the owner's own token. With no such token, or several agents and
none named, it says so and reads nothing; so it does in a locked session,
whose `GH_TOKEN` is the lock's placeholder. It exits 0 when the board matches,
3 when something is to fix, and 1 when it could not check. A Claude cloud
session's GitHub proxy refuses GraphQL and an organisation's Projects
(veda-hq/niyam#399), so there it says it cannot run and checks nothing.

**What needs the owner.** A request the owner made on the work item is its
own approval, linked as above. A fix needs none: it restores what the owner
approved and changes nothing they would see beyond it, so it is filed as a
State under the slice it fixes and its pull request names that slice, with
`Slice: #N`, and the State, with `State: #N`, which closes the State on merge. The
State needs no approval, though that slice's own approval rules still apply,
as for any pull request naming it. A request made in chat is filed as a slice quoting the
owner's words and proposed once. Anything else the agent adds, a fix filed
as its own slice included, waits for the owner's 👍.

**Filing a State.** In an agent session, `niyam state <slice> --title
"<what this batch builds>"` files that State: an issue of type State, its
body `Part of #N.`, attached under the slice through GitHub's sub-issues API
(`POST /repos/{owner}/{repo}/issues/{slice}/sub_issues`) by the State's
numeric `id`, which is not its number. It prints the line to put under the
pull request's `Slice:` line, `State: #M`. It refuses an issue that is not a
Slice. Under an open slice it files the State too, and says that the slice's
pull request needs none while the slice stays open. If GitHub files the
State but will not attach it, it exits 1 with the `gh api` call that
attaches it. The slice is given as `12` or `'#12'`: in bash an unquoted `#`
starts a comment, so the command niyam prints names it by its number alone.
The work rules' refusal of a fix that names no open State names this
command. So does pre-push: a push for a closed slice warns, `#N is closed,
so its next pull request is a fix and needs a State: niyam state N --title
"…"`, unless the branch's own open pull request already names an open State
under it. The warning does not stop the push.

**Approving with one tap.** In an agent session, `niyam propose
<issue> --page <url>` asks the owner for what a slice owes: given the slice, it comments
on it as the agent, one `Proposal:` comment for its addition after the
approval and one for each State dropped after it (given a State, for that
state alone), mentioning the owner, and labels the slice `needs-owner`, so it
shows in the owner's Needs you view and their GitHub notifications. Each
proposal is a pointer, as every ask to the owner is: one line naming what it
proposes, `Page: <url>` and how to answer, in at most 500 characters. The
page, which the agent publishes first and names with `--page <url>` (one page
for the whole run), argues it: what changes and why, from the slice's
`**You will see:**` and `**Why:**` sections (a dropped State's own
`**Why:**`), what it costs and what happens if the owner declines. Without
`--page`, a proposal still to be posted is refused, posting nothing, with
the command to run; a `--page` that is no published page is refused before
GitHub is asked anything. It also refuses, posting nothing, while a
body lacks those sections, naming them, and when a comment would break the
guard's rule (a title so long the comment runs over 500 characters). The owner
approves a proposal by reacting 👍 to it, from the phone or the web; a typed
`Decision:` comment still works. A 👍 counts only from the owner, only on the
agent's comment starting `Proposal:` whose first `#N` is the slice or state
it approves, and only when made after the proposal's last edit (and, for a
slice, after it was last added). Run again, `propose` posts nothing twice, and
once the owner has approved everything it takes `needs-owner` off. Each run
prints, for each decision still waiting, the link GitHub gives its newest
proposal, posted now or before: the comment's own `#issuecomment-` address,
where the owner reacts, never the slice's top or the `needs-owner` list. A
waiting decision with no proposal yet gets the command that posts one,
`niyam propose <issue> --page <page url>` with its number. A
reaction does not re-run a pull request's checks: the agent proposes before
it starts, and pre-push or a re-run of Work rules sees the 👍. The shared
Guard takes the same 👍 for a slice that changes a guard file (#515), so one
👍 settles both.

**Many at once.** `propose` takes several issues, `niyam propose 12
30 41 --page <url>`, and asks for each in turn, each comment linking that page. Where the settings name an Approvals issue
(`"approvals": N`), each proposal also says it can be answered in the batch
on Approvals, and the run ends with that issue's link and the first line of
the owner's answer there, ready to paste: `Decision: approve #12 #30 #41`,
one number per proposal still waiting (a slice for its addition, a State for
its drop). The owner pastes it as a comment on Approvals, deleting any number
they refuse. The agent hands the line over and never posts it: only the
owner's own comment approves anything. The Needs you job reads each
proposal by its own number, so a slice whose only waiting proposal is a
State's leaves Needs you as soon as the batch names the State.

**The Needs you list keeps itself.** With `board` on, the client workflow's
`niyam-asks` job runs `niyam needs-owner`. An agent's comment
opening with `Needs you:` or `Proposal:`, on an issue, a pull request or a review thread, labels its issue or pull request
`needs-owner`, so it shows in the owner's Needs you view. On an issue, the
owner's `approved` label or `Decision:` comment takes the label off at once;
on a pull request, where a label approves nothing (approvals are given on
issues only), the owner answers with a `Decision:` comment, which takes it
off at once, or a 👍 on the ask, which the hourly sweep counts. The owner
may answer an ask on an issue while its own run is still going, before the
label is on: that run reads the owner's `approved` label, a `Decision:` that
no one but owners edited, a 👍 on the ask, or a batch answer on the
Approvals issue whose first line names the ask's issue (for a `Proposal:`,
the issue its first line names) that no one but owners edited, each newer
than the ask, before it labels the issue and again after, and leaves the
label off when one is there. The sweep
reads an issue's or pull request's own comments, not review threads, so an
ask in a review thread is answered with a `Decision:` reply there. Hourly
(cron `41 * * * *`), on a run by hand, and at once when the owner posts a
batch answer on the Approvals issue, a sweep takes it off each open issue
whose every agent ask the owner has answered. Each `Proposal:` is an ask of
its own, for the issue its first line names first (a slice for its addition,
a State for its drop; the issue itself when it names none); a `Needs you:` is
one when it is the latest agent ask there. An ask is answered by a 👍 on it
after its last edit, a `Decision:` comment after it on the issue, or a batch
answer after it on the Approvals issue whose first line names its issue,
that no one but owners edited. So a batch naming one proposal on a slice
leaves the slice on Needs you while another there waits. A proposal for the
slice's own addition counts only answers after the slice was last added to
its work item, so a slice taken out and added again waits on the owner
again. The sweep reads that from the slice's own timeline; unlike the work
rules, it misses an addition GitHub records only on the work item's. An issue labelled
with no agent ask on it, such as the weekly job's undo issues, is left as it
is, unless the owner's batch answer names it.

A closed issue or pull request never keeps the label (#639). Each sweep
takes it off every closed one, answered or not, since a closed one waits on
no one. The owner's 👍 sends GitHub no event, and GitHub runs the hourly
cron far less often than hourly, so a slice 👍'd and then closed by its
merge before a sweep would otherwise keep the label for good. When an issue
is reopened, the job judges it as the sweep judges an open issue, and labels
it again where an ask on it still waits: one with no answer above, and no
`approved` label of the owner's since the latest such ask. A reopened pull
request is not judged again, since the caller's asks job does not run on
pull request events; its next ask labels it. Only comments
that may ask or decide, from the owner, a member or a collaborator, the
`approved` label, an issue reopened, and the hourly cron start the job, so
other comments, and an outsider's, run nothing.

**Answering review threads.** In an agent session, `niyam
review-thread <thread-id> --reply <text> --resolve` replies on a review
thread (`PRRT_…`), resolves it, or both, as the agent. It refuses unless the
session's token is the agent's and the thread is on a pull request the agent
opened in the repository here. `onboard` allows exactly this command in
`.claude/settings.json` (`Bash(niyam review-thread *)`), so answering
review findings on its own pull requests needs no prompt, even in Claude
Code's auto mode, where an allow rule settles a command without the
classifier. It allows the command, not `gh api`: a rule cannot hold `gh
api`'s arguments to one endpoint, since its `*` matches anything after it.

The reply can come from a file, `--body-file <path>`, since replies hold
backticks and braces that a shell guard may refuse in an argument. The file
must be in the repository, such as under `.tmp/`, since the allow rule runs
the command without a prompt. A reply from a file resolves the thread unless
`--no-resolve` is given. `--reaction
+1` or `-1` with `--comment-id <id>` reacts on one of the thread's comments;
a reaction that fails is a warning, and the thread is still resolved. A
reply already on the thread, compared without surrounding space, is not
posted again, so a rerun is safe.

`--batch <file>` answers many threads from one run, so 20 threads cost one
process and one login check, not 20. The file is a JSON list, one entry per
thread, each with the options one run takes: `thread`, then `reply` or
`bodyFile`, `resolve`, and `reaction` with `comment`:

```json
[
  { "thread": "PRRT_kwDOabc", "bodyFile": ".tmp/reply-1.md" },
  { "thread": "PRRT_kwDOdef", "reply": "Not changed: the reason.", "reaction": "+1", "comment": "PRRC_kwDOghi", "resolve": true }
]
```

Each entry is read by the rules its options are: a reply from `bodyFile`
resolves the thread unless `"resolve": false`, and an inline `reply` resolves
it only with `"resolve": true`. The list and every reply file must be in the
repository, their paths read from the working directory, as for
`--body-file`; a link that leads out of the repository is refused, for
`--body-file` too. Every entry, its ids and its reply file are checked before any
request, so a malformed file, naming its entry, posts nothing; then the token
is checked once, and each thread is answered in order. The run stops at the
first refusal, from GitHub or from these rules, and prints which threads were
done and which were not; rerunning the same file is safe,
since a reply already there is not posted again and a resolved thread is left
alone. A thread still goes in the list only once its fix is on the remote: a
thread resolved before its fix is pushed lets the pull request merge without
it.

On a machine it uses GitHub's GraphQL API, and a thread is named by its node
id (`PRRT_…`). In a Claude cloud session, whose proxy refuses GraphQL, it uses
the proxy's own REST routes (`pulls/{n}/ccr/review_threads` and
`pulls/{n}/ccr/comments/{id}/resolve`), and a thread is named by its first
comment's number, the one in its `#discussion_r` link. The proxy appends a
Claude Code footer to what it posts, so a reply there is compared without it.
An id in the other form is refused before any request.

**Reading a pull request's signals.** `niyam pr-signals <pr> [--ci-only]`
prints one JSON object: the pull request's open review threads, its failing
checks and the local review's findings, as one list of signals with
duplicates folded together, and its resolved threads, to tell a new finding
from one already answered. Each thread's signal carries the ids
`review-thread` takes there (`thread`, and `comment` for a reaction), and
`threads`, every `{ "thread", "comment" }` folded into it, its own first:
two bots' threads on one concern are one signal, and each thread still holds
the merge until it is resolved, so answer and resolve every one. A
failing check run from GitHub Actions brings the error lines of its job's
log, 40 at most; another check brings its name, conclusion and summary.
Every page of every list is read to its end, and a page that says more follow
without a cursor stops the run: a short list never reads as the whole one. A
pull request that is merged or closed is refused (exit 3 or 4, and
`"ok": false` on standard output) before anything is read, and again before
printing, as one can merge while its signals are read. `--ci-only` reads the
checks alone.

An empty list of failures is green only once CI has run, so the output also
carries `ci`: `{ "mergeable", "checkRuns", "actionsRuns", "verdict",
"required", "minimum" }`. The first three are the pull request's
`mergeable_state`, how many check runs its head has, and how many of them
GitHub Actions ran. `verdict` says whether CI is green, and never says so
below the minimum:

- `unjudged`: the base branch's required checks cannot be read; `reason`
  says why. It is never green.
- `conflicted`: `mergeable_state` is `dirty`. GitHub runs no `pull_request`
  workflow on a conflicted pull request, so merge the base and push.
- `failed`: a check that decides finished and did not pass.
- `pending`: a check that decides, or any other run on the head, has not
  finished, a status is `pending`, or GitHub has not worked out the
  mergeable state yet.
- `short`: everything finished, but a required check has no run on the
  head, or the head has fewer runs than the minimum.
- `green`: none of these.

The required checks are the ones the rulesets on the pull request's own
base branch require (`GET /repos/{owner}/{repo}/rules/branches/{base}`),
and those decide. `required` lists each as `{ "name", "conclusion" }`:
the conclusion of its newest run, `pending` before that run finished, or
`missing` when no run of that name is on the head. The newest run of each
name decides, and of the app the rule names, so a failed run that a later
run of the same name passed does not hold the pull request. A commit status
counts by its context. A run passes when its conclusion is `success`,
`neutral` or `skipped`, as GitHub's own required checks do.

Where no ruleset names a required check, every name on the head decides,
so one failed run is never read as green, and `minimum` says where the
fewest runs came from. With `"signals": { "minCheckRuns": N }` in
`.github/niyam.json` (`settings`), the head needs N runs that finished and
were not skipped: a conflicted head can carry many skipped
`pull_request_target` jobs. Without it (`default`), one GitHub Actions run
that was not skipped is enough. Classic branch protection is not read, so
such a repository sets `minCheckRuns`. `minimum` is `ruleset` where a
ruleset names the checks.

`signals` still lists every failing run. A failing run that a newer
passing run of the same name and app replaced carries `"superseded": true`,
so a `green` verdict beside a listed failure explains itself. Standard
error gets one line for any verdict but `green`, naming what failed, is
missing or still runs. The exit code is 0 whatever the verdict.

**Waiting for CI to settle.** `niyam pr-signals <pr> --wait [--timeout
<minutes>]` polls every 30 s until CI settles, then reads the pull request
in full as above, prints the JSON once, and exits with the verdict. Each
poll is a light read: the pull request, its head's check runs and
statuses, and the base's rules, with no logs, threads or findings. A green
wait ends at two polls in a row that are both settled and agree. Settled
means every run `completed`, no status `pending`, and a `mergeable_state`
GitHub has worked out. Agree means the same head, the same set of
check-run ids and the same verdict. So a workflow that starts once others
finish, on `workflow_run` or as a bot's late check, is caught by the
second poll. `failed`, `conflicted` and `unjudged` end early, at two polls
in a row with the same head and verdict, whatever still runs. Waiting
changes no conflicted head, and a failure can be fixed at once. A push
that moves the head starts the count again, and standard error says so. A
`short` head is polled on until the timeout, since a required check that
starts late looks missing at first. `--ci-only --wait` skips the threads
in the full read too.

| Exit | When |
|---|---|
| 0 | `green` |
| 3 | merged, also while waiting |
| 4 | closed, also while waiting |
| 5 | `failed` |
| 6 | `conflicted` |
| 7 | `unjudged`, or still `short` when `--timeout` runs out |
| 8 | still `pending` when `--timeout` runs out (default 60 minutes) |

At the timeout it prints the last poll's `ci` under
`{ "ok": false, "reason": "ci-not-settled" }`, with no signals. With
auto-merge on, a wait often ends at 3: the merge is the ruleset's, so that
is a pass.

A repository with a local review, one that runs before a push and writes its
findings to a file, names it in `.github/niyam.json`, with the logins of its
review bots (and `minCheckRuns` beside them, where it needs one):

```json
{ "signals": { "bots": ["review-bot"], "findings": ".tmp/review/findings.json" } }
```

The file holds `{"issues": [{"title", "description", "file", "line",
"priority"}], "metadata": {"status"}}`. A finding citing a file the pull
request does not change is dropped, as another branch's. A file whose
`metadata.status` is `failed` is reported as a failed review, never a clean
one, and its findings are not signals. A failed or timed-out run's file can
hold the previous push's findings, which a later commit may have fixed. They
are printed under `findings.unconfirmed` (file, line and title), and the
warning says how many were left out and to check whether each file and line
changed since. A real one becomes a signal once the review runs again and
finishes. A bot's thread and the local finding at the same file and line are one
signal: the same review, posted twice.

**The hand-off gate.** A session working on one thing that trips over
another, not its fault, fixes the other thing worse than a session with no
stake would: it wants its own work unblocked. No program can see that
moment, so the gate prices two of its footprints. A push whose branch edits
the repository's shared plumbing, or whose push history shows one stage
failing three times across two working trees or more, needs a declaration
first:

```sh
niyam handoff --detect                      # what fires, as JSON
niyam handoff --record --disposition own-work --reason "the workflow change is this slice"
niyam handoff --record --disposition handed-off --reason "..." --open-brief .tmp/brief.md
```

`--detect` names the stage nearest the repeated-failure trigger before it
fires, with its counts and the threshold, under `triggers.repeated`
(`{ "fired": false, "stage": "test", "failures": 2, "trees": 1,
"threshold": { "failures": 3, "trees": 2 } }`), so two real failures never
read as none (#588). A stage that fired wins over
one that failed more without firing.

`own-work` is one sentence. `handed-off` names a Brief issue (`--brief #N`,
or `--open-brief <draft.md>`, which lints the draft and opens it as one, on
the board `.github/niyam.json`'s `project` names). `carrying` also owes
`## What I verified` and `## Why I did not hand off`, and may blame a file
the branch changed. `dismissed` cites where the owner decided (`#123`, a
link, an id such as `ABC-123`, or a commit). `niyam pre-push` runs the gate
for an agent session, right after the identity check; `niyam handoff
--assert-fresh` runs it alone, for a hook of the client's own. It passes
when nothing fires, and otherwise only when the session's newest
declaration (`--call-site push-skill`, the default) covers this head, this
base and every trigger that fired. A blocking
brief handed off holds the push until a merged pull request saying
`Fixes #N` closes it and this branch has its merge commit, or it is closed as
not planned. Declarations and the gate's verdicts are JSON lines in
`.tmp/push/handoff-log.jsonl`. `niyam brief [--lint] <draft.md>` opens a
draft, or only checks it.

A brief draft has YAML frontmatter (`slug`, `title`, `discovered-on`: this
branch, `blocking: yes|no`, `status: open`, `blamed-paths`: a list of files,
none in the branch's own diff) and five sections: `## What happened`, with
the command and its output in a fence, `## Why this is not caused by the
originating branch`, `## Hypothesis (UNVERIFIED)`, `## What the receiving
session must verify first` and `## Sequencing`. The gate is on where the
repository names its plumbing; a folder ends in `/`, anything else is one
file by its whole path. The copy of the settings on the remote's default
branch (or the `--base` asked for) decides when it names one, the settings
file always counts as plumbing, and the base must be a remote-tracking
branch, so a branch cannot turn the gate off in the push the gate judges:

```json
{
  "handoff": {
    "plumbing": [".github/workflows/", ".husky/", "package.json"],
    "history": ".tmp/performance/history.jsonl",
    "ignoreStages": ["checking-incidental-handoff-declarations"],
    "template": "docs/templates/brief.md",
    "base": "origin/main"
  }
}
```

`history` is the push history, one JSON line per hook run with its `kind`,
`exitCode`, `branch`, tree `fingerprint` and `stages` (`name`, `status`);
without one, only the plumbing trigger fires. A line that is not a whole run
is skipped, never counted.

**Dismissing a Cubic finding.** A wrong finding is the agent's call; a true
one left unfixed is the owner's. `niyam cubic-dismiss --evidence <proof>
--title <exact title> --reason <why>` records one the agent proves wrong:
the proof is a path at HEAD (a `#section` or `:line` may follow), a commit
HEAD contains by its full 40-hex id, or a title already dismissed, and one
that does not resolve is refused. `--decision <where the owner chose>`
records the owner's call; a reason, evidence or context that says
"pre-existing", "out of scope", "later" or "follow-up" is refused on
evidence. `--title`/`--reason` pair up in order and repeat, and `--from
<file.json>`, a file in the repository holding `[{"title", "reason"}]`,
carries titles a shell cannot. It appends a dated comment and the title to
the dismiss file, refuses one that already differs from HEAD, and commits
that file alone (`git commit --only`, every hook run) with a
`Dismissal-Basis: evidence` trailer, or the owner's word, so
`git log --grep "Dismissal-Basis: evidence" -p -- .cubic-dismiss` lists every
call the agent made alone. A failed commit restores the file. The settings:

```json
{ "cubicDismiss": { "file": ".cubic-dismiss", "subject": "chore(review): dismiss {count} Cubic finding{s}", "ownerBasis": "owner" } }
```

**A pushed branch gets its pull request.** git has no post-push hook, so
`niyam pr-autocreate` takes a push from three sides. `claude-hook`, Claude
Code's PostToolUse(Bash) and Stop hook, catches a session's foreground push
once the tracking ref moved (a background one at Stop), opens the pull
request, and tells the session once to switch Autofix on: in context after
the push, or by holding Stop (exit 2); a cloud session, which has no
Autofix, gets a `systemMessage` instead. `spawn-watchers --root <repo>
--remote <name>`, run by the pre-push hook with git's ref lines on stdin,
starts one detached `watch` per pushed branch, which waits for the remote to
hold the pushed commit, then opens the pull request, retrying GitHub for ten
minutes. Nothing opens for a protected or merge-queue branch, another remote,
a branch with no commits ahead of the base, one with a merged pull request
(it is retired) or a closed one (reopening is a person's call), or in CI.
A branch whose own commits, every one ahead of the base (the placeholder
lists the first 50; the whole history where the clone cannot read the base,
which leans toward a draft), name no slice or more than one in their `Slice:` trailers opens as a
draft whatever `draft` says: it is stacked on a peer's branch or carries a
peer's work, which a ready pull request would merge once its session writes
the description. The placeholder body and the note the session gets (and
the watch log line) name those slices, and say the session marks it ready
with `gh pr ready N` once the description is written; a cloud session, whose
proxy refuses the GraphQL that needs, is told to ask the user.
`NIYAM_PR_AUTOCREATE=0` on a push opens none for the commit it sent: the
choice is recorded before git sends the refs, and a push whose choice cannot
be recorded is refused (exit 3). Every answer is kept in
`.tmp/pr-autocreate/` (one JSON record per branch, its opt-outs, the watch
log), so GitHub is asked once per pushed commit. A session's hook reaches
GitHub as the session's agent, with every check `as-agent` makes, and the
watcher with the push's own token. Its own errors never fail a push or hold
a session.

`refuse-retired --root <repo> --remote <name>`, which a client's own pre-push
hook can run before its expensive checks with the same ref lines (`niyam
pre-push` runs the same check itself), refuses (exit 3) a push to
a branch whose pull request merged while none is open. Such a push recreates a
branch the merge retired, and the commits after the merge land in no pull
request. The refusal names the way out. A branch GitHub cannot answer for, or
one with a full page of pull requests (which may hide the open one), only
warns. Exit 4 means it could not check at all; a hook reports that as not
checked. The settings:

```json
{ "prAutocreate": { "base": "main", "draft": false, "protected": ["main", "master", "develop", "prod", "production"], "skip": ["mergify/", "gh-readonly-queue/"], "optOut": [], "describe": "`gh pr edit --body-file`" } }
```

`optOut` names older opt-out variables read beside `NIYAM_PR_AUTOCREATE`;
`describe` says how the pushing session writes the real description;
`retired`, a link, explains why a merged pull request retires its branch;
`retire`, a command with `{number}` for the merged pull request, is the way out
`refuse-retired` names; `footer` ends the placeholder body.

**On sarathi's Auto-fix list.** Outside a cloud session, `claude-hook` puts
the open pull request it opened or found on the session's sarathi Auto-fix
list (sarathi 0.6.15's `autofix-watch.sh`): an `opened` row
`{ "at", "pr": "owner/repo#N", "url", "event": "opened", "source": "niyam pr-autocreate" }`
in `<dir>/<session id>.jsonl`, where `<dir>` is `SARATHI_AUTOFIX_DIR`, else
`$XDG_STATE_HOME/sarathi/autofix`, else `~/.local/state/sarathi/autofix`. A
pull request the list names already gets no second row. With
`"autofixList": true`, for a repository whose sessions run that sarathi hook,
the instruction leaves out its `set_monitor` step, because sarathi's warning
repeats that call at every `wrap_up` until the app confirms Auto-fix. The
ToolSearch step, the `<pr-created>` tag and `bind_pr` stay: without them the
app refuses `set_monitor` for a pull request a hook opened. When the row
cannot be written, or the session id cannot name a list, the whole
instruction goes out. With `"autofixList": true`, a pull request whose latest
state on the list is `on` (folded as sarathi does: `warned` rows skipped,
`opened` only adding the pull request) gets no instruction at all, and no
ack, so an `off` later is told at a later Stop. `opened`, `refused`, `off`,
or a list that cannot be read, gets the instruction as above.

**Started work runs to merge.** `niyam keep-going`, Claude Code's Stop hook,
sends a session back while its branch has commits the base lacks and its
pull request has not merged at this commit, saying what is left (push, open
the pull request, mark it ready, carry it to merge) and the count ("1 of
5"). For an open pull request it names `niyam pr-signals <n> --wait` as a
background task, whose exit wakes the session; in print mode, where that
task would die with the turn, it names the same in the foreground with
`--timeout 9`, inside the Bash tool's ten-minute limit, run again until it
ends. It lets the session stop for a subagent; on the base, another trunk or
a detached HEAD; when another remote branch carries the commits; while a
background task, `git commit` or `git push` runs (its exit wakes the
session), except in print mode (`NIYAM_PRINT_MODE=1`), where the task dies
with the turn; for a desktop session with every commit on a ready pull
request, which Autofix wakes; when GitHub cannot say; and at a stop note for
this commit, which `niyam keep-going --stop "<why>"` writes when only the
owner can unblock the work or it is proven unneeded, and whose reason it
shows once. At the sixth stop at one commit it writes that note itself. A new
commit resets the count and voids the note. The pull request is read over
REST, as the session's agent; a cloud session is held the same way. Its
records are in `.tmp/keep-going/`.

An agent deletes its own closed pull requests' branches, never asking the
owner (#557). So a merge, or a ready pull request on the desktop, does not
let the session stop while one of the agents' pull requests for a slice its
commits name was closed without merging and its branch is still on origin,
building no open pull request. The hook reads the latest hundred closed
pull requests and checks their branches newest first. A branch deleted
already costs one read, so it hides none after it. Each stop names at
most five branches still there; the rest show at a later stop, once those
five are deleted. A stop spends at most 30 reads, and stops reading at
the first one GitHub does not answer, or answers with anything but found
or not found (404). The session is sent back with each
pull request's address and
`git push origin --delete <branch>`; anything GitHub or the settings cannot
say holds nothing. A pull request of the session's own branch closed
unmerged gets the same command, with reopening as the other way. The
settings:

```json
{ "keepGoing": { "trunks": [], "printMode": [], "owner": "the owner", "tag": "niyam keep-going" } }
```

`base`, when set, names the branch work merges into; otherwise it is
origin's default branch. `printMode` names older print-mode variables read beside `NIYAM_PRINT_MODE`;
`owner` is who the messages tell a session to tell; `tag` ends each message.

**Document numbers are never reused.** `niyam doc-number <kind>` prints the
next free number for a numbered document kind on stdout, and where it looked
on stderr (`--json` for both at once). It takes one past every number held in:
- every ref's history and every worktree's folder;
- the reservation refs;
- open pull requests;
- the titles of Work item issues and the frozen folders, for the kind they share.

`--reserve` claims the number for good with an atomic `git update-ref` in the
repository's shared git store, so concurrent sessions in linked worktrees get
distinct numbers. It refuses when any GitHub source could not be read.
`niyam renumber-doc <kind> <from> <to>` previews moving a document to another
number; `--apply` moves it and rewrites every reference and frontmatter
relationship to it, outside the history paths. `niyam work-item-number`,
run from a workflow on issue events and on a schedule, renumbers a Work item
filed with a taken number. It comments first, then retitles, and stops if the
title changed meanwhile. It also adds `label` to every Work item that lacks it.
The settings, inline or as the path of a JSON file:

```json
{ "docNumbers": {
  "reservations": "refs/niyam/{kind}-reservations/",
  "kinds": {
    "adr": { "dir": "docs/adr", "citation": "ADR", "frontmatterKey": "adr",
      "relationships": { "docs/adr": ["supersedes", "superseded_by"] } },
    "rfc": { "dir": "docs/rfcs", "citation": "RFC", "frontmatterKey": "rfc",
      "relationships": { "docs/rfcs": ["supersedes"] } } },
  "workItems": { "kind": "rfc", "issueType": "Work item", "label": "work-item", "lastMovedIssue": 1,
    "frozen": { "dir": "docs/work", "entries": [] } },
  "history": ["docs/work/"]
} }
```

`workItems` is optional; so is `history`, whose `!` entries are exceptions.

**Design frames** is the `figma` feature, an optional extension for clients
that design in Figma: with it on and two Actions secrets, `FIGMA_LIBRARY`
(the design library's file key) and `FIGMA_TOKEN`, each State of the slice
an agent pull request builds, other than one closed as not planned, must link
a Figma frame (`figma.com/design/...?node-id=...`) that holds at least one
component published by that library and is not a captured image (an image
covering half the frame or more). Frames are for Experience work: a slice
whose parent Work item names any other kind in a `Kind:` line (`**Kind:** Process.`,
or plain `Kind: Process`, either one also as a list item, `- **Kind:** Process.`)
passes without a Figma call; one whose Work item
names no kind, or whose parent is not a Work item, is checked. Without `FIGMA_TOKEN`, or without a
library (from `FIGMA_LIBRARY`, or an older committed key, below), the job says
the check is off and passes. The library key is a secret, not a committed setting,
so a public repository does not publish its design file, and the workflow
`onboard` writes passes the Figma secrets only while `figma` is on. Settings
an older release wrote still work: a `design` feature is read as `figma`, and
a `"figma": { "library": ... }` setting is read when `FIGMA_LIBRARY` is not
set, each with a warning; `onboard` renames the feature, takes the key out
and sets it as the `FIGMA_LIBRARY` secret itself, as you, with the run's one
browser approval: it seals the key with the repository's Actions public key
(a libsodium sealed box, as GitHub requires) and stores it through GitHub's
API, never printing it.

**Decisions, weekly** runs on Mondays at 06:17 UTC (and by hand), or on the
`schedule` the settings set. A Decision issue carries
its fields one per line: `Kind:` (Override, Risk or Bet), `Review:`,
`Expires:`, `Check:` (a command in backticks; exit 0 means the decision still
holds) and `Undo:`. For each open Decision issue, a check that reads laptop
files (`~/`, `$HOME`, `/Users/`, `/home/`) is labeled `cannot-run-here`; any
other check runs in the checkout with only `PATH` and `HOME` set, for at most
two minutes and five more seconds to end it (a check that runs out of time is
not counted as tripped), and
when it fails the decision gets a comment and one undo issue labeled
`needs-owner`. Runs do not overlap, and after 45 minutes of checks the rest
wait for next week. An Override whose expiry is within 30 days is labeled
`expiring`; one whose expiry has passed is named in the run's log. A check runs
only when the owner or the agent wrote the issue and was the last to edit it.

The **review routine** is a weekly scheduled agent session in the client
repository, working as the agent; its prompt is
[routines/review.md](routines/review.md). It runs `niyam reviews-due`
for the open decisions whose `Review:` date has come, then for each one either
keeps it (comment `Kept:` with reasoning and a new review date) or settles it
(comment `Settled:` with reasoning, and closes it), labeling both `veto` so
the owner has a week to reverse it. A decision touching secrets, money or
production is held for the owner with a suggestion and `needs-owner`. The
weekly job removes `veto` once the week has passed.

`reviews-due` lists only a decision the owner or the agent wrote and last
edited, so no one else's text reaches the routine. It reads only GitHub's REST
API, which a cloud session's GitHub proxy allows, and REST does not say who
last edited an issue's body, so the weekly job, whose token reads GraphQL,
vets the text for it: on each open decision with a `Review:` date that the
owner or the agent wrote and last edited, it keeps one comment naming the
text's SHA-256, and updates it after their edits. `reviews-due` lists a
decision only while its text has the hash in the workflow's latest such
comment. Any other text is left out, and `reviews-due` says so: a decision
the owner or the agent wrote or edited since the job last ran comes up after
its next run.

The weekly job also watches the routine: an open decision the routine reviews
whose `Review:` date is over a week past, with no `Kept:` or `Settled:` from
the agent since, is labeled `needs-owner` with a comment, so a routine that
was never created, or has stopped, shows up. Only the agent's comments count
as verdicts: anyone can write `Kept:`. `reviews-due` still lists a decision
the job labeled so, until the agent comments on it, and the job takes the
label off once the agent's verdict follows it; a `needs-owner` the routine or
the owner added stays. `onboard`, with `review` on, lists the routine under
"By hand:", and its pull request says how to create it: a weekly Claude routine on the repository (claude.ai/code/routines,
or `/schedule`), with claude.ai's GitHub connected as the agent, and the
prompt from `routines/review.md` at the release in use. It cannot create the
routine itself: Claude's routines API answers only a Claude Code session's own
sign-in, not a command, and a routine works as claude.ai's GitHub connection,
which no API names. It takes the routine's trace as evidence it runs instead:
once the agent has commented `Kept:`, `Settled:` or `Held for` on any issue of
the repository in the last three weeks (onboard reads up to 1,000 of its
newest comments, as the agent), the routine leaves "By hand" and the pull
request names the verdict it found under "Done at the terminal". Any such
comment by the agent counts, one from a session run by hand included. Where no
verdict is found in those three weeks, or GitHub does not list the comments,
the step stays, ending "skip it if done".

`onboard` also writes a pre-push git hook running `niyam pre-push`,
for every adopter. In a local agent session (one session-start set up, or
any shell Claude Code runs on the Mac, which sets `CLAUDECODE`, so it holds
where the Claude Code hooks never ran) it is the pre-push identity guard: a
push over SSH is refused, whatever the host, since it would use this Mac's
SSH keys, the owner's; over HTTPS to GitHub, git is asked for the
credentials it would push with (one in the URL included) and GitHub for
whose they are, and only the agent's push goes ahead; in a Claude cloud
session, GitHub is asked through its proxy whose account the session is. The
owner's pushes from their own terminal are not checked. Then, before the
work rules and whatever features are on, an agent session's push to origin
is refused when a pushed branch's pull request merged and none is open, as
`niyam pr-autocreate refuse-retired` refuses it and with its message: the
push would recreate a branch the merge retired, and its commits would land
in no pull request. Only the branches a pull request could come from are
judged: not the `prAutocreate` base branch, its `protected` branches or
those under its `skip` prefixes. GitHub is asked once per judged branch,
with the session's own token; when it cannot be asked, one warning line
says so and the push goes on. With `work-rules` on, it then applies the same rules before an
agent session pushes: all the commits
one push brings, on one branch, name one slice between them as a
`Slice: #N` trailer. Commits a remote already has are not the push's own,
and neither are the default branch's commits the clone can find: those its
tip as GitHub names it reaches, when the clone has that commit, and those
its remote-tracking ref reaches. Where those are behind, as in a
single-branch clone that merged the default branch from `FETCH_HEAD`, and the
push would be refused, GitHub is asked which commits the push's merges
brought are on the default branch, and those are left out too. So a merge of
the default branch brings none of the slices its commits name. A push whose
own commits name no slice, such as a merge or a commit with no trailer, is
judged by the branch's own commits, those not on the default branch: it
passes when they name exactly one slice. Where the clone cannot find the
default branch at all, a push of only merges is judged by the commits the
merges did not bring, as before. In an agent session, a push is refused when the CLI is
missing, or, with `work-rules` on, the session has no token. When the repository already has its own
pre-push hook, or git runs hooks from a folder outside the repository (a
global `core.hooksPath`), `onboard` leaves it alone and lists the line to add
under "By hand:": `niyam pre-push "$@"`. A hook that has the line, or one that
hands its push to a body file through one `dvara run <file> "$@"` line whose
body has it (#540), needs nothing. The line, and the variable's assignment
if it names one, sit outside any `if`, `case`, loop or `{ }` block. The file
is a literal path or one plain variable assigned once in the hook, before
the hand-off, inside the repository and readable; any
other hand-off still gets the By hand step, and a comment saying the line is
elsewhere counts for nothing. A cloud session does not count such a body as
checked, since a body may skip niyam there (athya-rules' does), and says only
the pull request's checks may hold the work rules. The client workflow re-runs the checks when a
pull request's description is edited. After upgrading niyam, run
`onboard` again: it upgrades the hook entries in `.claude/settings.json` and
the workflow. An older release's workflow, one job that let every run write
to issues, is replaced; a workflow split into `niyam` and
`niyam-weekly` alone gets the `niyam-merged` job, which
closes a merged pull request's slice, and runs on closed pull requests; a
workflow with those three jobs alone gets the `niyam-asks` job, with
the comment and label triggers and the hourly cron it runs on, and the weekly
job leaves that cron alone; a 0.5.28 asks job, which any
commenter's ask started, starts on an owner's, member's or collaborator's alone;
a 0.6.3 one, which the approved label alone of the issue events started, starts
on an issue opened or reopened too (see Issue types), unless the client changed
its `issues:` trigger; a
workflow already split into its jobs keeps everything but its version pins, which move to the
new release, the one branch pushes run on, which follows a changed default
branch, and the one cron the weekly job runs on, which follows a changed
`schedule` (a schedule with more crons, or a comment on its cron line, is the
client's own and stays as it is); any other workflow is offered a replacement. Make the checks of the
features a client has turned on required on its default branch, such as
`niyam / PR identity` with `pr-identity` and `niyam / Work rules` with
`work-rules`; a check of a feature that is off still runs and passes, but with
identity alone there is no `niyam.yml`, so require none of its checks.

### One feature at a time

A client can turn features on one at a time. `identity` is always on: the
settings, the session-start hook, the agent's access and its Verified commit.
The others are `pr-identity`, `board`, `work-rules`, `figma`, `decisions` and
`review`. The settings list the ones a client has turned on:

```json
{ "owner": "example-owner", "agent": "ExampleBot", "features": ["identity"], "project": "Example work" }
```

`niyam onboard <owner> <agent> --features identity` sets up identity
alone; later, `niyam onboard --add board` turns one more on and sets
it up. Settings with no `features` key keep every feature on, as before;
`"features": []` means identity alone. The shared checks,
the weekly job, `reviews-due` and the pre-push hook each pass, saying so, when
their feature is off; `onboard` writes the workflow only once a check needs it, and the shared Guard's caller only with
`work-rules` on, the feature the Guard belongs to. `doctor` counts neither as missing where its feature is off. `project` names the board's
Project (by default `<repo> work`). `schedule` sets when the weekly job runs,
as a five-field cron in UTC (by default `"17 6 * * 1"`, Mondays at 06:17);
`onboard` refuses one that is not a cron, or that is `41 * * * *`, the hourly needs-owner sweep's, and writes it into the workflow, so
run `onboard` again after changing it. `approvals` names the repository's
standing Approvals issue, where one owner comment answers a batch of asks
(see the work rules); without it, there are no batch answers on an
Approvals issue.

GitHub has issue types for organisations only, so on a repository a personal
account owns, `work-rules`, `decisions` and `figma` cannot run: the work rules
need a Slice under a Work item, the weekly job and `reviews-due` list
Decision issues, and the design check reads a slice's State sub-issues.
`onboard` refuses to turn them on there, with `--features` or `--add`, saying
why; with no `--features`, it turns on the rest and names the ones it left
off. Should the settings list them anyway, `pr-work-rules`, `pr-design`, the
weekly job, `reviews-due` and the pre-push hook's work rules pass, saying the
feature is off on a personal account's repository and why, rather than
failing every pull request. They ask GitHub whose the repository is once per
run.

### Issue types

The work model has five issue types, Work item, Slice, State, Decision and
Brief, and `onboard` makes the organisation's enabled types exactly these.
Issue types are an organisation-wide setting, so this reaches every
repository in the organisation, onboarded or not, and the plan says
"org-wide". `onboard` adds a work model type the organisation lacks and
enables one it has disabled. Every other type, GitHub's default Task, Bug
and Feature or one of the organisation's own, it disables, after giving each
issue that holds one, open or closed, in any of the organisation's
repositories, a work model type from GitHub's facts about it:

- a sub-issue of a Work item becomes a Slice;
- a sub-issue of a Slice becomes a State, an experience state of that slice;
- an issue with sub-issues becomes a Work item;
- any other becomes a Brief.

Each open issue with no type at all, in any of the organisation's
repositories, gets one by the same rule, under the same yes. A repository's
Approvals issue, the one its settings (`.github/niyam.json` on its default
branch) name as `"approvals": N`, is left with no type, and the plan says so: it is a standing record the
owner answers batches on, never closed, which none of the five fits, and the
work rules find it by its number, not its type. A closed issue with no type
is left as it is, and the plan says that too. No rule reads a title or a
label: the CLI writes neither for a Decision, so a Decision is typed by hand.

An issue whose parent is being retyped is read as the parent's new type, so
a Task with Task sub-issues becomes a Work item with Slices. The plan names
every issue it types, a run of consecutive ones in a repository that one
rule types alike on one row (the question names the first ten), and each
type it disables, and the one yes covers them. The agent
reads the organisation's types, but only the repositories it can see, so
where an enabled type outside the work model exists, or an issue to type, `onboard`
signs you in before the
plan and reads every repository as you: the plan shows what the yes
approves. The run reads again and changes nothing beyond it: an issue found
only after the plan keeps its type, or its lack of one, that type stays
enabled, and "By hand:" says to run `onboard` again. A dry run signs in to
nothing, so it lists what
the agent can see. It retypes every issue first and disables a type only then, so no
issue is left holding a disabled type: GitHub hides a disabled type on the
issues that hold it and shows it again if it is enabled. `onboard` disables
rather than deletes, so a type can come back; GitHub does not say what
deleting one does to its issues. A rerun cannot check a type that is
disabled: GitHub refuses to list issues by one (HTTP 422), for the owner
too, so the plan names each such type on a `disabled` row (as `disabled
Task, Bug, Feature: GitHub lists no issues by a disabled type, so onboard
cannot tell whether any holds one`), never saying none holds it, and the
type stays disabled; enabled again, `onboard` retypes what holds it and
disables it once more. Any other 422, one for an enabled type included,
still fails the read, as does any other refusal but the 410 of a repository
with issues turned off.
An issue in an archived repository cannot be
changed, so it keeps its type, that type stays enabled, and "By hand:" says
to unarchive the repository and run `onboard` again. A repository with issues
turned off, as a fork usually is, has none to read. A rerun changes
nothing when all is in order, and catches a type someone enabled again or a
default GitHub adds later. Disabling a type needs an organisation owner
(`admin:org`); retyping an issue needs write access to its repository. Both
come from the owner's sign-in for the run.

**New issues get a type as they open.** With `board` on, `onboard` writes
the client workflow (for `board` alone too), whose `niyam-asks` job
also starts when an issue is opened or reopened, and runs `niyam
issue-type`, which gives an issue with no type one by the same rule.
`gh issue create` sets no type, so an opener types an issue in a second
call, as it adds a parent or sub-issues after: the job, finding the issue
with no type, waits 30 seconds, then reads it again from GitHub and decides
from that read. A type set by then stands, and a parent or sub-issues added
by then count. Every write, the hourly one's too, reads the issue once more
just before it and writes only when it is still open with no type, so an
issue typed or closed since the job read it is left as it is. The hourly
run leaves an issue GitHub shows changed under 30 seconds before (opened,
reopened, or changed in any other way, such as by a comment or a label), so
its opener has the time: the issue's own run types
it, or, where no run started, the next hour's.
GitHub starts no run for an issue a workflow's own `GITHUB_TOKEN` opens, such
as a monthly reminder a client's workflow files, so `niyam issue-type` also
runs on the asks job's hourly cron, as the Hourly job's second step, and types every open issue in the repository with
none: such an issue has its type within the hour. An issue opened with a
type, one closed since, the Approvals issue, and a repository a personal
account owns are left alone. A workflow whose `issues:` trigger the client
changed keeps it, so there the job starts hourly alone. The job's
`issues: write` sets the type: GitHub's `type` on an issue takes write access
to issues, as the weekly job's undo issues, opened as Briefs by that token,
show. Issue events never come from a fork, and the job reads its settings
from the default branch and runs the CLI from the release the workflow pins,
so an issue's author, whoever opens it, changes nothing but that issue's
type. An issue made as a Brief and only
later made a sub-issue keeps Brief: no event starts the job then, so retype
it by hand.

`doctor` on a Mac, in a repository whose settings turn the board on, warns (`▲`)
when the organisation has an enabled type outside the work model or lacks
one of the work model's, naming the issues in this repository that hold
another type, and when an open issue here has no type, but the Approvals
issue; the fix is the owner running `onboard` again.

### Hooks that call GitHub

The lock in the settings' `env` reaches every hook, and session-start lifts
it only for the session's shells, through `CLAUDE_ENV_FILE`, which Claude
Code gives the SessionStart, Setup, CwdChanged and FileChanged hooks alone.
So a client's own hook that runs `gh` or git's remote commands, a
PreToolUse or Stop hook say, presents the lock's token, and GitHub answers
`HTTP 401: Bad credentials`; in a cloud session too. Run each such command
through `as-agent`, with the `session_id` Claude Code puts in every hook's
JSON input:

```sh
input=$(cat)
sid=$(printf '%s' "$input" | jq -r .session_id)
cli="$HOME/.config/niyam/bin/niyam"; [ -x "$cli" ] || cli=niyam
printf '%s' "$input" | "$cli" as-agent --session "$sid" -- gh pr view --json state
status=$?
[ "$status" -eq 77 ] && exit 0  # locked: this session does not work as the agent
exit "$status"
```

`niyam as-agent --session <session_id> -- <command> [args...]` runs
the command only when session-start recorded, for that session id, that the
session works as one of the agents the settings file names, the
record the guard reads. On a Mac the command gets what the session file
gives a shell: the agent's identity, the lock's variables removed, and
`GH_TOKEN` read from the keychain as it starts. In a cloud session it gets
the proxy's placeholder token, which the proxy swaps for the connected
account's. Its standard input, output and error are the hook's, and its exit
code is `as-agent`'s. Otherwise nothing runs: one line on standard error says
why, in the guard's words, and `as-agent` exits **77**, a code
`gh`, git and the shell do not use, so a hook can tell "locked" from
the command's own failure. A missing `--` or command is bad usage, exit 2. The token is
only ever in the command's environment, never on a command line, in output
or in a file, and it never falls back to the owner's `gh` logins, git
password or SSH. Use the launcher line above, as the hooks `onboard` writes do:
the app's hooks may have no node on their `PATH`. `niyam doctor`,
run in the client repo, warns under "This repo" about each hook in `.claude/settings.json` or
`.claude/settings.local.json`, and each handler in `.claude/sarathi.json`, whose command, or the repo script it runs,
calls `gh` or git's remote commands outside `as-agent`. A hook that runs
`niyam session-start` in your own words is read without the messages it
prints, which may say not to run `gh`. A script that
imports a Python module tracked in the repo whose code runs `as-agent` (a
helper wrapping each `gh` call) counts as routed through it; the hook's
command is still judged. So does a script that builds its gh in the
positional parameters and runs it as `"$@"`: `set -- gh`, then, where
niyam's launcher is, `set -- "$cli" as-agent --session "$sid" -- gh`. Its
plain `set -- gh` is the cloud's, whose proxy authenticates it, so it is not
counted; every other `gh` in the script still is, and `set -- gh` with no
`as-agent` form beside it counts. Outside a cloud session, a script is read only up
to a line, at column 0, that exits there,
`[ "${CLAUDE_CODE_REMOTE:-}" = true ] || exit 0` or
`[ "$CLAUDE_CODE_REMOTE" != true ] && exit`, when only blank lines, `set`,
`export` and the like, `.` or `source`, and assignments come before it: bash
runs nothing after it on a Mac. Both are read as text, so a routed script
that also calls `gh` on its own is not told apart.

### Claude cloud sessions

A Claude cloud session has no keychain and no session file: it reaches
GitHub through Claude's GitHub proxy, as the account connected to claude.ai.
So for agent sessions there, that connection is the agent account. Its
`session-start` asks GitHub, through the proxy, which account the session
is. When it is the agent, it writes the pre-push git hook (a fresh clone
has none), lifts the lock and records the session for the guard; `gh` gets
the proxy's placeholder token (`proxy-injected`), which the proxy swaps for
the connected account's. As anyone else, GitHub stays locked out and the
session is told to stop. The pre-push hook asks GitHub the same through
the proxy before each push. `session-start` runs only as the SessionStart
hook: Claude Code sets `CLAUDE_ENV_FILE` for its hooks, never in the
session's shell, so run by hand there it always says STOP, which says
nothing about the session.
The hook's own line at session start is what counts.

By default, the platform authors and commits a cloud session's git commits as
`Claude <noreply@anthropic.com>` and signs them with Anthropic's key
(Verified), while the agent makes the push. PR identity checks only commits
that claim an agent, so these pass, and GitHub records the agent as having
pushed them.

**The agent's commits, signed.** A cloud environment whose variables hold
the agent's cloud signing key, `NIYAM_SIGNING_KEY`, makes its commits the
agent's, as on a Mac: authored and committed with the agent's no-reply
address and signed with that key.

Once `session-start` confirms the login as the agent, it does four things:

- reads the account's id from the same GitHub answer;
- checks its public half is one of the agent's cloud signing keys the repo's `.github/niyam.json` pins, then writes the key to the agent's key file (`~/.ssh/<agent>_signing`, mode 0600);
- makes a probe commit object, on no branch, with exactly the settings the session will get;
- checks that its signature verifies as that key's.

Only then does it add the agent's author and committer variables and SSH
signing, all together to `CLAUDE_ENV_FILE`. `gpg.ssh.program` goes from the
platform's own program to niyam's signer, `niyam ssh-sign`, through a small
script next to the session's files. The hosted image has no `ssh-keygen`, so
niyam reads the key and makes git's SSH signatures in Node. They are the same
signatures `ssh-keygen -Y sign` makes, and it checks the probe's signature in
Node too. The key must be an ed25519 key with no passphrase, as `cloud-key`
makes. `niyam ssh-sign` only signs, so `git log --show-signature` in the
session cannot check signatures; GitHub does. It also unsets the key's
variable there, so commands do not carry it in their environment.

**The pin.** A cloud session cannot ask GitHub which signing keys the agent
has: the proxy refuses every `users/…` path, and the session's API calls
can reach only the repositories attached to it (veda-hq/niyam#447). So
`onboard`, run on your Mac, asks GitHub instead. It writes the agent's
cloud signing keys, those titled `niyam cloud signing`, into the settings
as `"cloudSigningKeys"`, by agent, without their comments:

```json
{ "owner": "example-owner", "agent": "ExampleBot",
  "cloudSigningKeys": { "ExampleBot": ["ssh-ed25519 AAAA…"] } }
```

`session-start` checks the session's key against that list. Each
`onboard` run writes it again from GitHub's list, so a key made or deleted
since then needs an `onboard` run in each repository the agent works in.
The plan names the change ("pin AGENT's cloud signing key"), and a run
whose list GitHub does not give leaves the pin as it is. A key the pin
still names after it was deleted from GitHub is caught only after the
push: its commits fail PR identity until `onboard` runs again.

When any step fails, nothing is set and the commits stay Claude's, which PR
identity passes. Steps that can fail: no key, one that is not an OpenSSH
private key or not an ed25519 one with no passphrase, settings that pin no
cloud signing key for the agent, a key they do not pin, or a probe that
does not verify. The
session's line says why and the session works on as the agent. A commit
claiming the agent without the agent's signature would fail PR identity, so
it is all or nothing. Nothing is installed: signing needs no `ssh-keygen`, no
network and no root, so no Setup script line either.

`niyam onboard` makes the key the first time it runs for an agent that has
none (see Adopting above), and its pull request pins it, so all that is
left is the paste. To make one yourself, as when the line was lost, run
`niyam cloud-key [agent]` in your own terminal on the Mac `niyam machine`
set up for the agent (`--yes` skips its one question), then `niyam onboard`
in each repository the agent works in, which pins it; `cloud-key` says so.
One line serves every cloud environment the agent works in.
`onboard` and `cloud-key` make the key alike, in three steps:

- makes a new ed25519 key in memory, with niyam's own code rather than `ssh-keygen`, never writing it to disk; it is for the agent's cloud sessions alone, apart from the Mac's signing key, so it can be revoked on its own;
- registers it as the agent's signing key, titled `niyam cloud signing`, with the token `machine` stored, and checks GitHub lists it;
- puts `NIYAM_SIGNING_KEY=<the private key, base64>` on the clipboard, never on the screen.

Paste the line into the cloud environment's variables (https://claude.ai/code →
the environment's settings). Claude Code has no API for them, so this step stays
yours. A key GitHub does not list, or one the clipboard does not take, is deleted
from GitHub again, since no one holds it, and so is one a Ctrl-C stops after it
was registered.

`cloud-key` also names the agent's other cloud signing keys, by date and id. Delete
one at https://github.com/settings/keys, signed in as the agent, once no environment
uses it; `cloud-key` deletes none itself. It refuses in an agent session or a cloud
session, and without a working agent token (`niyam machine` first). In a cloud
session, `doctor` says whether the session's commits are the agent's, and names
`niyam cloud-key` when the environment has no key.

Anyone who uses the environment can read its variables, and so can any
command its sessions run. Claude's settings warn against keeping secrets
there. Whoever holds the key can sign commits that GitHub shows as Verified
for the agent, though pushing still needs the agent's GitHub connection,
which PR identity checks. To revoke the key, delete it from the agent's
signing keys, then run `niyam onboard` in each repository, which drops it
from the pin.

**Trailers and hooks.** The cloud image's git config sets Claude's identity
and signing and nothing else: no `core.hooksPath`, no hooks, no trailers.
So the clone's own hooks run there as on a Mac, niyam's pre-push hook
included, and git stores a commit message as it was written. The trailers
a cloud session's commits carry come from Claude Code, which writes them
into the message itself. The `Co-Authored-By: Claude …` line appears once,
as on every machine. A cloud session's commits also carry a
`Claude-Session: https://claude.ai/code/session_…` line, which links the
commit to the session that made it. It names no co-author, and niyam leaves
it alone (veda-hq/niyam#416).

The proxy refuses GitHub's GraphQL API, so the work rules and `reviews-due`
read only its REST API, here and everywhere else. The one exception is who
edited an owner's edited `Decision:` comment, which only GraphQL names; here
such a comment does not count.

**Installing niyam there.** Claude Code has no API, CLI or repo file for a
cloud environment's Setup script, but a repo's SessionStart hooks run in its
cloud sessions. So when `CLAUDE_CODE_REMOTE=true` and the hook finds no
niyam CLI, it runs the clone's `.github/niyam/cloud-setup.sh` (from
`CLAUDE_PROJECT_DIR`, else the working folder), then `session-start` as
usual, and says in one line that it installed niyam. `onboard` writes that
file in its pull request at the version `.github/workflows/niyam.yml` pins
(at its own release where identity alone is on, so there is no `niyam.yml`),
and writes it again on every run, so the pin bump that upgrades the checks
upgrades cloud sessions too. The file unpacks Node and the CLI under
`/opt/niyam`, each once it matches the sha256 the file pins (Node's from
this release, the CLI's from GitHub's record of the release archive), and
puts `niyam` in `/usr/local/bin`, leaving the image's own Node alone, so it
needs root; the environment needs the network to reach nodejs.org and
GitHub's release downloads, which the default Limited access allows. The
install's own output is dropped. When it fails, the hook's line names its
last error line and the user it ran as, and the STOP follows; a clone with
no such file says to run `onboard`. On a Mac, or where a CLI is found, the
hook does as before.

What a hook installs is not cached, so each such session downloads about
50 MB first. Claude keeps a snapshot of what a Setup script installs, so
`niyam cloud-setup` prints an optional snippet that makes sessions start
faster: pasted at the top of the environment's Setup script, it finds the
clone and runs the same file, with `NIYAM_SETUP` set. It names no version,
so a new release needs no new paste. Its instructions are comment lines at
the top of the snippet, on standard output with it, so `niyam cloud-setup
| pbcopy` copies them too and nothing is left on standard error. A snippet
pasted before 0.6.10 runs `.github/process-rules/cloud-setup.sh` alone,
which `onboard` deletes since P-57: delete it, or paste the new snippet
over it. The Setup script runs as root from the folder that holds the clone
(the VM's home, the clone one folder down), so the snippet looks there and
in each home. The Setup field holds one script, so the snippet runs in a
shell of its own (`bash <<'NIYAM' … NIYAM`): a failed download, or a clone
with no such file, says so on standard error and the commands after it
still run. If the repo has its own Setup script, put this first, then the
repo's own: a repo's script may end with `exit`, and nothing after that
runs.

Claude keeps a snapshot of the environment once its Setup script has run,
and builds it again only when the Setup script changes or after about a
week. So after a pin bump, a cloud session's `session-start` finds its CLI
is not the release `cloud-setup.sh` installs, runs that file itself, and
says so in one line; the session goes on with the new CLI, and the snapshot
catches up on its next build. When the repo has no `cloud-setup.sh` while
the workflow pins another release, or the file is not at the workflow's
pin, the line says to run `onboard` again. When the Setup script still
installs a release of its own (an older paste), the line also says to
delete niyam's part of it or paste the snippet over it. It only warns: the
session works on.

claude.ai has one GitHub connection per account, so it is the agent's for
every cloud session that account starts.

`niyam doctor` in a cloud session (`CLAUDE_CODE_REMOTE=true`) only
reads, in the same layout and with the same exit codes as on a Mac:

```
◆  niyam doctor   AGENT
│
◇  This cloud session
✗  .github/niyam/cloud-setup.sh installs 0.5.24, but .github/workflows/niyam.yml pins v0.5.25 → niyam onboard again
✓  niyam 0.5.24 runs here
✓  the SessionStart hook installs niyam from .github/niyam/cloud-setup.sh when a session has none; the Setup script does not run it, which only makes sessions start slower
│
◇  GitHub — as AGENT
✓  the proxy acts as AGENT, an agent the repo's settings name
✓  session-start gave this session AGENT's identity
│
└  1 to fix
```

This cloud session checks that `cloud-setup.sh` opens with the comment
`onboard` writes, naming the release it installs, and that this release is
the workflow's pin (`✗`, fixed by running `onboard` again; a workflow that pins no one version is `▲`), that the CLI running is that
release (`▲`: `session-start` installs it, or `bash
.github/niyam/cloud-setup.sh` does), and that the Setup script
runs the repo's file, naming the file it ran (the mark
`/opt/niyam/from-setup` holds its path), or that the SessionStart hook
installs it, since the Setup script does not: both are `✓`. GitHub
checks that the account the proxy acts as is one of the settings' agents,
and that `session-start` gave the session that identity (`✗` otherwise:
`gh` and git stay locked out). This repo lists hooks that reach GitHub
outside `as-agent` and the Auto-fix and artifact rules missing, as on a Mac. It installs nothing; on Linux outside a
cloud session, `doctor` still refuses.

### Owner steps

Some GitHub changes only the owner's account can make: an organisation's
issue types, the `approved` and `do-not-merge` labels (the auto-mode
classifier keeps agents from changing them), and a ruleset's required checks.
An agent that needs one asks the owner to run one command in their own
terminal, never a script or a settings page:

```bash
niyam owner-step issue-types <org>
niyam owner-step label <owner/repo> <number> <add|remove> <approved|do-not-merge>
niyam owner-step required-checks <owner/repo> <ruleset id or name> [--check <name>]…
```

- `issue-types` adds the work model's issue types the organisation lacks and
  enables any that are disabled. It changes no other type and no issue; `onboard`
  does that.
- `label` adds or removes `approved` or `do-not-merge` on an issue or pull
  request. It refuses a label the repository does not have.
- `required-checks` makes the ruleset also require the checks of the features
  the repository's settings turn on, read from its default branch
  (`.github/niyam.json`): `niyam / PR identity` for `pr-identity`,
  `niyam / Work rules` for `work-rules` and `niyam / Design frames` for
  `figma`. It adds a check only when the repository's
  `.github/workflows/niyam.yml` has a `niyam` job, named `niyam`, calling
  shared checks that run that job, at the version it pins. A required check
  that never reports would hold every pull request, so any other check is a
  `✗` saying why. It keeps every other check and rule, removes none, and
  shows the before and after.
- `required-checks --check <name>`, repeatable, also requires a check the
  repository runs itself, such as a job of its own CI. It adds one only
  when it reported `success` on the head commit of the last pull request
  merged into the default branch, from one app alone, and requires it from
  that app. That shows pull requests run it and it passes. One that never
  ran there, did not pass, or that two apps reported is a `✗`. A
  `cancelled` run counts for nothing when a run from the same app started
  after it and passed, as a workflow with `cancel-in-progress` leaves
  one when a pull request is edited or pushed again. A check a
  workflow runs only for some paths can pass there and then never report
  on a pull request that skips them, holding it: name only checks that run
  on every pull request.
- `required-checks` also requires the shared Guard's check,
  `niyam-guard / judge`, when the default branch's
  `.github/workflows/niyam-guard.yml` is the caller `onboard` writes, on the
  default branch, at the release `niyam.yml` pins. It adds the check only
  once it reported `success` on the head commit of the last pull request
  merged into the default branch from GitHub Actions alone, and requires it
  from GitHub Actions: another app reporting that name is the spoof the
  shared Guard stops. `--check niyam-guard / judge` gets this proof, never
  the one-app proof of any other `--check`. A ruleset that requires the
  check already from another app, or from any, gets it bound to GitHub
  Actions on the same proof. Until then it is a `✗` saying why. Guard runs
  from the default branch's copy of its caller, so it first reports on the
  pull request after the one that adds the caller; in a public repository,
  from 2026-12-02, it runs only once a policy allows `pull_request_target`,
  and the `✗` names where. A repository with no caller hears nothing of the
  check unless it is named with `--check` or required already from another
  app. In
  niyam's own ruleset, once the check has passed, it takes the place of
  niyam's `Guard`, as a `process-rules / …` check gives way to its
  `niyam / …` one; in any other repository a check named `Guard` is its
  own, and stays.

It refuses in an agent session (`NIYAM_AGENT` set, or `CLAUDECODE=1`)
and without a terminal. It makes a new folder in the user's temporary folder
(`niyam-owner-step-…`; on macOS, `getconf DARWIN_USER_TEMP_DIR`) and runs gh
with that folder as `GH_CONFIG_DIR`, `GH_PAGER=cat`, no `GH_TOKEN`, and
git's global config pointed inside the folder. It then signs in with one
browser approval of gh's device code: `gh auth login -h github.com -p https
--skip-ssh-key -w -s <scope> --insecure-storage`. The scope is `admin:org`
for issue types and `repo` for the others; gh always adds `repo`, `read:org`
and `gist`. It then writes the folder's own token as the host's
`oauth_token` in the folder's `hosts.yml`, which gh reads before the
keychain, so your own gh login there never stands in for it. When the
token lacks the scope, it asks for it once more, a second
approval, with `gh auth refresh -h github.com -s <scope> --insecure-storage`
in the same folder, and stops, changing nothing, when that one does not
finish or still lacks it. The token stays in that folder: never in the keychain, the
owner's gh config, git's or SSH's settings, a command's arguments or the
output. Every call goes through `gh api` there, and none is made unless the
folder holds the token, so gh can never fall back to another login.

It checks that the signed-in login owns the organisation, or the repository
(the user who owns it, or an owner of its organisation), and reads what is
there. Then it prints exactly what it will change and asks for a yes; the
sign-in and the reads change nothing. It makes each change, reads it back,
and marks it `✓` or `✗`. Whatever happens, an error or Ctrl-C included, it
tries to delete the folder, which holds the token's only copy, and marks that
`✗`, with the `rm -rf` to run, when the delete fails. It does not run
`gh auth logout`, which deletes gh's keychain entries for the host whatever
`GH_CONFIG_DIR` says, and which cannot revoke the token anyway. The token
stays valid on GitHub until it is revoked, so the command ends with the link
to do that: https://github.com/settings/applications. Exit 0 when every change was made, or none
was needed or wanted, and no check was skipped; 1 otherwise, a `required-checks`
run that skipped a check included, even after a no; 130 after a Ctrl-C.
`doctor` marks `▲` any owner-step folder left behind, which a killed run or a
failed delete leaves, and says whether it still holds a token. A run going on
now has one too, so delete it only when no owner-step is running. Each step lives here with tests; a new step
is a slice the owner approves.

### Releases and upgrading

A release is the merge of its version bump: a push to `main` whose
`package.json` version has no tag `vX.Y.Z` yet (P-61). The Release workflow
then runs `pnpm check`, makes that annotated tag (`niyam X.Y.Z`) on the
merged commit itself, and publishes the GitHub release, attaching the CLI
package it built and tested. Agents push no release tags. The tag is made as
niyam's own GitHub App, the one bypass of the `v*` tag ruleset's rule against
creating a tag, so no one else, and no other workflow, can make one (P-64);
the app's client id and private key are the `npm` environment's
`RELEASE_APP_CLIENT_ID` and `RELEASE_APP_PRIVATE_KEY`. From 0.6.16 the same
package is on npm as `@veda-hq/niyam`, with provenance, for a repository that
pins it as an exact version; it publishes from the `npm` environment, which
only `main` may deploy to. A tag on any other commit is not a release:
`niyam upgrade` and `niyam onboard` ask GitHub's compare API whether the
tag's commit is on `main`, and refuse one that is not, naming the tag and the
commit. `upgrade` asks with no token; `onboard` asks with the agent's. Install the attached package on each machine with pnpm,
once; nothing is built on install:

```bash
pnpm add -g https://github.com/veda-hq/niyam/releases/download/v0.8.13/veda-hq-niyam-0.8.13.tgz
```

The package puts one command on `PATH`, `niyam`. Since P-57 a release
attaches nothing under the name before niyam, so a Mac that still has the
package `@athya-hq/process-rules` (0.6.x) takes the line above. Remove the
old package first, with `pnpm remove -g @athya-hq/process-rules`, so only
one package puts commands on `PATH`.

After that, update it with one command on each machine:

```bash
niyam upgrade
```

`upgrade` asks GitHub's public releases API for the newest release, with no
token and no sign-in, and when it is newer than the CLI running and its tag's
commit is on `main`, installs it with the same `pnpm add -g`, printing old → new and the version the shell then
runs. On the newest release it says so and installs nothing; it never moves
back to an older one. When GitHub cannot be reached, or a newer release has no
package attached yet, or its tag is not on `main`, or pnpm fails, it says which and exits 1, checking
nothing more. After an install, or when there was nothing to install, it walks
`PATH`, as `type -a niyam` does, reading an empty or relative entry
against the current folder as the shell does. It exits 0 when exactly one
`niyam` is there and it is the newest release. When more than one is
there, or the first is not that release, it lists each path and its version,
marks pnpm's own copy to keep, names the others to remove, and exits 1, since
an older copy the shell finds first is how a Mac keeps running an old release
after an upgrade. It works in an agent session on a Mac too; in a Claude cloud
session it refuses, because there the repo's `cloud-setup.sh` installs the
release the workflow pins. A CLI from before `upgrade` has none: install the
newest release with the line above. `onboard`, when the repo pins a newer release than the
CLI running, refuses and says to run `niyam upgrade` first.

`onboard` pins the client's workflow to one version, the release of the CLI
that ran it, and writes `.github/niyam/cloud-setup.sh` at the same one. First
it asks GitHub's compare API whether that release's tag is on `main`; when it
is not, or GitHub cannot say, it refuses and changes nothing.

onboard reads GitHub's public API (the release tag, who the owner and the
agent are, whether an organisation owns the repository) with the agent's
stored token (#546). Those reads then count against the token's 5,000 an hour.
With no token they would share the 60 an hour every request from the Mac's
address gets. Until the run knows its agent, it uses the agent named on the
command line, else the agent the settings name, else any agent `machine` set
up on the Mac. It never uses the owner's sign-in for these reads. When GitHub
refuses the token (HTTP 401, and only then), the read is asked again with
none, within the time the first ask had. When GitHub refuses a read for its
rate limit (403 or 429 with `x-ratelimit-remaining: 0`), onboard names the
limit, and when it resets if GitHub sends a valid `x-ratelimit-reset`.
Each job writes the pin twice, `checks.yml@vX.Y.Z` and, two lines
below it under `with:`, `niyam-ref: vX.Y.Z`, one of the two inputs
`checks.yml` declares, beside `runner` (see Choosing the runner); GitHub refuses a caller that passes an input the called workflow
does not declare, `process-rules-ref` too since P-57. Every job of
`checks.yml` runs the CLI from the commit it was called at (GitHub's
`job.workflow_sha`), so the checks and the CLI are always one release; on
GitHub Enterprise Server, which has no `job.workflow_sha`, the CLI comes from
`niyam-ref`. Settings fails a run whose `niyam-ref` names
another release, saying which and how to fix it: Dependabot and Renovate move
a job's `uses:` line and nothing else, so their bump of niyam leaves
the pair apart, and it also leaves out the cloud setup file's pin and any job a
newer release adds. So leave `veda-hq/niyam` out of their updates (a
Dependabot `ignore` entry, a Renovate `packageRules` entry with `enabled:
false`). Upgrading is two steps: `niyam upgrade`, then `onboard` again,
which moves every pin together. Editing the version by hand means changing
every line that names it, two per job. A split workflow needs v0.5.4 or later: GitHub refuses a whole run, before
any job's `if:`, when the called workflow asks for more than the calling job
grants, and before v0.5.4 `checks.yml` asked for `issues: write` itself. The hooks run the
launcher `machine` writes, else `niyam` from the `PATH`; without
either the session-start hook tells the session to stop, and the guard refuses
`gh` and `git`. Run `machine` again after removing the node it names.

**Choosing the runner.** Every job `onboard` writes, in `niyam.yml` and
in `niyam-guard.yml`, passes the shared workflow
`runner: ${{ vars.NIYAM_RUNNER || 'ubuntu-latest' }}` under its `with:`,
and every job of `checks.yml` and `shared-guard.yml` runs on that input
(`runs-on: ${{ inputs.runner }}`, default `ubuntu-latest`), so a caller that
passes none runs as before (#783). A run again adds the line to each job of
an older release's files that lacks it, and leaves a `runner:` the client
set by hand. GitHub bills each job on its own runners a whole minute however
short, so a private repository whose own CI runs elsewhere moves its niyam
jobs there by setting the repository variable `NIYAM_RUNNER` to that
runner's label (Settings → Secrets and variables → Actions → Variables),
and moves them back by deleting it; neither needs a pull request. The runner
needs what niyam's jobs use on `ubuntu-latest`: bash, `jq` and `git`,
Node 24 through `actions/setup-node`, pnpm through `pnpm/action-setup`, and
network access to GitHub. A label no runner serves leaves the required
checks queued, never failed, until the variable is deleted. The shared
Guard's `judge` runs there too, so a self-hosted runner puts the judge on a
machine the client controls. Point `NIYAM_RUNNER` at a self-hosted runner
only in a private repository: in a public one a fork's pull request runs
`niyam.yml` as the fork edited it, so it can pick that runner's label and run
its own code there, which is why GitHub says self-hosted runners "should
almost never be used for public repositories"
(https://docs.github.com/en/actions/reference/security/secure-use, read
11 December 2026). Private is not enough on its own: where its settings allow
forking, anyone with read access to a private repository can fork it.
Settings → Actions → General → "Run workflows from fork pull requests"
(off by default in a private repository) gates `niyam.yml`, which runs on
`pull_request`, but `niyam-guard.yml` runs on `pull_request_target`. GitHub
runs that event for a fork's pull request whatever a public repository's
approval settings, and its docs scope the private-repository setting to
`pull_request` and say nothing of `pull_request_target`
(https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository,
read 11 December 2026), so assume the judge starts on that runner for any
fork's pull request into the default branch, the only branch the caller
`onboard` writes listens on (#792). It runs only the base branch's files there:
niyam's own scripts at the release, never the fork's code, with a read-only
token and no secrets, reading the pull request through the API. It still
starts a job on your machine for anyone who can fork, reading text the
fork's author wrote. So keep forking off, or trust everyone who has read access as you
trust the runner's machine. GitHub's contexts table allows `vars` in a
caller job's `with:` and `inputs` in a called job's `runs-on`
(https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#context-availability,
read 11 December 2026).

## Developing

Node 24 (`.nvmrc`) and pnpm.

```bash
pnpm install
pnpm check
```

`pnpm check` typechecks, lints, runs the tests with a coverage floor (95% lines and
functions, 90% branches), builds `dist/` and runs it. `pnpm scan:secrets` runs
Gitleaks and TruffleHog over the working tree; CI runs both over the whole
history.

`pnpm lint` lints `src/` with veda's released ESLint rules,
`@veda-hq/eslint-plugin-shuddhi`: its error-handling, input-parsing and
test-lint families, the type-aware `strict-scalar-parse` among them. The lint
tools live in the `lint/` workspace package, pinned exactly, with TypeScript
5.9 for the parser, since shuddhi needs TypeScript 5's compiler API; the root
builds with TypeScript 7. Findings older than the lint are held in
`lint/eslint-suppressions.json`, ESLint's bulk suppressions, so new code is
checked from the start. A fix that clears one leaves a suppression unused,
which fails the lint until `pnpm lint --prune-suppressions` drops it.

### Guard

niyam runs the shared Guard (below) as every client does, through the caller
`onboard` writes, `.github/workflows/niyam-guard.yml`, at the release
`niyam.yml` pins; its check is `niyam-guard / judge` (#472). It runs on
`pull_request_target`, so GitHub runs `main`'s copy of the caller, never the
pull request's, and the Guard it calls runs from that release: a fix to
`scripts/guard.mjs` (tested in `scripts/guard.test.mjs`) holds niyam's own
pull requests once it is released. It reads the pull request's changed files
from GitHub's API as data and never checks out its code. A change to a guard
file passes only when the pull request's slice names it in a `**Guards:**`
section, read as the slice stood at the owner's latest answer:

```markdown
**Guards:** `.github/workflows/ci.yml`, `scripts/*.mjs`, `.githooks/`
```

A section whose first word is `none`, in any case (`none.`, `None`, `- none`,
`none (…)`), names nothing, whatever follows: the prose that explains a
"none" often lists the guard floor, and Guard does not read it as names
(#729). A slice that means "none but X" names X without opening on "none".

Guard counts answers since the later of the slice joining its Work item and
the Work item's last `approved` label (#534). For a slice already there, the
label is an answer itself. The latest unedited answer from an owner counts,
wherever it is:
- a `Decision:` on the slice;
- a `Decision:` on its Work item naming it;
- a batch answer on the Approvals issue the default branch's settings name
  (`"approvals": N`), whose first line opens `Decision: approve` and names the
  slice, as the work rules read it (#501);
- a 👍 on a proposal for it by an agent the settings name (`"agent"`), whose
  first line opens `Proposal:` and names the slice as its first `#N`. The 👍
  must be made after the slice joined and after the proposal's last edit, as
  the work rules read it (#515). A proposal GitHub no longer has counts
  nothing.

So to approve a slice again after its **Guards:** section changes, the agent
posts a new `Proposal:` comment for it and the owner 👍s it, or the owner
writes a new `Decision:`. `niyam propose` posts nothing for a slice already
settled, so the agent writes that comment itself. An edit to the slice after
the latest answer counts for nothing. So does a 👍 on a proposal edited after
it. A later unedited owner `Decision:` on the slice, or on its Work item
naming it, re-settles the slice, even one about something else.

If GitHub cannot find the Approvals issue, Guard counts nothing from it and
goes on. Any other failure to read it, or any proposal's reactions, fails
closed.

**Mergify's merge queue (#507).** Mergify tests a queued pull request in a draft of its own:
- opened as `mergify[bot]` on a `mergify/merge-queue/` branch of the repository;
- titled `merge queue: checking #A on main (sha)`, or `#A + #B together` for a batch (#524);
- with `, stacked on #B` when it tests several;
- or, from four ahead, `, stacked on N pull requests ahead`, whose numbers come from the body's `### Queued ahead of this batch` list, only when it names exactly N;
- once it has merged #A and closed the draft, retitled `merge queue: merged #A: <A's title>`, read as testing #A alone (#532). Only the number after `merged #` is read: the rest is #A's own title. That edit runs Guard and PR identity again, and they judge the closed draft as they did while it was checking #A.

`scripts/merge-queue.mjs`, a guard file that imports nothing, reads this for Guard and for PR identity alike.

Guard judges that draft's own diff once with each tested pull request's title, author and body. It refuses a file only when every tested pull request leads to that refusal. So a guard file passes when one tested pull request's approved slice names it, or when that pull request's onboard or Dependabot exemption covers it. The exemption is decided on the tested pull request's own diff, read only when its title is an onboard's or its author is Dependabot, and not on the draft's, which holds every batched pull request's files. It then covers only the draft's files the tested pull request changes the same way: the same path, modified in both, with the same lines removed and added. A file it does not change, or that another batched pull request changes too, is judged as any other (#736). Guard never passes a draft solely because it is Mergify's: a file still needs a tested pull request's owner-approved slice, unless an existing onboard or Dependabot exemption applies.

Any other draft, or one whose title names no pull request, is judged as itself, and so is any draft where work rules are off. A tested pull request GitHub cannot give fails closed.

On a pull request, Guard's newer run cancels its older one. On Mergify's draft it does not: each run there has a concurrency group of its own, and every run reaches a verdict. This holds for any draft by `mergify[bot]` on a `mergify/merge-queue/` branch of the repository, whatever its title. Mergify edits the draft's body many times a minute. A cancelled required check makes it drop the pull request it tests ("checks interrupted"). Guard does not judge the draft's body, so the verdicts agree.

**One run per draft head (#685).** Each of those edits used to start niyam's checks and Guard again, at the same head. One draft in athya_mono had 223 runs in 33 minutes. Together they used up the repository's 1,000 API requests an hour, and every check in the queue then failed with HTTP 403. So the two caller jobs onboard writes, `niyam` in `niyam.yml` and `niyam-guard` in `niyam-guard.yml`, skip an edit of Mergify's draft when all of these hold:
- the event is `edited`, and its `changes` name neither the title nor the base;
- the draft is known as above: `mergify[bot]`, a Bot, a `mergify/merge-queue/` branch of the repository;
- its title is not the `stacked on N pull requests ahead` form, whose tested pull requests come from the body.

GitHub reports a skipped caller job under its own name, `niyam` or `niyam-guard`, never as `niyam / PR identity` or `niyam-guard / judge`. So the draft's last verdict at its head stands, a refusal or a failed read included, and no required check is reported skipped. `opened`, `synchronize` and `reopened` judge every head. An ordinary pull request's edits run as before, since a body edit can change its `Slice:` line. So do the draft's title and base edits, `merged #A` included. The skip is on the callers alone, not on `shared-guard.yml`'s `judge` or the jobs in `checks.yml`. A skip there would report the required check as `skipped`, the newest run of that name, and pass it over an earlier refusal. `onboard` adds the skip to a `niyam.yml` and a caller from before 0.7.22, and its plan says so: `skips Mergify's queue-draft edits`.

A name is a path, a folder ending in `/`, or a pattern where `*` matches
within one folder and `**` across them. The guard files are a floor every
repository has, everything under `.github/`, `.githooks/` and `.husky/`,
`lefthook.yml`, `.dvara.json`, `.dvara/records-baseline.json`,
`.gitleaks.toml`, `.trufflehog-exclude` and the `scripts` of `package.json`,
and the repository's own paths, named the same way as `"guard"` in the
default branch's `.github/niyam.json` (niyam's: `scripts/*.mjs`). That list
only adds to the floor, and the settings are under `.github/`, so changing it
is a guard change too. A test file needs naming too when a pull request
deletes it, leaves it fewer `test(`/`it(` calls than the merge base, or adds
`.skip`, `.only` or `.todo`, or one as an option (`{ skip: true }`). Words in a
test's text, as in `'one colour only: red'`, do not count (#774). A skip in a
`//` comment does not count, unless the comment has a quote, a backtick, `{`,
`<` or `*`, or the code before it has a `/` or `*`: Guard sees only the changed
lines, where such a line could be code (#761). Reword that comment. A regular
expression's `.test(` is no test, on a literal (`/x/.test(y)`) or on a name other
than `t` (`pattern.test(y)`). Where the changed lines do not tell it from a
subtest, as in `context.test('a', run)`, it counts when removed, and when added
makes up only for one like it (#777).

A repository whose `.github/niyam.json` turns `work-rules` off has no Work
items, so no slice to name a change, and `onboard` writes it no caller. Where
one is still there, the shared Guard judges no slice,
and its log lists each change it would have asked one to name. It still
refuses what no slice passes: a job added under the name of a check the
ruleset requires, a job that could report `niyam-guard / judge` but is not
the caller `onboard` writes, a caller pinned off a niyam release, and a pull
request with more files than GitHub lists. With `work-rules` on, or no
`features` listed, it judges every change; a `features` it cannot read
refuses.

**The caller's pin only moves forward (#512).** The caller's pin picks which Guard judges every pull request, so with work rules on or off, Guard refuses a changed workflow that calls `shared-guard.yml` at:
- anything but a `vX.Y.Z` tag, such as a commit sha;
- a tag not on niyam's `main`;
- a release older than the one the default branch's copy of that file pins.

No `**Guards:**` line passes these. `onboard` writes only a forward move to a release, so its pull requests pass.

Two changes pass unnamed: an onboard pull request
(`chore(niyam): onboard at vX.Y.Z`) whose every changed line only moves the
niyam version, and a sha256 with it, to that release, tagged on
`veda-hq/niyam`'s `main`; and a Dependabot pull request whose every changed
line only moves a `uses:` to another full commit sha with its version
comment. Whatever the slice says, Guard refuses a pull request that adds a
job reporting a check the default branch's ruleset requires, and any job
that could report the shared Guard's check, `niyam-guard / judge`, other than
its caller as `onboard` writes it. It fails closed: a truncated file list,
settings it cannot read, any read GitHub does not answer, or an event other
than `pull_request_target`, refuses. Each refusal names the file and how to
pass. A slice edit does not run Guard again: edit or push the pull request.

**The shared Guard.** The same script runs for any repository from
`.github/workflows/shared-guard.yml`, a reusable workflow whose job, `judge`,
checks out niyam at its own commit (`job.workflow_sha`, refusing when GitHub
gives none), never the calling repository or the pull request, and judges
the caller's pull request with the caller's token. A repository calls it
from a workflow run by `pull_request_target` alone, whose one job,
`niyam-guard` (id and name), only calls
`veda-hq/niyam/.github/workflows/shared-guard.yml@vX.Y.Z` (a release tag on
niyam's `main`, never a branch or a commit sha), read-only, with no inputs or secrets; its
check is `niyam-guard / judge`. The default branch is the repository's own,
whatever its name. `niyam onboard` writes that caller,
`.github/workflows/niyam-guard.yml`, in every repository whose settings turn
`work-rules` on, the one feature Guard reads (#810),
on pull requests to its default branch and at the release `niyam.yml` pins,
and moves its pin with the rest on every run; `niyam doctor` marks it under
"This repo", ✗ when it is missing or differs from what `onboard` writes in
its trigger, branch, permissions, job, inputs, secrets, steps or release. From 2026-12-02
GitHub blocks `pull_request_target` in a public repository unless Settings,
Actions, Policies allows it for that workflow, so `onboard` names that step
there.

Guard holds its own files, and `.github/CODEOWNERS` names their owner.
`.github/workflows/shared-guard.yml` is a
guard file as everything under `.github/` is, and `scripts/guard.mjs`,
`scripts/guard.test.mjs` and the Mergify module it imports,
`scripts/merge-queue.mjs` with `scripts/merge-queue.test.mjs` (#524), are
guard files through `"guard": ["scripts/*.mjs"]` in `.github/niyam.json`. A
pull request that changes one passes only when its approved slice names the
file under `**Guards:**`, unless Guard exempts it as a mechanical pin move
(Dependabot's sha bumps, an onboard's version moves to a niyam release); none
waits for a person's review (#578). `.github/CODEOWNERS` names `@AlokBansal8`
for these files and for itself, as a record of who owns them (#604). It holds
no merge: "Require review from Code Owners" is off in the `main` ruleset, so
GitHub only requests his review, and Guard holds the change. A pull request
cannot weaken Guard for its own merge: `main`'s caller runs the niyam release
it pins, never the
pull request's copy. A weakening that does merge judges every later pull
request once it is released and the caller's pin moves to that release, so
Guard's tests and Cubic are what catch it. The caller,
`.github/workflows/niyam-guard.yml`, passes on its approved slice like every
other workflow. Whatever the slice names, Guard holds the job that can
report `niyam-guard / judge` to the caller's shape as `onboard` writes it, and
its pin to forward moves to a niyam release (#512). Any other change to the
file, another job included, passes only when an approved slice names it, as
for any workflow. So niyam's own onboard merges on its checks.

## License

MIT

## Renamed from process-rules

process-rules became niyam in the release after 0.6.3, in steps (docs/decisions.md,
P-49, P-50 and P-53 to P-57). P-49 renamed the repository, the package, the command and
the messages; P-50 the keychain service and the settings file; P-53 the hooks and
the checks; P-54 dropped the `process-rules` command; P-55 moved this Mac's files to
`~/.config/niyam/` and the agent variable to `NIYAM_AGENT`; P-56 renamed what
`onboard` writes in a repository (the workflow, its job ids, `niyam-ref`, the cloud
setup file and the onboard branch). Each of those still read the old names beside
the new ones. P-57, for a release cut once every repository and this Mac have
moved, ends that: no release uses a `process-rules` name to read settings,
tokens, files or checks, or writes one; what is left is in the table below.

What P-57 removed for good, by hand where it is on a machine:

- `niyam machine` removes `~/.config/process-rules/`, launcher and all, once the
  new folder is written, and deletes the keychain entry under the service
  `process-rules` once it has read back that the `niyam` entry holds the same
  token; when they differ, or the read fails, it leaves the entry and says why,
  with the `security delete-generic-password` line to run once nothing needs it.
  `doctor` marks either one still there ▲.
- `niyam onboard` deletes `.github/process-rules/cloud-setup.sh` wherever it
  leaves `.github/niyam/cloud-setup.sh`, and writes and runs none under that
  name; a Setup snippet pasted before 0.6.10 needs the new one pasted once, or, since P-60, deleting.
- `niyam owner-step required-checks` takes each `process-rules / …` check out of
  a ruleset: no workflow reports one since P-53, so it would hold every pull
  request. The `niyam / …` check of the same job takes its place where the
  workflow runs that job.
- Releases no longer attach the bridge archive `athya-hq-process-rules-<version>.tgz`,
  and `upgrade` asks veda-hq/niyam alone: a Mac still on `@athya-hq/process-rules`
  installs niyam with the `pnpm add -g` line in Releases and upgrading.

What still says process-rules, and why:

| What | Why it stays |
| ---- | ------------ |
| The reviews' reader for `<!-- process-rules vetted sha256:… -->` marks | data in decisions already vetted: dropping it would un-vet them |
| The hook texts of releases before P-57, in `onboard`'s `OLDER_` lists | data compared against, so `onboard` replaces an older hook in place; nothing runs them |
| 0.6.10's session file, which `sessionFileIs` still takes as an older one | `session-start` and `as-agent` use it, so a session started before `machine` runs again is not locked out, until `machine` rewrites it; its token read falls back to the keychain service `process-rules`, and it sets `PROCESS_RULES_AGENT`, which `as-agent` keeps from the commands it runs |
| `~/.config/process-rules/` and the keychain service `process-rules` | `machine` removes them; `doctor` reports them while they are there |
| `.github/process-rules/cloud-setup.sh` | `onboard` deletes it wherever it leaves `.github/niyam/cloud-setup.sh` |
| `/usr/local/bin/process-rules` in a cloud environment, a launcher that runs `process-rules`, a required `process-rules / …` check | named only to remove them: the cloud setup file removes the first, `doctor` marks the second ✗ (fixed by `niyam machine`), `owner-step required-checks` takes the third out |
| GitHub's redirect from athya-hq/process-rules | GitHub's, not niyam's |
| The titles of tokens and signing keys made before P-56 | on GitHub already; nothing reads them (the closed Projects once titled "process-rules work" are now "niyam work (old)") |
| The history in docs/decisions.md and docs/roadmap.md | a record of what was decided then |
