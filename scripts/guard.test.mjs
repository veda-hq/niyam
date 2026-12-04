import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

import {
  BATCH,
  FEATURES,
  ISSUE,
  PROPOSAL,
  agentsIn,
  RENAMED_FEATURES,
  approvalsIn,
  approvedIn,
  bodyAt,
  changeRuns,
  client,
  entry,
  guardPathsIn,
  guardsNamed,
  mergifyTests,
  isCaller,
  isGuardFile,
  isTestFile,
  jobNames,
  judge,
  main,
  named,
  newer,
  onlyShaMoves,
  ownersIn,
  pinsIn,
  reports,
  section,
  sliceOf,
  testChange,
  versionMoves,
  workflowOf,
  workRulesIn,
} from './guard.mjs';

const REPO = 'o/r';
const NIYAM = 'veda-hq/niyam';
const OWNERS = ['Owner'];
const APPROVED = '2026-01-02T00:00:00Z';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

/**
 * Evaluates `expression` in `context` as GitHub Actions does, for the part of
 * its expression language shared-guard.yml's concurrency group uses: context
 * paths, 'strings', ==, && and || (each giving an operand, as GitHub's do),
 * parentheses and startsWith(). GitHub compares strings ignoring case.
 * https://docs.github.com/en/actions/reference/workflows-and-actions/expressions, read 2026-11-20.
 */
function evaluate(expression, context) {
  const tokens = expression.match(/'(?:[^']|'')*'|&&|\|\||==|[(),]|[\w.[\]-]+/g) ?? [];
  let at = 0;
  const truthy = (value) => value !== null && value !== undefined && value !== false && value !== '' && value !== 0;
  const same = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const primary = () => {
    const token = tokens[at++];
    if (token === '(') {
      const value = or();
      assert.equal(tokens[at++], ')');
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (tokens[at] === '(') {
      assert.equal(token, 'startsWith', `${token}() is not in this evaluator`);
      at++;
      const subject = or();
      assert.equal(tokens[at++], ',');
      const prefix = or();
      assert.equal(tokens[at++], ')');
      return String(subject ?? '').toLowerCase().startsWith(String(prefix).toLowerCase());
    }
    return token.split('.').reduce((value, key) => (value === null || value === undefined ? undefined : value[key]), context);
  };
  const equals = () => {
    let value = primary();
    while (tokens[at] === '==') {
      at++;
      value = same(value, primary());
    }
    return value;
  };
  const and = () => {
    let value = equals();
    while (tokens[at] === '&&') {
      at++;
      const right = equals();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = () => {
    let value = and();
    while (tokens[at] === '||') {
      at++;
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const value = or();
  assert.equal(at, tokens.length, `${expression} is not wholly read`);
  return value;
}

/** athya-hq/athya_mono#4251 v2's **Guards:** text, verbatim: "none", then the guard floor by way of explanation. */
const NONE_AND_FLOOR =
  "none. niyam v0.8.0's guard floor (pinned by `.github/workflows/niyam-guard.yml`): `.github/`, `.githooks/`, `.husky/`, `lefthook.yml`, `.dvara.json`, `.dvara/records-baseline.json`, `.gitleaks.toml`, `.trufflehog-exclude`, and the root `package.json`'s scripts. None is changed: the root `package.json` changes only its `@athya-hq/rules` version, not its scripts. `.github/niyam.json` adds no `\"guard\"` list.";

const WORKFLOW = (jobs) => `name: x\non: push\njobs:\n${jobs.map(([id, name]) => `  ${id}:\n${name ? `    name: ${name}\n` : ''}    runs-on: ubuntu-latest\n    steps: [{ run: 'true' }]\n`).join('')}`;

/**
 * A GitHub that answers what `over` gives over a default: pull request 1
 * building slice #10 of Work item #9, which Owner approved, the slice's
 * body `body`, unedited since before the approval.
 */
function github({ files = [], body = '**Guards:** `.github/workflows/ci.yml`', pull = {}, contents = {}, over = {} } = {}) {
  const calls = [];
  const routes = {
    [`/repos/${REPO}`]: { default_branch: 'main' },
    [`/repos/${REPO}/pulls/1`]: { title: '✨ feat(x): y', body: 'Slice: #10', user: { login: 'AthyaBot' }, changed_files: files.length, base: { sha: 'b' }, head: { sha: 'h' }, ...pull },
    [`/repos/${REPO}/pulls/1/files`]: files,
    [`/repos/${REPO}/compare/b...h`]: { merge_base_commit: { sha: 'm' } },
    [`/repos/${REPO}/issues/10/parent`]: { number: 9 },
    [`/repos/${REPO}/issues/9/timeline`]: [{ event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: APPROVED }],
    [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-01T00:00:00Z' }],
    [`/repos/${REPO}/issues/10/comments`]: [],
    [`/repos/${REPO}/rules/branches/main`]: [
      { type: 'pull_request' },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Typecheck, test, build' }, { context: 'niyam / Work rules' }] } },
    ],
    '/graphql': { data: { repository: { issue: { body, createdAt: '2026-01-01T00:00:00Z', lastEditedAt: null, userContentEdits: { totalCount: 0, nodes: [] } } } } },
    ...over,
  };
  const answer = (path) => {
    calls.push(path);
    const [bare, query = ''] = path.split('?');
    if (bare.includes('/contents/')) {
      const key = `${decodeURIComponent(bare.split('/contents/')[1])}@${new URLSearchParams(query).get('ref')}`;
      return key in contents ? { status: 200, text: contents[key] } : { status: 404, text: '' };
    }
    if (/page=[2-9]/.test(query)) return { status: 200, json: [] };
    const route = routes[bare];
    if (route === undefined) return { status: 404, json: { message: 'Not Found' } };
    if (route && typeof route === 'object' && typeof route.status === 'number') return route;
    return { status: 200, json: route, text: JSON.stringify(route) };
  };
  return { calls, get: async (path) => answer(path), post: async (path) => answer(path) };
}

const modified = (filename, patch = '@@ -1 +1 @@\n-a\n+b', extra = {}) => ({ filename, status: 'modified', patch, ...extra });

/** niyam's release tags `tags`, each a lightweight tag on a commit of niyam's main. */
const onMain = (...tags) =>
  Object.fromEntries(
    tags.flatMap((tag, i) => {
      const sha = String(i + 1).repeat(40).slice(0, 40);
      return [
        [`/repos/${NIYAM}/git/ref/tags/${tag}`, { object: { type: 'commit', sha } }],
        [`/repos/${NIYAM}/compare/main...${sha}`, { status: 'behind' }],
      ];
    }),
  );

describe('which files the guard watches', () => {
  test('the floor of guard files', () => {
    for (const path of ['.github/workflows/ci.yml', '.github/niyam.json', '.githooks/pre-push', '.husky/pre-commit', 'lefthook.yml', '.dvara.json', '.dvara/records-baseline.json', '.gitleaks.toml', '.trufflehog-exclude', 'package.json']) {
      assert.ok(isGuardFile(path, []), path);
    }
    for (const path of ['src/cli.ts', 'scripts/guard.mjs', 'README.md', '.dvara/other.json', 'docs/decisions.md', 'apps/lefthook.yml']) assert.ok(!isGuardFile(path, []), path);
    // Each floor path at the root alone, and as itself alone.
    for (const path of [
      'app/.github/x.yml',
      'app/.githooks/pre-push',
      'app/.husky/pre-commit',
      'lefthook.yml.bak',
      'app.dvara.json',
      '.dvara.json.bak',
      'app.dvara/records-baseline.json',
      '.dvara/records-baseline.json.bak',
      'app.gitleaks.toml',
      '.gitleaks.toml.bak',
      'app.trufflehog-exclude',
      '.trufflehog-exclude.bak',
    ]) {
      assert.ok(!isGuardFile(path, []), path);
    }
  });

  test("a repository's own paths add to the floor", () => {
    const paths = ['scripts/*.mjs', 'eslint.config.mjs', 'lint/'];
    for (const path of ['scripts/guard.mjs', 'eslint.config.mjs', 'lint/rules.ts', '.github/workflows/ci.yml']) assert.ok(isGuardFile(path, paths), path);
    for (const path of ['scripts/fixtures/a.mjs', 'src/eslint.config.mjs']) assert.ok(!isGuardFile(path, paths), path);
  });

  test("guardPathsIn reads the settings' guard list, and refuses anything else", () => {
    assert.deepEqual(guardPathsIn('{"owner":"A"}'), []);
    assert.deepEqual(guardPathsIn('{"guard":["scripts/*.mjs","lint/"]}'), ['scripts/*.mjs', 'lint/']);
    for (const bad of ['{"guard":"scripts/*.mjs"}', '{"guard":[1]}', '{"guard":["two words.mjs"]}', '{"guard":["prose"]}', '{"guard":[""]}']) {
      assert.throws(() => guardPathsIn(bad), /"guard" must be a list of paths/, bad);
    }
  });

  test('test files', () => {
    assert.ok(isTestFile('src/a.test.ts'));
    assert.ok(isTestFile('scripts/a.test.mjs'));
    assert.ok(isTestFile('b.spec.js'));
    assert.ok(isTestFile('src/onboard.test.ts'));
    assert.ok(!isTestFile('src/a.ts'));
    assert.ok(!isTestFile('src/test.ts'));
    assert.ok(!isTestFile('src/a.test.ts.bak'));
  });

  test("guardPathsIn refuses a list with anything but names in it", () => {
    for (const bad of ['{"guard":["scripts/*.mjs",1]}', '{"guard":["scripts/*.mjs","a.mjs b.mjs"]}']) assert.throws(() => guardPathsIn(bad), /"guard" must be a list of paths/, bad);
  });
});

describe('reading the slice', () => {
  test('section reads up to the next section', () => {
    assert.equal(section('**You will see:** x\n**Guards:** `a`\n- `b`\n**Cost:** c', 'Guards'), '`a`\n- `b`');
    assert.equal(section('**Guards:**\n\n**Cost:** c', 'Guards'), undefined);
    assert.equal(section('nothing', 'Guards'), undefined);
    // In any case; to the end when no section follows; up to one right after it, or indented; not at a line naming one in passing.
    assert.equal(section('**guards:** a', 'Guards'), 'a');
    assert.equal(section('**Guards:** a\nb', 'Guards'), 'a\nb');
    assert.equal(section('**Guards:** a\n**Cost:** c', 'Guards'), 'a');
    assert.equal(section('**Guards:** a\n  **Cost:** c', 'Guards'), 'a');
    assert.equal(section('**Guards:** a\nsee **Note:** b', 'Guards'), 'a\nsee **Note:** b');
  });

  test('guardsNamed takes paths and patterns, not prose', () => {
    assert.deepEqual(guardsNamed('`.github/workflows/ci.yml`, `scripts/*.mjs` and\n- .githooks/\n- (package.json).'), ['.github/workflows/ci.yml', 'scripts/*.mjs', '.githooks/', 'package.json']);
    assert.deepEqual(guardsNamed(undefined), []);
    assert.deepEqual(guardsNamed('-- (a.md)'), ['a.md']);
    assert.deepEqual(guardsNamed('--a.md'), ['a.md']);
  });

  test('guardsNamed names nothing for a section that opens with "none", whatever explains it (#729)', () => {
    // athya-hq/athya_mono#4251 v2: its floor, listed to explain "none", approved athya_mono#4281's .github/ changes.
    assert.deepEqual(guardsNamed(section(`**Guards:** ${NONE_AND_FLOOR}`, 'Guards')), []);
    assert.deepEqual(guardsNamed('none (no file under `.github/` changes; `package.json` keeps its scripts)'), []);
    // In any case, after a list mark, and with nothing after it.
    assert.deepEqual(guardsNamed('None: `.githooks/` is not touched.'), []);
    assert.deepEqual(guardsNamed('- none\n- `.husky/` stays'), []);
    assert.deepEqual(guardsNamed('none'), []);
    // A word that only starts with it is a name; "none" after the first word is prose, as before.
    assert.deepEqual(guardsNamed('`none.md`, `.github/x.yml`'), ['none.md', '.github/x.yml']);
    assert.deepEqual(guardsNamed('nonesuch/ and a.md'), ['nonesuch/', 'a.md']);
    assert.deepEqual(guardsNamed('`a.md`; none other'), ['a.md']);
    // A section with no word at all names nothing.
    assert.deepEqual(guardsNamed('- *'), []);
  });

  test('named matches paths, folders and globs', () => {
    assert.ok(named(['a/b.yml'], 'a/b.yml'));
    assert.ok(named(['.github/'], '.github/workflows/ci.yml'));
    assert.ok(named(['scripts/*.mjs'], 'scripts/guard.mjs'));
    assert.ok(!named(['scripts/*.mjs'], 'scripts/x/guard.mjs'));
    assert.ok(named(['.github/**'], '.github/workflows/ci.yml'));
    assert.ok(named(['.github/**/ci.yml'], '.github/workflows/ci.yml'));
    assert.ok(!named(['a.yml'], 'b.yml'));
    assert.ok(!named(['.github/'], 'src/.github/x'));
  });

  test('sliceOf reads the first Slice: line, in the repository it names', () => {
    assert.deepEqual(sliceOf('x\nSlice: #12\nSlice: #13', 'o/r'), { repo: 'o/r', number: 12 });
    assert.deepEqual(sliceOf('Slice: https://github.com/O/R/issues/7', 'o/r'), { repo: 'o/r', number: 7 });
    assert.deepEqual(sliceOf('Slice: https://github.com/other/plans/issues/7', 'o/r'), { repo: 'other/plans', number: 7 });
    assert.deepEqual(sliceOf('Slice: other/plans#8', 'o/r'), { repo: 'other/plans', number: 8 });
    assert.equal(sliceOf('Slice: plans#8', 'o/r'), undefined);
    assert.equal(sliceOf('Slice: https://github.com/a/b?x/issues/3', 'o/r'), undefined);
    assert.equal(sliceOf('no slice', 'o/r'), undefined);
    assert.equal(sliceOf(undefined, 'o/r'), undefined);
    // At a line's start alone, with or without a space, the whole line, and numbers of any length.
    assert.deepEqual(sliceOf('Slice:#12', 'o/r'), { repo: 'o/r', number: 12 });
    assert.deepEqual(sliceOf('Slice: other/plans#18', 'o/r'), { repo: 'other/plans', number: 18 });
    assert.deepEqual(sliceOf('Slice: #3 ', 'o/r'), { repo: 'o/r', number: 3 });
    assert.equal(sliceOf('see Slice: #3', 'o/r'), undefined);
    assert.equal(sliceOf('Slice: #3 and #4', 'o/r'), undefined);
    assert.equal(sliceOf('Slice: https://github.com/other/plans/issues/7x', 'o/r'), undefined);
  });

  test('bodyAt reads the revision live at the time', () => {
    const issue = {
      body: 'now',
      createdAt: '2026-01-01',
      lastEditedAt: '2026-01-05',
      userContentEdits: { totalCount: 3, nodes: [{ editedAt: '2026-01-05', diff: 'now' }, { editedAt: '2026-01-03', diff: 'middle' }, { editedAt: '2026-01-01', diff: 'first' }] },
    };
    assert.equal(bodyAt(issue, '2026-01-04'), 'middle');
    assert.equal(bodyAt(issue, '2026-01-02'), 'first');
    assert.equal(bodyAt(issue, '2026-01-06'), 'now');
    assert.equal(bodyAt(issue, '2025-12-31'), undefined);
    assert.equal(bodyAt({ ...issue, lastEditedAt: null }, '2026-01-02'), 'now');
    assert.equal(bodyAt({ ...issue, userContentEdits: { ...issue.userContentEdits, totalCount: 101 } }, '2026-01-04'), undefined);
    assert.equal(bodyAt({ ...issue, userContentEdits: undefined }, '2026-01-04'), undefined);
    assert.equal(bodyAt({ ...issue, userContentEdits: { totalCount: 1, nodes: [{ editedAt: '2026-01-03', diff: 'x', deletedAt: '2026-01-04' }] } }, '2026-01-04'), undefined);
    assert.equal(bodyAt({ ...issue, userContentEdits: { totalCount: 1, nodes: [{ editedAt: '2026-01-05', diff: 'x' }] } }, '2026-01-04'), undefined);
    // At the very moment of its making, of an edit, and of the last edit.
    assert.equal(bodyAt(issue, '2026-01-01'), 'first');
    assert.equal(bodyAt(issue, '2026-01-03'), 'middle');
    assert.equal(bodyAt({ ...issue, userContentEdits: { ...issue.userContentEdits, nodes: [{ editedAt: '2026-01-05', diff: 'as edited' }] } }, '2026-01-05'), 'now');
    // Not yet made, whatever its edits say; never edited, with no edits listed; a revision GitHub gives no text for.
    assert.equal(bodyAt({ ...issue, createdAt: '2026-01-03' }, '2026-01-02'), undefined);
    assert.equal(bodyAt({ ...issue, lastEditedAt: null, userContentEdits: { totalCount: 0, nodes: [] } }, '2026-01-02'), 'now');
    assert.equal(bodyAt({ ...issue, userContentEdits: { totalCount: 1, nodes: [{ editedAt: '2026-01-03', diff: null }] } }, '2026-01-04'), undefined);
  });

  test('ownersIn reads one owner or a list', () => {
    assert.deepEqual(ownersIn('{"owner":"A"}'), ['A']);
    assert.deepEqual(ownersIn('{"owner":["A","B"]}'), ['A', 'B']);
    assert.throws(() => ownersIn('{"owner":[]}'), /no owner/);
    assert.throws(() => ownersIn('{}'), /no owner/);
    for (const bad of ['""', '["A",1]', '["A",""]']) assert.throws(() => ownersIn(`{"owner":${bad}}`), /^Error: \.github\/niyam\.json names no owner$/, bad);
  });

  test('approvalsIn reads the Approvals issue, or none (#501)', () => {
    assert.equal(approvalsIn('{"owner":"A"}'), undefined);
    assert.equal(approvalsIn('{"approvals":42}'), 42);
    assert.equal(approvalsIn('{"approvals":1}'), 1);
    for (const bad of ['"42"', '0', '-1', '1.5', 'null', '[42]']) {
      assert.throws(() => approvalsIn(`{"approvals":${bad}}`), /"approvals" must be the number of the repository's Approvals issue/, bad);
    }
  });

  test('agentsIn reads one agent or a list, or none (#515)', () => {
    assert.deepEqual(agentsIn('{"owner":"O","agent":"A"}'), ['A']);
    assert.deepEqual(agentsIn('{"owner":"O","agent":["A","B"]}'), ['A', 'B']);
    assert.deepEqual(agentsIn('{"owner":"O"}'), []);
    for (const bad of ['[]', '""', '1', '[1]', 'null', '["A",1]']) assert.throws(() => agentsIn(`{"owner":"O","agent":${bad}}`), /"agent" must be the agent account's login, or a list of them/, bad);
    // An agent that is also an owner, in any case, refuses: the owner's 👍 on their own proposal would approve it.
    assert.throws(() => agentsIn('{"owner":["O","P"],"agent":["A","p"]}'), /names P as both owner and agent; they must be different accounts/);
  });

  test('workRulesIn reads the features, older names and spaces aside, and refuses what it does not know', () => {
    assert.equal(workRulesIn('{"owner":"A"}'), true);
    assert.equal(workRulesIn('{"features":[" work-rules "]}'), true);
    assert.equal(workRulesIn('{"features":[" design"]}'), false);
    assert.throws(() => workRulesIn('{"features":["work-rules",1]}'), /^Error: \.github\/niyam\.json's "features" must be a list of feature names$/);
    assert.throws(
      () => workRulesIn('{"features":["a","b"]}'),
      new RegExp(`^Error: \\.github/niyam\\.json lists unknown feature "a", "b"; the features are ${FEATURES.join(', ')}$`),
    );
  });

  test('reads a proposal with the pattern src/work.ts reads it with (#515)', () => {
    const source = readFileSync(new URL('../src/work.ts', import.meta.url), 'utf8');
    assert.ok(source.includes(`const PROPOSAL = ${PROPOSAL};`), 'src/work.ts reads a proposal as PROPOSAL does');
  });

  test("approvedIn reads a batch answer's first line alone, as the work rules do (#501)", () => {
    assert.deepEqual(approvedIn('Decision: approve #31 #12 #31\nNot #44 yet'), [31, 12]);
    assert.deepEqual(approvedIn('  decision:  APPROVE #5, and #6.'), [5, 6]);
    assert.deepEqual(approvedIn('Decision: approve #11\r\n#10'), [11]);
    assert.deepEqual(approvedIn('Decision: approve o/r#10 &#35;10 &amp;#35;10 #100'), [100]);
    for (const none of ['Decision: approved #10', 'Decision: yes #10', 'Approve #10', 'x\nDecision: approve #10', '']) assert.deepEqual(approvedIn(none), [], none);
  });

  test('reads a batch answer with the patterns src/approvals.ts reads it with (#501)', () => {
    const source = readFileSync(new URL('../src/approvals.ts', import.meta.url), 'utf8');
    assert.ok(source.includes(`const BATCH = ${BATCH};`), 'src/approvals.ts reads the first line as BATCH does');
    assert.ok(source.includes(`const ISSUE = ${ISSUE};`), 'src/approvals.ts reads an issue as ISSUE does');
  });
});

describe('reading a change', () => {
  test('changeRuns pairs each removed block with the added one after it', () => {
    assert.deepEqual(changeRuns('@@ -1,4 +1,4 @@\n a\n-b\n-c\n+B\n d\n+e\n-f'), [
      { removed: ['b', 'c'], added: ['B'] },
      { removed: [], added: ['e'] },
      { removed: ['f'], added: [] },
    ]);
    assert.equal(changeRuns(undefined), undefined);
  });

  test('testChange counts tests and skips', () => {
    assert.deepEqual(testChange([{ removed: ["test('a', () => {"], added: ["test('b', () => {"] }]), { fewer: false, skipped: false });
    assert.deepEqual(testChange([{ removed: ["it('a', () => {"], added: [] }]), { fewer: true, skipped: false });
    assert.deepEqual(testChange([{ removed: ["test('a', () => {"], added: ["test.skip('a', () => {"] }]), { fewer: false, skipped: true });
    assert.deepEqual(testChange([{ removed: [], added: ["test('a', { todo: true }, () => {"] }]), { fewer: false, skipped: true });
    // Spaces before the bracket or the colon count.
    assert.deepEqual(testChange([{ removed: ["test ('a', () => {"], added: [] }]), { fewer: true, skipped: false });
    assert.deepEqual(testChange([{ removed: [], added: ["test('a', { skip : true }, () => {"] }]), { fewer: false, skipped: true });
  });

  test("a regular expression's .test( counts as no test (#776)", () => {
    const fewer = (removed, added = []) => testChange([{ removed, added }]).fewer;
    const real = ["test('a', () => {", "it('a', run)", "test.skip('a', run)", "t.test('a', () => {", 't.test(run)', "await t.test('a', run);", 't.test('];
    const regex = [
      // On a literal, whatever its argument.
      'const ok = /x/.test(y);',
      'const ok = /x/gi.test(f(g(y), z));',
      '/x/.test(',
      // On a variable or another value, with one argument.
      'const ok = pattern.test(y);',
      'const ok = pattern?.test(y);',
      'const ok = pat.test(y);',
      'const ok = pattern.test();',
      'const ok = it.test(y);',
      'const ok = new RegExp(x).test(f(y, z) + z);',
      `const ok = pattern.test('a, (b = {"c"}');`,
      `const ok = pattern.test("it's, (b = {c}");`,
      "const ok = pattern.test(`it's, (b = ${c}`);",
      'const both = one.test(y) && two.test(z);',
    ];
    const either = [
      "context.test('a', run)",
      "context.test ('a', run)",
      "context.test('a', () => {",
      'context.test(() => run())',
      'context.test(function () { run(); })',
      'pattern.test(',
      'pattern.test(f(g(y)))',
    ];
    for (const line of real) {
      assert.equal(fewer([line]), true, line);
      assert.equal(fewer(["test('b', run)"], [line]), false, line);
      // Neither a regular expression's call nor one that could be either makes up for it.
      for (const other of [...regex, ...either]) assert.equal(fewer([line], [other]), true, `${line} for ${other}`);
    }
    for (const line of regex) assert.equal(fewer([line]), false, line);
    for (const line of either) {
      assert.equal(fewer([line]), true, line);
      // Edited, it is still there; a test makes up for it too.
      assert.equal(fewer([line], ["context.test('b', run)"]), false, line);
      assert.equal(fewer([line], ["test('b', run)"]), false, line);
      // Those added beyond the ones removed hide nothing, and take nothing away.
      assert.equal(fewer([line, "test('a', run)"], [line, line]), true, line);
      assert.equal(fewer([line, line], [line, "test('a', run)"]), false, line);
      assert.equal(fewer([], [line]), false, line);
    }
    // A test beside a regular expression's call on the same line counts.
    assert.equal(fewer(["if (/x/.test(y)) test('a', run);"]), true);
    assert.equal(fewer(["if (pattern.test(y)) test('a', run);"]), true);
  });

  test('a skip in a comment counts for nothing, and one that could be code counts (#760)', () => {
    const skipped = (added, removed = '') => testChange([{ removed: [removed], added: [added] }]).skipped;
    for (const comment of [
      '// Black in its first channel only: drawn, so it differs from black.',
      '  // todo: and/or skip: one, see test.only',
      'const channel = 1; // drawn by test.only',
    ]) {
      assert.equal(skipped(comment), false, comment);
    }
    for (const code of [
      // Plain code, with a comment after it or not.
      'test.skip(name, run)',
      'it.only(name, run)',
      't.todo(name)',
      'const run = test.only',
      'const options = { skip: true }',
      'const options = { todo: true }',
      'test.skip(name, run); // not drawn yet',
      'skip: true, // not drawn yet',
      // After a string holding `//`, or a regular expression.
      "get('https://example.com'); test.skip(name, run)",
      'get("https://example.com"); test.skip(name, run)',
      'get(`https://example.com`); test.skip(name, run)',
      'const rest = /a//test.skip',
      // After a closed block comment, or on a line starting with `*`.
      '/* drawn */ test.skip(name, run)',
      '/* see https://example.com */ test.skip(name, run)',
      '* test.skip(name, run)',
      ' */ skip: true',
      // What an earlier line opened, closed after the `//`: a string, a template, a block comment, JSX text.
      "// '; test.skip(name, run)",
      '// "; test.skip(name, run)',
      '// `; test.skip(name, run)',
      '// ${test.skip(name, run)}',
      '// */ test.skip(name, run)',
      '//*/ test.skip(name, run)',
      '*// test.skip(name, run)',
      '// {test.skip(name, run)}',
      '// </p>; test.skip(name, run)',
      // A line separator ends the comment.
      '// drawn\rtest.skip(name, run)',
      '// drawn\r  skip: true',
      '// drawn by test.only\rrun()',
      `// drawn\u{2028}test.skip(name, run)`,
      `// drawn\u{2029}test.skip(name, run)`,
    ]) {
      assert.equal(skipped(code), true, code);
    }
    // A removed comment makes up for no skip, and a removed skip still does.
    assert.equal(skipped('test.only(name, run)', '// drawn by test.only'), true);
    assert.equal(skipped('test.only(name, run)', 'test.skip(name, run)'), false);
  });

  test("a test's text that says only: is no skip, and an option still is (#774)", () => {
    const skipped = (added) => testChange([{ removed: [], added: [added] }]).skipped;
    for (const text of ["message: 'Use one colour only: red.',", "test('left to do: nothing', run)", 'const run = fast ? skip : all']) {
      assert.equal(skipped(text), false, text);
    }
    for (const code of [
      "test.only('a', run)",
      "t.skip('a')",
      "test('a', { todo: true }, run)",
      "test('a', {only: true}, run)",
      "test('a', { timeout: 5, skip: true }, run)",
      // The option's bracket is on an earlier line, or a comment comes between.
      '  skip: true,',
      "test('a', { /* drawn */ skip: true }, run)",
    ]) {
      assert.equal(skipped(code), true, code);
    }
  });

  test('newer compares releases', () => {
    assert.ok(newer('0.6.17', '0.6.16'));
    assert.ok(newer('1.0.0', '0.9.9'));
    assert.ok(!newer('0.6.16', '0.6.16'));
    assert.ok(!newer('0.6.9', '0.6.10'));
    assert.ok(newer('0.6.10', '0.6.9'));
    assert.ok(newer('0.7.0', '0.6.99'));
    assert.ok(!newer('0.6.99', '0.7.0'));
    assert.ok(newer('10.0.0', '9.0.0'));
  });

  test('onlyShaMoves takes Dependabot sha moves alone', () => {
    const move = { removed: [`      - uses: actions/checkout@${SHA_A} # v7.0.0`], added: [`      - uses: actions/checkout@${SHA_B} # v7.0.1`] };
    assert.ok(onlyShaMoves([move]));
    assert.ok(!onlyShaMoves([{ ...move, added: [`      - uses: evil/checkout@${SHA_B} # v7.0.1`] }]));
    assert.ok(!onlyShaMoves([{ ...move, added: [`      - uses: actions/checkout@${SHA_B}`] }]));
    assert.ok(!onlyShaMoves([{ ...move, added: ['      - uses: actions/checkout@v7'] }]));
    assert.ok(!onlyShaMoves([{ removed: move.removed, added: [] }]));
    assert.ok(!onlyShaMoves([{ removed: ['run: pnpm check'], added: ['run: true'] }]));
    // Every run, and every line of each.
    assert.ok(!onlyShaMoves([move, { removed: ['run: pnpm check'], added: ['run: true'] }]));
    assert.ok(!onlyShaMoves([{ removed: [...move.removed, 'run: pnpm check'], added: [...move.added, 'run: true'] }]));
    assert.ok(!onlyShaMoves([{ removed: move.removed, added: [...move.added, 'run: true'] }]));
    // The line moved keeps its indentation and list mark.
    assert.ok(!onlyShaMoves([{ ...move, added: [`    - uses: actions/checkout@${SHA_B} # v7.0.1`] }]));
    // A uses: line alone, at the line's start, of a full sha and nothing after but its comment.
    assert.ok(!onlyShaMoves([{ removed: [`      x uses: actions/checkout@${SHA_A} # v7.0.0`], added: [`      x uses: actions/checkout@${SHA_B} # v7.0.1`] }]));
    assert.ok(!onlyShaMoves([{ removed: [`      - uses: actions/checkout@${SHA_A}a # v7.0.0`], added: move.added }]));
    // As Dependabot writes them: with no list mark, no space after the mark or the colon, more spaces, and an old line with no comment.
    for (const [before, after] of [
      [`    uses: actions/checkout@${SHA_A} # v7.0.0`, `    uses: actions/checkout@${SHA_B} # v7.0.1`],
      [`      -uses: actions/checkout@${SHA_A} # v7.0.0`, `      -uses: actions/checkout@${SHA_B} # v7.0.1`],
      [`      - uses:actions/checkout@${SHA_A} # v7.0.0`, `      - uses:actions/checkout@${SHA_B} # v7.0.1`],
      [`      - uses: actions/checkout@${SHA_A}  # v7.0.0`, `      - uses: actions/checkout@${SHA_B}  # v7.0.1`],
      [`      - uses: actions/checkout@${SHA_A} #v7.0.0`, `      - uses: actions/checkout@${SHA_B} #v7.0.1`],
      [`      - uses: actions/checkout@${SHA_A}`, `      - uses: actions/checkout@${SHA_B} # v7.0.1`],
    ]) {
      assert.ok(onlyShaMoves([{ removed: [before], added: [after] }]), after);
    }
  });

  test('versionMoves counts onboard version moves, and refuses anything more', () => {
    const run = (removed, added) => [{ removed, added }];
    const H1 = '1'.repeat(64);
    const H2 = '2'.repeat(64);
    assert.equal(versionMoves(run(['    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.16'], ['    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.17']), '0.6.17'), 1);
    // A sha256 alone may move; other versions on the line stay.
    assert.equal(versionMoves(run([`echo "${H1}  $dir/niyam.tgz"`], [`echo "${H2}  $dir/niyam.tgz"`]), '0.6.17'), 0);
    assert.equal(versionMoves(run(['# niyam 0.6.16, Node 24.21.0'], ['# niyam 0.6.17, Node 24.21.0']), '0.6.17'), 1);
    assert.equal(versionMoves(run(['# niyam 0.6.16, Node 24.21.0'], ['# niyam 0.6.17, Node 24.22.0']), '0.6.17'), -1);
    assert.equal(versionMoves(run(['run: pnpm check 0.6.16'], ['run: true 0.6.17']), '0.6.17'), -1);
    assert.equal(versionMoves(run(['a 0.6.18'], ['a 0.6.17']), '0.6.17'), -1);
    assert.equal(versionMoves(run(['a 0.6.16'], ['a 0.6.19']), '0.6.17'), -1);
    assert.equal(versionMoves(run(['a 0.6.16'], ['a']), '0.6.17'), -1);
    assert.equal(versionMoves(run(['a 0.6.16'], []), '0.6.17'), -1);
    // A line with a version more than the old one, all else alike; and a sha256 moving after a version.
    assert.equal(versionMoves(run(['x 1.2.3 a'], ['x 1.2.3 a1.2.4']), '1.2.4'), -1);
    assert.equal(versionMoves(run([`v 1.2.3 ${H1}`], [`v 1.2.4 ${H2}`]), '1.2.4'), 1);
  });

  test("versionMoves takes onboard's own 0.6.17 lines (#348), prose aside", () => {
    const H1 = 'd0124574c85fd69bf958c1574d2afc5ab953360fc7877926ed2ac7165ab747ef';
    const H2 = 'a7a266229704903d855abbc2d7c4ff2bc48f01f3c38dff17dde5a19f0aeab6a2';
    const runs = changeRuns(
      [
        '@@ -1,4 +1,4 @@',
        '-# niyam 0.6.16 for Claude cloud sessions: Node 24.21.0 and the CLI, as niyam on PATH.',
        '+# niyam 0.6.17 for Claude cloud sessions: Node 24.21.0 and the CLI, as niyam on PATH.',
        ' set -euo pipefail',
        '-curl -fsSL --connect-timeout 10 --max-time 120 -o "$dir/niyam.tgz" https://github.com/veda-hq/niyam/releases/download/v0.6.16/veda-hq-niyam-0.6.16.tgz',
        `-echo "${H1}  $dir/niyam.tgz" | sha256sum -c --quiet -`,
        '-cli="$dir/cli-0.6.16"',
        '+curl -fsSL --connect-timeout 10 --max-time 120 -o "$dir/niyam.tgz" https://github.com/veda-hq/niyam/releases/download/v0.6.17/veda-hq-niyam-0.6.17.tgz',
        `+echo "${H2}  $dir/niyam.tgz" | sha256sum -c --quiet -`,
        '+cli="$dir/cli-0.6.17"',
      ].join('\n'),
    );
    assert.equal(versionMoves(runs, '0.6.17'), 4);
  });

  test('jobNames reads names, else ids', () => {
    assert.deepEqual(jobNames(WORKFLOW([['check', 'Typecheck, test, build'], ['other']])), ['Typecheck, test, build', 'other']);
    assert.deepEqual(jobNames('name: x\non: push\n'), []);
    assert.equal(jobNames('a: [b'), undefined);
    assert.equal(jobNames('- a'), undefined);
    assert.equal(jobNames('jobs: [a]'), undefined);
    assert.deepEqual(jobNames('jobs:\n  a: null'), ['a']);
  });

  test('workflowOf reads events and jobs', () => {
    assert.deepEqual(workflowOf('on: push\njobs:\n  a: { name: A }')?.events, ['push']);
    assert.deepEqual(workflowOf('on: [push, pull_request]\njobs: {}')?.events, ['push', 'pull_request']);
    assert.deepEqual(workflowOf('on:\n  pull_request_target:\n    branches: [main]\njobs: {}')?.events, ['pull_request_target']);
    assert.deepEqual(workflowOf('jobs:\n  a: { name: A }')?.jobs, [{ name: 'A', job: { name: 'A' } }]);
    assert.equal(workflowOf('a: [b'), undefined);
    // A document that is no mapping, jobs that are no mapping, events of no shape it reads, jobs that are no mapping themselves.
    assert.equal(workflowOf('just text'), undefined);
    assert.equal(workflowOf(''), undefined, 'an empty file is no workflow');
    assert.equal(workflowOf('null'), undefined);
    assert.equal(workflowOf('jobs: x'), undefined);
    assert.deepEqual(workflowOf('on: null\njobs: null')?.events, []);
    assert.deepEqual(workflowOf('on: 5\njobs: {}')?.events, []);
    assert.deepEqual(jobNames('jobs:\n  a: { runs-on: x }\n  b: 5\n  c: [x]'), ['a', 'b', 'c']);
  });

  test("pinsIn reads the refs the jobs call the shared Guard at, and none from what is no workflow", () => {
    const uses = 'veda-hq/niyam/.github/workflows/shared-guard.yml@';
    assert.deepEqual(pinsIn(`jobs:\n  a: null\n  b: 5\n  c: { uses: ${uses}v0.8.0 }\n  d: { uses: other/x.yml@v1 }`), ['v0.8.0']);
    assert.deepEqual(pinsIn(undefined), []);
    assert.deepEqual(pinsIn('a: [b'), []);
  });

  test("isCaller takes the shared Guard's caller as onboard writes it, and nothing else", () => {
    const job = { name: 'niyam-guard', uses: 'veda-hq/niyam/.github/workflows/shared-guard.yml@v0.8.0' };
    assert.ok(isCaller(['pull_request_target'], job));
    assert.ok(!isCaller(['pull_request_target', 'pull_request'], job));
    assert.ok(!isCaller(['pull_request'], job));
    assert.ok(!isCaller(['pull_request_target'], { ...job, uses: './.github/workflows/shared-guard.yml' }));
    assert.ok(!isCaller(['pull_request_target'], { ...job, uses: 'evil/niyam/.github/workflows/shared-guard.yml@v0.8.0' }));
    assert.ok(!isCaller(['pull_request_target'], { ...job, uses: 'veda-hq/niyam/.github/workflows/shared-guard.yml@' }));
    // Pinned to a release tag or a full sha, never a branch someone could push to.
    assert.ok(isCaller(['pull_request_target'], { ...job, uses: `veda-hq/niyam/.github/workflows/shared-guard.yml@${'0'.repeat(40)}` }));
    for (const ref of ['main', 'v0.8', 'v0.8.0-evil', 'v0.8.0 ', 'abc123']) {
      assert.ok(!isCaller(['pull_request_target'], { ...job, uses: `veda-hq/niyam/.github/workflows/shared-guard.yml@${ref}` }), ref);
    }
    assert.ok(!isCaller(['pull_request_target'], { name: 'niyam-guard', 'runs-on': 'ubuntu-latest', steps: [{ run: 'true' }] }));
    assert.ok(!isCaller(['pull_request_target'], null));
    // Releases of any width; nothing before the tag; steps beside the call; a uses: that is no text, or another's of the same length; a job of no mapping.
    assert.ok(isCaller(['pull_request_target'], { ...job, uses: 'veda-hq/niyam/.github/workflows/shared-guard.yml@v10.20.30' }));
    assert.ok(!isCaller(['pull_request_target'], { ...job, uses: 'veda-hq/niyam/.github/workflows/shared-guard.yml@xv0.8.0' }));
    assert.ok(!isCaller(['pull_request_target'], { ...job, steps: [] }));
    assert.ok(!isCaller(['pull_request_target'], { ...job, uses: 5 }));
    assert.ok(!isCaller(['pull_request_target'], { ...job, uses: 'abcd-hq/niyam/.github/workflows/shared-guard.yml@v0.8.0' }));
    for (const odd of ['text', [job]]) assert.ok(!isCaller(['pull_request_target'], odd), JSON.stringify(odd));
  });

  test('reports a check by name, matrix leg or reusable job', () => {
    assert.ok(reports('niyam-guard', 'niyam-guard / judge'));
    assert.ok(!reports('niyam', 'niyam-guard / judge'));
    assert.ok(!reports('judge', 'niyam-guard / judge'));
    assert.ok(reports('Guard', 'Guard'));
    assert.ok(reports('niyam', 'niyam / Work rules'));
    assert.ok(reports('Build', 'Build (ubuntu)'));
    assert.ok(reports('${{ matrix.x }}', 'Guard'));
    assert.ok(!reports('Guards', 'Guard'));
    assert.ok(!reports('Work rules', 'niyam / Work rules'));
  });
});

describe('judging a pull request', () => {
  test('a change to no guard file passes without reading the slice', async () => {
    const gh = github({ files: [modified('src/cli.ts'), modified('README.md')] });
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
    assert.ok(!gh.calls.includes('/graphql'));
    assert.ok(!gh.calls.some((call) => call.includes('/issues/')));
  });

  test('a guard file the approved Guards: names passes', async () => {
    assert.deepEqual(await judge(github({ files: [modified('.github/workflows/ci.yml')], contents: ciContents() }), REPO, 1, OWNERS, []), []);
  });

  test('an approved Guards: that opens with "none" passes no guard file, though its prose lists the floor (#729)', async () => {
    const [refusal, ...rest] = await judge(github({ files: [modified('.github/workflows/ci.yml')], contents: ciContents(), body: `**Guards:** ${NONE_AND_FLOOR}\n\n**Cost:** none` }), REPO, 1, OWNERS, []);
    assert.equal(rest.length, 0);
    assert.equal(refusal.file, '.github/workflows/ci.yml');
    assert.match(refusal.message, /changes a guard file, \.github\/workflows\/ci\.yml, and slice #10's \*\*Guards:\*\* section, as it stood when .*, does not name it/);
  });

  describe("a slice in another repository, such as a repository's work planned elsewhere", () => {
    const PLANS = 'other-org/plans';
    /** The default GitHub, with slice #10 and Work item #9 moved to PLANS, and this repository holding neither. */
    const elsewhere = ({ settings, ...more } = {}) => {
      const over = {
        [`/repos/${REPO}/issues/10/parent`]: undefined,
        [`/repos/${PLANS}/issues/10/parent`]: { number: 9 },
        [`/repos/${PLANS}/issues/9/timeline`]: [{ event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: APPROVED }],
        [`/repos/${PLANS}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-01T00:00:00Z' }],
        [`/repos/${PLANS}/issues/10/comments`]: [],
        ...(settings ? { [`/repos/${PLANS}`]: { default_branch: 'trunk' } } : {}),
      };
      const contents = { ...ciContents(), ...(settings ? { [`.github/niyam.json@trunk`]: settings } : {}) };
      const gh = github({ files: [modified('.github/workflows/ci.yml')], pull: { body: `Slice: https://github.com/${PLANS}/issues/10` }, contents, over, ...more });
      const posts = [];
      const post = gh.post;
      gh.post = async (path, body) => {
        posts.push(body);
        return post(path, body);
      };
      return { gh, posts };
    };

    test('is judged there: its Work item, its approval and its body', async () => {
      const { gh, posts } = elsewhere();
      assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
      assert.ok(gh.calls.includes(`/repos/${PLANS}/issues/10/parent`));
      assert.ok(!gh.calls.some((call) => call.startsWith(`/repos/${REPO}/issues/`)));
      assert.deepEqual(posts[0]?.variables, { owner: 'other-org', name: 'plans', number: 10 });
    });

    test('is refused, named in full, where GitHub will not show it', async () => {
      const { gh } = elsewhere();
      gh.calls.length = 0;
      const routes = { [`/repos/${PLANS}/issues/10/parent`]: { status: 404, json: { message: 'Not Found' } } };
      const get = gh.get;
      gh.get = async (path) => routes[path] ?? get(path);
      const [refusal, ...rest] = await judge(gh, REPO, 1, OWNERS, []);
      assert.equal(rest.length, 0);
      assert.match(refusal.message, /but slice other-org\/plans#10 is not a sub-issue of a Work item GitHub can read \(HTTP 404\)/);
    });

    test('is refused, named in full, where its Work item there is not approved', async () => {
      const { gh } = elsewhere();
      const get = gh.get;
      gh.get = async (path) => (path.startsWith(`/repos/${PLANS}/issues/9/timeline`) ? { status: 200, json: [] } : get(path));
      const [refusal] = await judge(gh, REPO, 1, OWNERS, []);
      assert.match(refusal.message, /but Work item other-org\/plans#9, https:\/\/github.com\/other-org\/plans\/issues\/9, is not approved by Owner, so slice other-org\/plans#10's \*\*Guards:\*\* names nothing yet/);
    });

    test("added after approval, counts from a batch answer on that repository's Approvals issue, never this one's", async () => {
      const answer = { user: { login: 'Owner' }, body: 'Decision: approve #10', created_at: '2026-01-06T00:00:00Z', updated_at: '2026-01-06T00:00:00Z' };
      const { gh } = elsewhere({ settings: JSON.stringify({ owner: 'Owner', agent: 'AthyaBot', approvals: 77 }) });
      const get = gh.get;
      const there = {
        [`/repos/${PLANS}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }],
        [`/repos/${PLANS}/issues/77/comments`]: [answer],
      };
      gh.get = async (path) => {
        const bare = path.split('?')[0];
        if (bare in there) {
          gh.calls.push(path);
          return /page=[2-9]/.test(path) ? { status: 200, json: [] } : { status: 200, json: there[bare] };
        }
        return get(path);
      };
      // This repository's settings name Approvals issue #55, which is not read for a slice planned elsewhere.
      assert.deepEqual(await judge(gh, REPO, 1, OWNERS, [], 'main', undefined, 55), []);
      assert.ok(gh.calls.includes(`/repos/${PLANS}/contents/.github/niyam.json?ref=trunk`));
      assert.ok(gh.calls.some((call) => call.startsWith(`/repos/${PLANS}/issues/77/comments`)));
      assert.ok(!gh.calls.some((call) => call.includes('/issues/55/')));
    });
  });

  test('a guard file the Guards: does not name is refused, naming the file and how to pass', async () => {
    const [refusal, ...rest] = await judge(github({ files: [modified('.githooks/pre-push')] }), REPO, 1, OWNERS, []);
    assert.equal(rest.length, 0);
    assert.equal(refusal.file, '.githooks/pre-push');
    assert.match(refusal.message, /changes a guard file, \.githooks\/pre-push/);
    assert.match(refusal.message, /slice #10's \*\*Guards:\*\* section, as it stood when Work item #9 got the approved label \(2026-01-02T00:00:00Z\), Owner's latest answer, does not name it/);
    // The slice by its full address, where the owner approves it again, so the agent can pass the link on (#557).
    // With no agents named no 👍 counts, so a new Decision is how the owner approves it again (#534).
    assert.match(refusal.message, /name `\.githooks\/pre-push` in slice #10's \*\*Guards:\*\* section, then have Owner write a `Decision:` on slice #10, https:\/\/github\.com\/o\/r\/issues\/10\. Guard reads the section as it stood at Owner's latest answer, so a new Decision is enough;/);
    assert.match(refusal.message, /edit or push this pull request/);
  });
  test('a Guards: line written after the approval does not count', async () => {
    const issue = {
      body: '**Guards:** `.githooks/`',
      createdAt: '2026-01-01T00:00:00Z',
      lastEditedAt: '2026-01-03T00:00:00Z',
      userContentEdits: { totalCount: 2, nodes: [{ editedAt: '2026-01-03T00:00:00Z', diff: '**Guards:** `.githooks/`' }, { editedAt: '2026-01-01T00:00:00Z', diff: 'no guards' }] },
    };
    const over = { '/graphql': { data: { repository: { issue } } } };
    const refusals = await judge(github({ files: [modified('.githooks/pre-push')], over }), REPO, 1, OWNERS, []);
    assert.equal(refusals.length, 1);
    // One written before it does.
    issue.userContentEdits.nodes[1].diff = '**Guards:** `.githooks/`';
    assert.deepEqual(await judge(github({ files: [modified('.githooks/pre-push')], over }), REPO, 1, OWNERS, []), []);
  });

  test('a slice whose revisions GitHub cuts short, or GraphQL that does not answer, is refused', async () => {
    const issue = { body: 'x', createdAt: '2026-01-01T00:00:00Z', lastEditedAt: '2026-01-03T00:00:00Z', userContentEdits: { totalCount: 200, nodes: [] } };
    let [refusal] = await judge(github({ files: [modified('.githooks/pre-push')], over: { '/graphql': { data: { repository: { issue } } } } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /does not show every revision of slice #10's body/);
    [refusal] = await judge(github({ files: [modified('.githooks/pre-push')], over: { '/graphql': { status: 502, json: undefined } } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /GraphQL API did not give slice #10's body revisions \(HTTP 502\)/);
  });

  test('a pull request that names no slice is refused', async () => {
    const [refusal] = await judge(github({ files: [modified('.githooks/pre-push')], pull: { body: null } }), REPO, 1, OWNERS, []);
    // With no slice there is no address to give yet.
    assert.match(refusal.message, /names no slice\. Add a "Slice: #N" line to its body, name `\.githooks\/pre-push` in the slice's \*\*Guards:\*\* section, and have Owner approve that slice; then edit/);
  });

  test('a Work item not approved, or approved by someone else, is refused', async () => {
    for (const events of [[], [{ event: 'labeled', label: { name: 'approved' }, actor: { login: 'AthyaBot' }, created_at: APPROVED }], [
      { event: 'labeled', label: { name: 'approved' }, actor: { login: 'Owner' }, created_at: APPROVED },
      { event: 'unlabeled', label: { name: 'approved' }, actor: { login: 'Owner' }, created_at: APPROVED },
    ]]) {
      const [refusal] = await judge(github({ files: [modified('.githooks/pre-push')], over: { [`/repos/${REPO}/issues/9/timeline`]: events } }), REPO, 1, OWNERS, []);
      assert.match(refusal.message, /Work item #9, https:\/\/github\.com\/o\/r\/issues\/9, is not approved by Owner/);
      // A new proposal settles nothing here, so the remedy is what the problem names (#534).
      assert.match(refusal.message, /To pass, name `\.githooks\/pre-push` in slice #10's \*\*Guards:\*\* section, and have Owner put the `approved` label on Work item #9, https:\/\/github\.com\/o\/r\/issues\/9; then edit/);
      assert.doesNotMatch(refusal.message, /new `Proposal:`/);
    }
  });

  test('a slice under no Work item is refused', async () => {
    const [refusal] = await judge(github({ files: [modified('.githooks/pre-push')], over: { [`/repos/${REPO}/issues/10/parent`]: { status: 404, json: { message: 'No parent issue found' } } } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /slice #10 is not a sub-issue of a Work item GitHub can read \(HTTP 404\)/);
    assert.match(refusal.message, /To pass, name `\.githooks\/pre-push` in slice #10's \*\*Guards:\*\* section, and add slice #10, https:\/\/github\.com\/o\/r\/issues\/10, as a sub-issue of its Work item, and have Owner approve it there; then edit/);
    // A parent GitHub does not answer for is no missing parent: the remedy is a re-run, not a new link.
    const [unread] = await judge(github({ files: [modified('.githooks/pre-push')], over: { [`/repos/${REPO}/issues/10/parent`]: { status: 502, json: { message: 'Bad gateway' } } } }), REPO, 1, OWNERS, []);
    assert.match(unread.message, /\(HTTP 502\)\. To pass, name `\.githooks\/pre-push` in slice #10's \*\*Guards:\*\* section, and run Guard again once GitHub answers for slice #10's Work item; then edit/);
    assert.doesNotMatch(unread.message, /as a sub-issue/);
  });

  test('a slice added after approval counts from the Decision that settled it', async () => {
    const joined = { [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }] };
    const issue = {
      body: '**Guards:** `.githooks/`',
      createdAt: '2026-01-03T00:00:00Z',
      lastEditedAt: '2026-01-05T00:00:00Z',
      userContentEdits: { totalCount: 2, nodes: [{ editedAt: '2026-01-05T00:00:00Z', diff: '**Guards:** `.githooks/`' }, { editedAt: '2026-01-03T00:00:00Z', diff: 'none' }] },
    };
    const graphql = { '/graphql': { data: { repository: { issue } } } };
    const decision = (at, extra = {}) => ({ user: { login: 'Owner' }, body: 'Decision: yes, #10', created_at: at, updated_at: at, ...extra });
    const files = [modified('.githooks/pre-push')];

    // None yet.
    let [refusal] = await judge(github({ files, over: { ...joined, ...graphql } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /slice #10, https:\/\/github\.com\/o\/r\/issues\/10, joined Work item #9, https:\/\/github\.com\/o\/r\/issues\/9, after its approval, and Owner has written no unedited Decision:/);

    // One on the slice after the Guards: line: it counts from then.
    const later = { [`/repos/${REPO}/issues/10/comments`]: [decision('2026-01-06T00:00:00Z')] };
    assert.deepEqual(await judge(github({ files, over: { ...joined, ...graphql, ...later } }), REPO, 1, OWNERS, []), []);

    // One on the Work item naming the slice before it, alone: the Guards: line came after it.
    const onItem = {
      [`/repos/${REPO}/issues/9/timeline`]: [
        { event: 'labeled', label: { name: 'approved' }, actor: { login: 'Owner' }, created_at: APPROVED },
        { event: 'commented', ...decision('2026-01-04T00:00:00Z') },
        { event: 'commented', ...decision('2026-01-07T00:00:00Z', { body: 'Decision: about #11' }) },
      ],
    };
    [refusal] = await judge(github({ files, over: { ...joined, ...graphql, ...onItem } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /as it stood when Owner's Decision: settled slice #10 \(2026-01-04T00:00:00Z\), Owner's latest answer/);

    // The latest answer counts (#534): the Decision on the slice after the Guards: line passes, the earlier one aside.
    assert.deepEqual(await judge(github({ files, over: { ...joined, ...graphql, ...later, ...onItem } }), REPO, 1, OWNERS, []), []);

    // An edited one, or another login's, does not count.
    const edited = { [`/repos/${REPO}/issues/10/comments`]: [decision('2026-01-06T00:00:00Z', { updated_at: '2026-01-07T00:00:00Z' }), decision('2026-01-06T00:00:00Z', { user: { login: 'AthyaBot' } })] };
    [refusal] = await judge(github({ files, over: { ...joined, ...graphql, ...edited } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /no unedited Decision:/);
  });

  test("a slice added after approval counts from the owner's batch answer on the Approvals issue (#501)", async () => {
    const joined = { [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }] };
    const issue = {
      body: '**Guards:** `.githooks/`',
      createdAt: '2026-01-03T00:00:00Z',
      lastEditedAt: '2026-01-05T00:00:00Z',
      userContentEdits: { totalCount: 2, nodes: [{ editedAt: '2026-01-05T00:00:00Z', diff: '**Guards:** `.githooks/`' }, { editedAt: '2026-01-03T00:00:00Z', diff: 'none' }] },
    };
    const graphql = { '/graphql': { data: { repository: { issue } } } };
    const answer = (body, at = '2026-01-06T00:00:00Z', extra = {}) => ({ user: { login: 'Owner' }, body, created_at: at, updated_at: at, ...extra });
    const batch = (...comments) => ({ [`/repos/${REPO}/issues/7/comments`]: comments });
    const files = [modified('.githooks/pre-push')];
    const run = (over, approvals = { at: 7 }) => {
      const gh = github({ files, over: { ...joined, ...graphql, ...over } });
      return judge(gh, REPO, 1, OWNERS, [], 'main', undefined, approvals.at).then((refusals) => ({ refusals, calls: gh.calls }));
    };

    // A batch answer whose first line approves the slice, after it joined: it counts from then.
    assert.deepEqual((await run(batch(answer('Decision: approve #12 #10\nNot #44 yet')))).refusals, []);

    // One that names another issue only, names the slice under its first line, was edited, came before the slice
    // joined, or is another login's, does not count; the refusal names the Approvals issue.
    for (const comment of [
      answer('Decision: approve #11'),
      answer('Decision: approve #11\n#10 too'),
      answer('Decision: approve o/r#10 &#35;10'),
      answer('Decision: approve #10', '2026-01-06T00:00:00Z', { updated_at: '2026-01-07T00:00:00Z' }),
      answer('Decision: approve #10', '2026-01-02T12:00:00Z'),
      answer('Decision: approve #10', '2026-01-06T00:00:00Z', { user: { login: 'AthyaBot' } }),
    ]) {
      const [refusal, ...rest] = (await run(batch(comment))).refusals;
      assert.match(refusal.message, /has written no unedited Decision: settling it since, on the slice, on Work item #9 or in a batch answer on the Approvals issue, #7, https:\/\/github\.com\/o\/r\/issues\/7\./, comment.body);
      assert.deepEqual(rest, []);
    }

    // The latest of the three places counts (#534): a batch answer before the Guards: line alone is refused, and a
    // Decision on the slice after it passes.
    const later = { [`/repos/${REPO}/issues/10/comments`]: [answer('Decision: yes', '2026-01-06T00:00:00Z')] };
    let [refusal] = (await run(batch(answer('Decision: approve #10', '2026-01-04T00:00:00Z')))).refusals;
    assert.match(refusal.message, /as it stood when Owner's batch answer on the Approvals issue, #7, settled slice #10 \(2026-01-04T00:00:00Z\)/);
    assert.deepEqual((await run({ ...later, ...batch(answer('Decision: approve #10', '2026-01-04T00:00:00Z')) })).refusals, []);
    // A batch answer after that Decision is the latest one, and passes as well.
    assert.deepEqual((await run({ ...later, ...batch(answer('Decision: approve #10', '2026-01-08T00:00:00Z')) })).refusals, []);

    // An Approvals issue GitHub cannot find answers nothing, and the slice still passes on its own Decision.
    assert.deepEqual((await run(later)).refusals, []);
    [refusal] = (await run({})).refusals;
    assert.match(refusal.message, /in a batch answer on the Approvals issue, #7, https:\/\/github\.com\/o\/r\/issues\/7\./);

    // Any other failure to read it fails closed.
    await assert.rejects(run({ [`/repos/${REPO}/issues/7/comments`]: { status: 502, json: { message: 'Bad gateway' } } }), /GitHub did not answer \/repos\/o\/r\/issues\/7\/comments \(HTTP 502: Bad gateway\)/);

    // Settings with no Approvals issue read none, and the refusal does not name one.
    const none = await run(batch(answer('Decision: approve #10')), { at: undefined });
    assert.match(none.refusals[0].message, /has written no unedited Decision: settling it since\./);
    assert.ok(!none.calls.some((call) => call.includes('/issues/7/')));

    // A slice there before the approval counts from it, and a batch answer since then moves it (#534): one after the
    // Guards: line passes, one before the label counts for nothing.
    const there = { '/graphql': { data: { repository: { issue: { ...issue, createdAt: '2026-01-01T00:00:00Z', userContentEdits: { totalCount: 2, nodes: [issue.userContentEdits.nodes[0], { editedAt: '2026-01-01T00:00:00Z', diff: 'none' }] } } } } } };
    const before = (over) => judge(github({ files, over: { ...there, ...over } }), REPO, 1, OWNERS, [], 'main', undefined, 7);
    [refusal] = await before({});
    assert.match(refusal.message, /as it stood when Work item #9 got the approved label \(2026-01-02T00:00:00Z\)/);
    assert.deepEqual(await before(batch(answer('Decision: approve #10'))), []);
    [refusal] = await before(batch(answer('Decision: approve #10', '2026-01-01T12:00:00Z')));
    assert.match(refusal.message, /as it stood when Work item #9 got the approved label/);
  });

  test("a slice added after approval counts from the owner's 👍 on the agent's proposal (#515)", async () => {
    const joined = { [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }] };
    const issue = {
      body: '**Guards:** `.githooks/`',
      createdAt: '2026-01-03T00:00:00Z',
      lastEditedAt: '2026-01-05T00:00:00Z',
      userContentEdits: { totalCount: 2, nodes: [{ editedAt: '2026-01-05T00:00:00Z', diff: '**Guards:** `.githooks/`' }, { editedAt: '2026-01-03T00:00:00Z', diff: 'none' }] },
    };
    const graphql = { '/graphql': { data: { repository: { issue } } } };
    const AGENTS = ['AthyaBot'];
    /** A comment on slice 10, `id` 1 unless given. */
    const comment = (body, at = '2026-01-05T12:00:00Z', extra = {}) => ({ id: 1, user: { login: 'athyabot' }, body, created_at: at, updated_at: at, ...extra });
    const proposal = (extra = {}) => comment('Proposal: add #10 (x) to work item #9.\n\nPage: https://example.com', '2026-01-05T12:00:00Z', extra);
    const thumbs = (at, login = 'owner', id = 1) => ({ [`/repos/${REPO}/issues/comments/${id}/reactions`]: [{ user: { login }, content: '+1', created_at: at }] });
    const files = [modified('.githooks/pre-push')];
    const run = (over, agents = AGENTS) => judge(github({ files, over: { ...joined, ...graphql, ...over } }), REPO, 1, OWNERS, [], 'main', undefined, undefined, agents);
    const onSlice = (...comments) => ({ [`/repos/${REPO}/issues/10/comments`]: comments });

    // The owner's 👍 after the Guards: line, on the agent's proposal: it counts from then.
    assert.deepEqual(await run({ ...onSlice(proposal()), ...thumbs('2026-01-06T00:00:00Z') }), []);

    // A 👍 from another login, before the slice joined, or before the proposal's last edit does not count; nor does one
    // on a proposal by someone else, one naming another issue first, a proposal with no agents named, or one deleted.
    const refused = [
      [{ ...onSlice(proposal()), ...thumbs('2026-01-06T00:00:00Z', 'AthyaBot') }, AGENTS],
      [{ ...onSlice(proposal()), ...thumbs('2026-01-02T12:00:00Z') }, AGENTS],
      [{ ...onSlice(proposal({ updated_at: '2026-01-07T00:00:00Z' })), ...thumbs('2026-01-06T00:00:00Z') }, AGENTS],
      [{ ...onSlice(proposal({ user: { login: 'someone' } })), ...thumbs('2026-01-06T00:00:00Z') }, AGENTS],
      [{ ...onSlice(comment('Proposal: add #11 and #10 to work item #9.')), ...thumbs('2026-01-06T00:00:00Z') }, AGENTS],
      [{ ...onSlice(proposal()), ...thumbs('2026-01-06T00:00:00Z') }, []],
      [onSlice(proposal()), AGENTS],
    ];
    for (const [over, agents] of refused) {
      const [refusal, ...rest] = await run(over, agents);
      // With no agents named no 👍 can count, so the refusal does not offer one.
      assert.match(refusal.message, agents.length > 0 ? /has written no unedited Decision: settling it since, nor reacted 👍 to an agent's proposal for it\./ : /has written no unedited Decision: settling it since\./);
      // The remedy is the answer still missing, never a new proposal (#534).
      assert.match(refusal.message, agents.length > 0 ? /section, and have Owner react 👍 to (the agent's proposal for slice #10, on|a `Proposal:` for slice #10 that the agent posts on) https:\/\/github\.com\/o\/r\/issues\/10, or write a `Decision:` there; then edit/ : /section, and have Owner write a `Decision:` on slice #10, https:\/\/github\.com\/o\/r\/issues\/10; then edit/);
      assert.deepEqual(rest, []);
    }

    // The agent's proposal by its own address, where GitHub gives one, so the agent passes on the comment to 👍 (#557).
    const at = 'https://github.com/o/r/issues/10#issuecomment-1';
    const [linked] = await run({ ...onSlice(proposal({ html_url: at })), ...thumbs('2026-01-06T00:00:00Z', 'AthyaBot') });
    assert.match(linked.message, /nor reacted 👍 to an agent's proposal for it, https:\/\/github\.com\/o\/r\/issues\/10#issuecomment-1\./);
    assert.match(linked.message, /and have Owner react 👍 to the agent's proposal for slice #10, https:\/\/github\.com\/o\/r\/issues\/10#issuecomment-1, or write a `Decision:` there; then edit/);
    const [bare] = await run({ ...onSlice(proposal({ html_url: 'not a link' })), ...thumbs('2026-01-06T00:00:00Z', 'AthyaBot') });
    assert.match(bare.message, /nor reacted 👍 to an agent's proposal for it\./);

    // The latest answer counts (#534): a 👍 before the Guards: line alone is refused, naming it, and the refusal says a
    // 👍 on a new proposal approves the slice again; a Decision after the line passes.
    const early = proposal({ created_at: '2026-01-03T12:00:00Z', updated_at: '2026-01-03T12:00:00Z' });
    let [refusal] = await run({ ...onSlice(early), ...thumbs('2026-01-04T00:00:00Z') });
    assert.match(refusal.message, /as it stood when Owner's 👍 on athyabot's proposal settled slice #10 \(2026-01-04T00:00:00Z\), Owner's latest answer, does not name it/);
    assert.match(
      refusal.message,
      /then post a new `Proposal:` comment on slice #10, https:\/\/github\.com\/o\/r\/issues\/10, whose first #N is #10, and have Owner react 👍 to it or write a `Decision:` there\. Guard reads the section as it stood at Owner's latest answer, so a 👍 on the new proposal is enough; then edit or push/,
    );
    assert.deepEqual(await run({ ...onSlice(early, comment('Decision: yes', '2026-01-06T00:00:00Z', { id: 2, user: { login: 'Owner' } })), ...thumbs('2026-01-04T00:00:00Z') }), []);

    // A Decision before the Guards: line and a 👍 on a proposal after it: the 👍 is the latest, and passes.
    const decided = onSlice(comment('Decision: yes', '2026-01-04T00:00:00Z', { id: 2, user: { login: 'Owner' } }), proposal());
    assert.deepEqual(await run({ ...decided, ...thumbs('2026-01-06T00:00:00Z') }), []);
    // A 👍 on any proposal can be the latest answer, so an earlier Decision does not spare a failed read of its reactions.
    await assert.rejects(run({ ...decided, [`/repos/${REPO}/issues/comments/1/reactions`]: { status: 502, json: { message: 'Bad gateway' } } }), /HTTP 502: Bad gateway/);

    // Reactions GitHub will not give fail closed.
    await assert.rejects(run({ ...onSlice(proposal()), [`/repos/${REPO}/issues/comments/1/reactions`]: { status: 502, json: { message: 'Bad gateway' } } }), /GitHub did not answer \/repos\/o\/r\/issues\/comments\/1\/reactions \(HTTP 502: Bad gateway\)/);
  });

  test("the owner's 👍 on a later proposal settles the slice as it then stood, and no edit after it counts (#534)", async () => {
    // veda-hq/veda#376: a 👍 settled the slice, an agent then added a **Guards:** section and proposed again, and the
    // owner 👍'd that. Guard read the first 👍 and refused veda-hq/veda#383.
    const joined = { [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }] };
    const revisions = (...nodes) => ({ '/graphql': { data: { repository: { issue: { body: nodes[0].diff, createdAt: '2026-01-03T00:00:00Z', lastEditedAt: nodes[0].editedAt, userContentEdits: { totalCount: nodes.length, nodes } } } } } });
    const guards = { editedAt: '2026-01-05T00:00:00Z', diff: '**Guards:** `.githooks/`' };
    const first = { editedAt: '2026-01-03T00:00:00Z', diff: 'no guards' };
    const proposal = (id, at) => ({ id, user: { login: 'AthyaBot' }, body: 'Proposal: add #10 (x) to work item #9.\n\nPage: https://example.com', created_at: at, updated_at: at, html_url: `https://github.com/o/r/issues/10#issuecomment-${id}` });
    const thumbs = (id, at) => ({ [`/repos/${REPO}/issues/comments/${id}/reactions`]: [{ user: { login: 'Owner' }, content: '+1', created_at: at }] });
    const proposals = { [`/repos/${REPO}/issues/10/comments`]: [proposal(1, '2026-01-03T12:00:00Z'), proposal(2, '2026-01-05T12:00:00Z')] };
    const run = (files, over) => judge(github({ files: files.map((file) => modified(file)), over: { ...joined, ...proposals, ...thumbs(1, '2026-01-04T00:00:00Z'), ...over } }), REPO, 1, OWNERS, [], 'main', undefined, undefined, ['AthyaBot']);

    // Before the second 👍, the first one sets when Guards: counts, and the section was not there yet.
    let [refusal] = await run(['.githooks/pre-push'], revisions(guards, first));
    assert.match(refusal.message, /as it stood when Owner's 👍 on AthyaBot's proposal settled slice #10 \(2026-01-04T00:00:00Z\), Owner's latest answer, does not name it/);

    // The owner's 👍 on the second proposal settles the slice as it stood then: the Guards: section names the file.
    assert.deepEqual(await run(['.githooks/pre-push'], { ...revisions(guards, first), ...thumbs(2, '2026-01-06T00:00:00Z') }), []);

    // An agent's edit after that 👍 counts for nothing: a file only it names is refused, read as of the second 👍.
    const after = { editedAt: '2026-01-07T00:00:00Z', diff: '**Guards:** `.githooks/`, `.husky/`' };
    const edited = { ...revisions(after, guards, first), ...thumbs(2, '2026-01-06T00:00:00Z') };
    assert.deepEqual(await run(['.githooks/pre-push'], edited), []);
    [refusal] = await run(['.husky/pre-commit'], edited);
    assert.equal(refusal.file, '.husky/pre-commit');
    assert.match(refusal.message, /as it stood when Owner's 👍 on AthyaBot's proposal settled slice #10 \(2026-01-06T00:00:00Z\), Owner's latest answer, does not name it/);

    // So does an edit to the second proposal after its 👍: that 👍 no longer counts, and the first one sets it again.
    const moved = { ...proposals, [`/repos/${REPO}/issues/10/comments`]: [proposal(1, '2026-01-03T12:00:00Z'), { ...proposal(2, '2026-01-05T12:00:00Z'), updated_at: '2026-01-06T12:00:00Z' }] };
    [refusal] = await run(['.githooks/pre-push'], { ...revisions(guards, first), ...thumbs(2, '2026-01-06T00:00:00Z'), ...moved });
    assert.match(refusal.message, /\(2026-01-04T00:00:00Z\), Owner's latest answer/);
  });

  describe("Mergify's merge-queue draft (#507)", () => {
    /** Draft 1, as Mergify opened #3822 to test #3821, here testing `title`'s pull requests. */
    const draft = (title = 'merge queue: checking #2 on main (634865a)', extra = {}) => ({
      title,
      body: '> [!NOTE]\n> **This is a merge queue draft opened by Mergify.**',
      user: { login: 'mergify[bot]', type: 'Bot' },
      head: { sha: 'h', ref: 'mergify/merge-queue/1ad5372850', repo: { full_name: REPO } },
      draft: true,
      ...extra,
    });
    /** Pull request `number`, which the draft tests; with `files`, GitHub also lists its own diff. */
    const tested = (number, body, title = '✨ feat(x): y', { files, user = { login: 'AthyaBot', type: 'User' } } = {}) => ({
      [`/repos/${REPO}/pulls/${number}`]: { number, title, body, user, ...(files && { changed_files: files.length }) },
      ...(files && { [`/repos/${REPO}/pulls/${number}/files`]: files }),
    });
    const githooks = '**Guards:** `.githooks/`';

    test('mergifyTests reads the pull requests a draft of Mergify’s tests, and nothing else', () => {
      assert.deepEqual(mergifyTests(draft(), REPO, 1), [2]);
      assert.deepEqual(mergifyTests(draft('merge queue: checking #3751 on main (0aa2f20), stacked on #3754'), REPO, 1), [3751, 3754]);
      assert.deepEqual(mergifyTests(draft('merge queue: checking #2 on main (0aa2f20), stacked on #3, #4 and #2'), REPO, 1), [2, 3, 4]);
      // Merged and closed, Mergify retitles it with the merged pull request's own title, whose numbers are not read (#532).
      assert.deepEqual(mergifyTests(draft('merge queue: merged #2: ✨ feat(x): y, after #3'), REPO, 1), [2]);
      // Its own number is not a pull request it tests.
      assert.equal(mergifyTests(draft('merge queue: checking #1 on main (0aa2f20)'), REPO, 1), undefined);
      for (const [why, pull] of [
        ['another login', draft(undefined, { user: { login: 'AthyaBot', type: 'User' } })],
        ['a user named like the bot', draft(undefined, { user: { login: 'mergify[bot]', type: 'User' } })],
        ['another branch', draft(undefined, { head: { sha: 'h', ref: 'mergify/bp/main/pr-2', repo: { full_name: REPO } } })],
        ['a fork', draft(undefined, { head: { sha: 'h', ref: 'mergify/merge-queue/x', repo: { full_name: 'someone/r' } } })],
        ['a deleted head repository', draft(undefined, { head: { sha: 'h', ref: 'mergify/merge-queue/x', repo: null } })],
        ['a merged title of a batch, never seen', draft('merge queue: merged #2 + #3: ✨ feat(x): y')],
        ['a title naming more after it', draft('merge queue: checking #2 on main (634865a) and #9')],
        ['no title', draft(null)],
      ]) {
        assert.equal(mergifyTests(pull, REPO, 1), undefined, why);
      }
    });

    describe("shared-guard.yml's concurrency group (CHECKS_INTERRUPTED, athya_mono #3829)", () => {
      const judgeJob = parseYaml(readFileSync(new URL('../.github/workflows/shared-guard.yml', import.meta.url), 'utf8')).jobs.judge;
      /** The group run `runId` of a pull_request_target event for `pull` in REPO joins, as GitHub evaluates it. */
      const groupOf = (pull, runId) =>
        judgeJob.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
          String(evaluate(expression, { github: { repository: REPO, run_id: String(runId), event: { pull_request: { number: 1, ...pull } } } })),
        );

      test('no run on a draft of Mergify’s cancels or replaces another, so the draft keeps every verdict', () => {
        assert.equal(judgeJob.concurrency['cancel-in-progress'], true);
        // #3829: Mergify and blacksmith-sh edited the draft's body 19 times in five minutes, each edit a run.
        const groups = new Set(Array.from({ length: 19 }, (_, run) => groupOf(draft(), 1000 + run)));
        assert.equal(groups.size, 19);
        assert.ok([...groups].every((group) => group.startsWith('niyam-guard-1-')));
      });

      test('an ordinary pull request keeps one group, its newer run cancelling the older', () => {
        const human = { title: '✨ feat(x): y', user: { login: 'AthyaBot', type: 'User' }, head: { sha: 'h', ref: 'claude/x', repo: { full_name: REPO } } };
        assert.equal(groupOf(human, 1), 'niyam-guard-1-pull');
        assert.equal(groupOf(human, 2), 'niyam-guard-1-pull');
      });

      test('it knows a draft as mergifyTests does: each condition failing alone keeps the one group', () => {
        for (const [why, pull] of [
          ['another login', draft(undefined, { user: { login: 'AthyaBot', type: 'User' } })],
          ['a user named like the bot', draft(undefined, { user: { login: 'mergify[bot]', type: 'User' } })],
          ['another branch', draft(undefined, { head: { sha: 'h', ref: 'mergify/bp/main/pr-2', repo: { full_name: REPO } } })],
          ['a fork', draft(undefined, { head: { sha: 'h', ref: 'mergify/merge-queue/x', repo: { full_name: 'someone/r' } } })],
          ['a deleted head repository', draft(undefined, { head: { sha: 'h', ref: 'mergify/merge-queue/x', repo: null } })],
        ]) {
          assert.equal(mergifyTests(pull, REPO, 1), undefined, why);
          assert.equal(groupOf(pull, 1), groupOf(pull, 2), why);
        }
        assert.deepEqual(mergifyTests(draft(), REPO, 1), [2]);
        assert.notEqual(groupOf(draft(), 1), groupOf(draft(), 2));
      });

      test('a draft of Mergify’s whose title is in no form mergifyTests reads still never cancels: Mergify drops the pull request it tests all the same', () => {
        for (const title of ['merge queue: merged #2 + #3: ✨ feat(x): y', null]) {
          assert.equal(mergifyTests(draft(title), REPO, 1), undefined, String(title));
          assert.notEqual(groupOf(draft(title), 1), groupOf(draft(title), 2), String(title));
        }
      });
    });

    test('a guard file the tested pull request’s approved slice names passes', async () => {
      const files = [modified('.githooks/pre-push')];
      const gh = github({ files, body: githooks, pull: draft(), over: tested(2, 'Slice: #10') });
      assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
      assert.ok(gh.calls.includes(`/repos/${REPO}/pulls/2`));
    });

    test('a merged draft, retitled after it closes, is judged as the pull request it merged, as it was while checking (#532)', async () => {
      const files = [modified('.githooks/pre-push')];
      const merged = draft('merge queue: merged #2: ✨ feat(x): y', { state: 'closed', draft: true });
      assert.deepEqual(await judge(github({ files, body: githooks, pull: merged, over: tested(2, 'Slice: #10') }), REPO, 1, OWNERS, []), []);
      // athya_mono#3839: judged as itself, it named no slice and was refused.
      const refusals = await judge(github({ files, body: githooks, pull: merged, over: tested(2, 'no slice here') }), REPO, 1, OWNERS, []);
      assert.equal(refusals.length, 1);
      assert.match(refusals[0].message, /^This is Mergify's merge-queue draft testing #2, and none of them passes this\. As #2: /);
    });

    test('one no tested pull request passes is refused, saying so', async () => {
      const files = [modified('.githooks/pre-push')];
      const [refusal, ...rest] = await judge(github({ files, body: githooks, pull: draft(), over: tested(2, 'no slice') }), REPO, 1, OWNERS, []);
      assert.equal(refusal.file, '.githooks/pre-push');
      assert.match(refusal.message, /^This is Mergify's merge-queue draft testing #2, and none of them passes this\. As #2: This pull request changes a guard file, \.githooks\/pre-push, and names no slice\./);
      assert.deepEqual(rest, []);
      // A file the slice does not name is refused, even one only the draft changes.
      const more = [modified('.githooks/pre-push'), modified('.husky/pre-commit')];
      const refusals = await judge(github({ files: more, body: githooks, pull: draft(), over: tested(2, 'Slice: #10') }), REPO, 1, OWNERS, []);
      assert.deepEqual(refusals.map((one) => one.file), ['.husky/pre-commit']);
    });

    test('a stacked draft passes a file when any pull request it tests passes it', async () => {
      const files = [modified('.githooks/pre-push'), modified('.husky/pre-commit')];
      const pull = draft('merge queue: checking #2 on main (0aa2f20), stacked on #3');
      const over = { ...tested(2, 'Slice: #10'), ...tested(3, 'no slice') };
      const gh = github({ files, body: githooks, pull, over });
      const refusals = await judge(gh, REPO, 1, OWNERS, []);
      // .githooks/ passes as #2, though #3 names no slice; .husky/ passes as neither.
      assert.deepEqual(refusals.map((one) => one.file), ['.husky/pre-commit']);
      // The draft's diff is read once, however many pull requests it tests.
      assert.equal(gh.calls.filter((call) => call.startsWith(`/repos/${REPO}/pulls/1/files`)).length, 1);
      assert.match(refusals[0].message, /^This is Mergify's merge-queue draft testing #2, #3, and none of them passes this\. As #2: /);
    });

    test('an onboard draft passes as the onboard it tests', async () => {
      const patch = '@@ -1 +1 @@\n-    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.16\n+    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.17';
      const files = [modified('.github/workflows/niyam.yml', patch)];
      const contents = { '.github/workflows/niyam.yml@h': WORKFLOW([['niyam']]), '.github/workflows/niyam.yml@m': WORKFLOW([['niyam']]) };
      const tag = {
        [`/repos/${NIYAM}/git/ref/tags/v0.6.17`]: { object: { type: 'commit', sha: 'd'.repeat(40) } },
        [`/repos/${NIYAM}/compare/main...${'d'.repeat(40)}`]: { status: 'behind' },
      };
      const onboard = tested(2, 'no slice', '🔧 chore(niyam): onboard at v0.6.17', { files });
      assert.deepEqual(await judge(github({ files, contents, body: 'none', pull: draft(), over: { ...tag, ...onboard } }), REPO, 1, OWNERS, []), []);
      // The draft's own title is no onboard's, so as itself it is refused, as #3822 was.
      assert.equal((await judge(github({ files, contents, body: 'none', pull: draft('merge queue: checking it'), over: { ...tag, ...onboard } }), REPO, 1, OWNERS, [])).length, 1);
    });

    describe('batched with another pull request, an exemption covers its own pull request’s files alone (#736)', () => {
      const pin = (from, to) => `@@ -1 +1 @@\n-    uses: veda-hq/niyam/.github/workflows/checks.yml@v${from}\n+    uses: veda-hq/niyam/.github/workflows/checks.yml@v${to}`;
      const onboarded = modified('.github/workflows/niyam.yml', pin('0.6.16', '0.6.17'));
      const build = modified('.github/workflows/build.yml');
      // One job, named after no check main requires, in every workflow, so only the guard-file rule judges them.
      const contents = Object.fromEntries(['niyam', 'build', 'other', 'deps'].flatMap((name) => [`.github/workflows/${name}.yml@h`, `.github/workflows/${name}.yml@m`].map((key) => [key, WORKFLOW([['lint']])])));
      const tag = {
        [`/repos/${NIYAM}/git/ref/tags/v0.6.17`]: { object: { type: 'commit', sha: 'd'.repeat(40) } },
        [`/repos/${NIYAM}/compare/main...${'d'.repeat(40)}`]: { status: 'behind' },
      };
      const batch = draft('merge queue: checking #2 + #3 together on main (7514101)');
      /** The draft of `files`, testing #2, the onboard of `own`, batched with #3, whose body is `body`. */
      const judged = async (files, { own = [onboarded], body = 'no slice', guards = 'none', two = {} } = {}) => {
        const onboard = tested(2, 'no slice', '🔧 chore(niyam): onboard at v0.6.17', { files: own });
        const gh = github({ files, contents, body: guards, pull: batch, over: { ...tag, ...onboard, ...tested(3, body), ...two } });
        return { gh, refusals: await judge(gh, REPO, 1, OWNERS, []) };
      };

      test('athya_mono#4307: the onboard’s pin files pass as the onboard; the other’s file is judged', async () => {
        const { gh, refusals } = await judged([onboarded, build]);
        assert.deepEqual(refusals.map((one) => one.file), ['.github/workflows/build.yml']);
        assert.match(refusals[0].message, /^This is Mergify's merge-queue draft testing #2, #3, and none of them passes this\. As #2: This pull request changes a guard file, \.github\/workflows\/build\.yml, and names no slice\./);
        // The onboard's own diff is read, and only for the pull request that could be exempt.
        assert.ok(gh.calls.some((call) => call.startsWith(`/repos/${REPO}/pulls/2/files`)));
        assert.ok(!gh.calls.some((call) => call.startsWith(`/repos/${REPO}/pulls/3/files`)));
        // With #3's slice naming its file, the batch passes whole.
        assert.deepEqual((await judged([onboarded, build], { body: 'Slice: #10', guards: '**Guards:** `.github/workflows/build.yml`' })).refusals, []);
      });

      test('Dependabot’s sha moves pass as Dependabot’s; the other’s file is judged', async () => {
        const deps = modified('.github/workflows/deps.yml', `@@ -1 +1 @@\n-      - uses: actions/checkout@${SHA_A} # v7.0.0\n+      - uses: actions/checkout@${SHA_B} # v7.0.1`);
        const dependabot = tested(2, 'no slice', 'build(deps): bump actions/checkout', { files: [deps], user: { login: 'dependabot[bot]', type: 'Bot' } });
        assert.deepEqual((await judged([deps, build], { two: dependabot })).refusals.map((one) => one.file), ['.github/workflows/build.yml']);
        assert.deepEqual((await judged([deps, build], { two: dependabot, body: 'Slice: #10', guards: '**Guards:** `.github/workflows/build.yml`' })).refusals, []);
        // Not Dependabot's, the same moves are judged.
        const someone = tested(2, 'no slice', 'build(deps): bump actions/checkout', { files: [deps] });
        assert.deepEqual((await judged([deps], { two: someone })).refusals.map((one) => one.file), ['.github/workflows/deps.yml']);
      });

      test('a file the onboard changes otherwise in the draft, or does not change, is judged', async () => {
        // The other pull request moves the same pin in a file of its own.
        const other = modified('.github/workflows/other.yml', onboarded.patch);
        assert.deepEqual((await judged([onboarded, other])).refusals.map((one) => one.file), ['.github/workflows/other.yml']);
        // The other pull request changes the onboard's file too.
        const both = modified('.github/workflows/niyam.yml', `${onboarded.patch}\n@@ -9 +9 @@\n-a\n+b`);
        assert.deepEqual((await judged([both])).refusals.map((one) => one.file), ['.github/workflows/niyam.yml']);
        // The draft renames a guard file onto it, with the same lines.
        const renamed = { ...onboarded, status: 'renamed', previous_filename: '.githooks/pre-push' };
        assert.deepEqual((await judged([renamed])).refusals.map((one) => one.file).sort(),['.githooks/pre-push', '.github/workflows/niyam.yml']);
      });

      test('the onboard’s own diff decides: one that is no onboard change, or that GitHub lists short, exempts nothing', async () => {
        // The onboard itself changes a file beyond its pins, though not one the draft shares.
        assert.deepEqual((await judged([onboarded], { own: [onboarded, build] })).refusals.map((one) => one.file), ['.github/workflows/niyam.yml']);
        // GitHub lists fewer of its files than it changed.
        const short = { [`/repos/${REPO}/pulls/2`]: { number: 2, title: '🔧 chore(niyam): onboard at v0.6.17', body: 'no slice', user: { login: 'AthyaBot', type: 'User' }, changed_files: 2 } };
        assert.deepEqual((await judged([onboarded], { two: short })).refusals.map((one) => one.file), ['.github/workflows/niyam.yml']);
        // Listed whole, the same diff passes.
        assert.deepEqual((await judged([onboarded])).refusals, []);
        // The same lines under another hunk header, as a batch on a newer base shows them, are the same change.
        const shifted = modified('.github/workflows/niyam.yml', onboarded.patch.replace('@@ -1 +1 @@', '@@ -31 +31 @@'));
        assert.deepEqual((await judged([shifted])).refusals, []);
        // A tested pull request with any other title exempts nothing, whatever its diff.
        const ordinary = tested(2, 'no slice', '✨ feat(x): y', { files: [onboarded] });
        assert.deepEqual((await judged([onboarded], { two: ordinary })).refusals.map((one) => one.file), ['.github/workflows/niyam.yml']);
      });
    });

    test('a draft not of Mergify’s, or with work rules off, is judged as itself', async () => {
      const files = [modified('.githooks/pre-push')];
      const over = tested(2, 'Slice: #10');
      // As itself it names slice #10 nowhere, so the approved slice does not count.
      const [refusal] = await judge(github({ files, body: githooks, pull: draft(undefined, { user: { login: 'AthyaBot', type: 'User' } }), over }), REPO, 1, OWNERS, []);
      assert.match(refusal.message, /^This pull request changes a guard file, \.githooks\/pre-push, and names no slice\./);
      const gh = github({ files, body: githooks, pull: draft(), over });
      const unjudged = [];
      assert.deepEqual(await judge(gh, REPO, 1, OWNERS, [], 'main', unjudged), []);
      assert.deepEqual(unjudged, [{ path: '.githooks/pre-push', why: 'changes a guard file' }]);
      assert.ok(!gh.calls.includes(`/repos/${REPO}/pulls/2`));
    });

    test('a tested pull request GitHub cannot give fails closed', async () => {
      await assert.rejects(judge(github({ files: [modified('.githooks/pre-push')], pull: draft() }), REPO, 1, OWNERS, []), /GitHub did not answer \/repos\/o\/r\/pulls\/2 \(HTTP 404: Not Found\)/);
    });

    test('a batch draft passes a file as any pull request it tests (#524)', async () => {
      const files = [modified('.githooks/pre-push')];
      const pull = draft('merge queue: checking #2 + #3 together on main (7514101)');
      const over = { ...tested(2, 'no slice'), ...tested(3, 'Slice: #10') };
      assert.deepEqual(await judge(github({ files, body: githooks, pull, over }), REPO, 1, OWNERS, []), []);
    });

    test('knows Mergify as PR identity does: both import scripts/merge-queue.mjs (#524)', () => {
      const identity = readFileSync(new URL('../src/identity.ts', import.meta.url), 'utf8');
      const guard = readFileSync(new URL('./guard.mjs', import.meta.url), 'utf8');
      assert.match(identity, /^import \{[^}]*\bmergifyTests\b[^}]*\} from '\.\.\/scripts\/merge-queue\.mjs';$/m);
      assert.match(guard, /^import \{ mergifyTests \} from '\.\/merge-queue\.mjs';$/m);
      assert.ok(!/MERGE_QUEUE_(BOT|BRANCH|TITLE) =/.test(identity + guard));
    });
  });

  test('package.json counts for its scripts alone', async () => {
    const pkg = (scripts) => JSON.stringify({ version: scripts ? '2' : '1', scripts: scripts ?? { check: 'pnpm test' } });
    const files = [modified('package.json')];
    assert.deepEqual(await judge(github({ files, contents: { 'package.json@m': pkg(), 'package.json@h': pkg(undefined).replace('"1"', '"3"') } }), REPO, 1, OWNERS, []), []);
    const [refusal] = await judge(github({ files, contents: { 'package.json@m': pkg(), 'package.json@h': pkg({ check: 'true' }) } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /changes the scripts of package\.json, a guard file/);
    // Not JSON, or removed, changes them too.
    assert.equal((await judge(github({ files, contents: { 'package.json@m': pkg(), 'package.json@h': '{' } }), REPO, 1, OWNERS, [])).length, 1);
    assert.equal((await judge(github({ files: [{ ...files[0], status: 'removed' }], contents: { 'package.json@m': pkg() } }), REPO, 1, OWNERS, [])).length, 1);
  });

  test('a file GitHub cannot give fails closed', async () => {
    await assert.rejects(judge(github({ files: [modified('package.json')], contents: {}, over: { [`/repos/${REPO}/compare/b...h`]: { status: 500, json: { message: 'oops' } } } }), REPO, 1, OWNERS, []), /GitHub did not answer \/repos\/o\/r\/compare\/b\.\.\.h \(HTTP 500: oops\)/);
    const gh = github({ files: [modified('package.json')] });
    const get = gh.get;
    gh.get = async (path, options) => (path.includes('/contents/') ? { status: 403, text: '' } : get(path, options));
    await assert.rejects(judge(gh, REPO, 1, OWNERS, []), /did not answer package\.json at h \(HTTP 403\)/);
    await assert.rejects(judge(github({ over: { [`/repos/${REPO}/pulls/1/files`]: { a: 1 } } }), REPO, 1, OWNERS, []), /did not answer a list/);
  });

  test('a renamed guard file counts under both names', async () => {
    const refusals = await judge(github({ files: [{ filename: 'docs/x.sh', previous_filename: '.githooks/pre-push', status: 'renamed', patch: '' }] }), REPO, 1, OWNERS, []);
    assert.deepEqual(refusals.map((refusal) => refusal.file), ['.githooks/pre-push']);
  });

  test('test files: deleted, fewer tests, skips, renamed away or unreadable need naming', async () => {
    const one = async (file, body = 'none') => judge(github({ files: [file], body }), REPO, 1, OWNERS, []);
    assert.match((await one({ filename: 'src/a.test.ts', status: 'removed' }))[0].message, /deletes a test file, src\/a\.test\.ts/);
    assert.match((await one(modified('src/a.test.ts', "@@ -1 +0,0 @@\n-test('a', () => {})")))[0].message, /fewer test\( or it\( calls than main/);
    assert.match((await one(modified('src/a.test.ts', "@@ -1 +1 @@\n-test('a', () => {})\n+test.only('a', () => {})")))[0].message, /adds \.skip, \.only or todo/);
    assert.match((await one({ filename: 'src/a.ts', previous_filename: 'src/a.test.ts', status: 'renamed', patch: '' }))[0].message, /deletes a test file, src\/a\.test\.ts/);
    assert.match((await one({ filename: 'src/a.test.ts', status: 'modified' }))[0].message, /whose diff GitHub does not show/);
    assert.deepEqual(await one(modified('src/a.test.ts', "@@ -1 +1,2 @@\n-test('a', () => {})\n+test('a', () => {\n+})")), []);
    assert.deepEqual(await one({ filename: 'src/b.test.ts', status: 'added', patch: "@@ -0,0 +1 @@\n+test('b', () => {})" }), []);
    // Named, it passes.
    assert.deepEqual(await one({ filename: 'src/a.test.ts', status: 'removed' }, '**Guards:** `src/a.test.ts`'), []);
  });

  test('a file list GitHub truncates fails closed', async () => {
    const [refusal] = await judge(github({ files: [modified('README.md')], pull: { changed_files: 3001 } }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /GitHub listed 1 of this pull request's 3001 changed files/);
  });

  test('Dependabot moving uses: shas passes unnamed; anything more does not', async () => {
    const patch = `@@ -1 +1 @@\n-      - uses: actions/checkout@${SHA_A} # v7.0.0\n+      - uses: actions/checkout@${SHA_B} # v7.0.1`;
    const files = [modified('.github/workflows/release.yml', patch)];
    const contents = { '.github/workflows/release.yml@h': WORKFLOW([['a']]), '.github/workflows/release.yml@m': WORKFLOW([['a']]) };
    assert.deepEqual(await judge(github({ files, contents, body: 'none', pull: { user: { login: 'dependabot[bot]' } } }), REPO, 1, OWNERS, []), []);
    assert.equal((await judge(github({ files, contents, body: 'none' }), REPO, 1, OWNERS, [])).length, 1);
    const more = [...files, modified('.githooks/pre-push')];
    assert.equal((await judge(github({ files: more, contents, body: 'none', pull: { user: { login: 'dependabot[bot]' } } }), REPO, 1, OWNERS, [])).length, 2);
  });

  test("a guard path of the repository's own needs naming", async () => {
    const [refusal] = await judge(github({ files: [modified('scripts/guard.mjs')] }), REPO, 1, OWNERS, ['scripts/*.mjs']);
    assert.match(refusal.message, /changes a guard file, scripts\/guard\.mjs/);
    assert.deepEqual(await judge(github({ files: [modified('scripts/guard.mjs')] }), REPO, 1, OWNERS, []), []);
  });

  test('onboard moving niyam to a newer release on main passes unnamed', async () => {
    const patch = '@@ -1 +1 @@\n-    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.16\n+    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.17';
    const files = [modified('.github/workflows/niyam.yml', patch)];
    const contents = { '.github/workflows/niyam.yml@h': WORKFLOW([['niyam']]), '.github/workflows/niyam.yml@m': WORKFLOW([['niyam']]) };
    const pull = { title: '🔧 chore(niyam): onboard at v0.6.17' };
    const TAG = 'c'.repeat(40);
    const COMMIT = 'd'.repeat(40);
    // The tag is niyam's, on niyam's main, whichever repository onboarded.
    const tagged = (status, ref = { object: { type: 'tag', sha: TAG } }) => ({
      [`/repos/${NIYAM}/git/ref/tags/v0.6.17`]: ref,
      [`/repos/${NIYAM}/git/tags/${TAG}`]: { object: { type: 'commit', sha: COMMIT } },
      [`/repos/${NIYAM}/compare/main...${COMMIT}`]: { status },
    });
    assert.deepEqual(await judge(github({ files, contents, body: 'none', pull, over: tagged('behind') }), REPO, 1, OWNERS, []), []);
    assert.deepEqual(await judge(github({ files, contents, body: 'none', pull, over: tagged('identical') }), REPO, 1, OWNERS, []), []);
    // A lightweight tag names its commit itself.
    assert.deepEqual(await judge(github({ files, contents, body: 'none', pull, over: tagged('behind', { object: { type: 'commit', sha: COMMIT } }) }), REPO, 1, OWNERS, []), []);
    // A tag off main, one GitHub cannot find, or an annotated tag it cannot read, is no exemption.
    assert.equal((await judge(github({ files, contents, body: 'none', pull, over: tagged('diverged') }), REPO, 1, OWNERS, [])).length, 1);
    assert.equal((await judge(github({ files, contents, body: 'none', pull }), REPO, 1, OWNERS, [])).length, 1);
    assert.equal((await judge(github({ files, contents, body: 'none', pull, over: { ...tagged('behind'), [`/repos/${NIYAM}/git/tags/${TAG}`]: { status: 404, json: {} } } }), REPO, 1, OWNERS, [])).length, 1);
    // A tag of the onboarded repository's own is no exemption either: the release is niyam's.
    const own = Object.fromEntries(Object.entries(tagged('behind')).map(([path, route]) => [path.replace(NIYAM, REPO), route]));
    assert.equal((await judge(github({ files, contents, body: 'none', pull, over: own }), REPO, 1, OWNERS, [])).length, 1);
    // Nor are sha256 swaps that move no version.
    const swap = [modified('.github/niyam/cloud-setup.sh', `@@ -1 +1 @@\n-x ${'1'.repeat(64)}\n+x ${'2'.repeat(64)}`)];
    assert.equal((await judge(github({ files: swap, body: 'none', pull, over: tagged('behind') }), REPO, 1, OWNERS, [])).length, 1);
    // Nor is a title for another release than the lines move to.
    assert.equal((await judge(github({ files, contents, body: 'none', pull: { title: 'chore(niyam): onboard at v0.6.18' } }), REPO, 1, OWNERS, [])).length, 1);
    // A title with no gitmoji, or with spaces after it, is onboard's; one that opens with other words is not.
    for (const title of ['chore(niyam): onboard at v0.6.17', '🔧  chore(niyam): onboard at v0.6.17']) {
      assert.deepEqual(await judge(github({ files, contents, body: 'none', pull: { title }, over: tagged('behind') }), REPO, 1, OWNERS, []), [], title);
    }
    assert.equal((await judge(github({ files, contents, body: 'none', pull: { title: 'see 🔧 chore(niyam): onboard at v0.6.17' }, over: tagged('behind') }), REPO, 1, OWNERS, [])).length, 1);
    // Releases of any width.
    for (const version of ['10.0.0', '0.16.0']) {
      const wide = [modified('.github/workflows/niyam.yml', `@@ -1 +1 @@\n-    uses: veda-hq/niyam/.github/workflows/checks.yml@v0.6.16\n+    uses: veda-hq/niyam/.github/workflows/checks.yml@v${version}`)];
      const route = { [`/repos/${NIYAM}/git/ref/tags/v${version}`]: { object: { type: 'commit', sha: COMMIT } }, [`/repos/${NIYAM}/compare/main...${COMMIT}`]: { status: 'behind' } };
      assert.deepEqual(await judge(github({ files: wide, contents, body: 'none', pull: { title: `🔧 chore(niyam): onboard at v${version}` }, over: route }), REPO, 1, OWNERS, []), [], version);
    }
  });

  test('a job named after a required check is refused, Guards: or not', async () => {
    const one = async (now, before, status = 'modified') =>
      judge(
        github({
          files: [modified('.github/workflows/ci.yml', '@@ -1 +1 @@\n-a\n+b', { status })],
          contents: { '.github/workflows/ci.yml@h': now, ...(before ? { '.github/workflows/ci.yml@m': before } : {}) },
        }),
        REPO,
        1,
        OWNERS,
      );
    assert.deepEqual(await one(WORKFLOW([['check', 'Typecheck, test, build']]), WORKFLOW([['check', 'Typecheck, test, build']])), []);
    let [refusal] = await one(WORKFLOW([['check', 'Typecheck, test, build'], ['copy', 'Typecheck, test, build']]).replace('copy:', 'copy2:'), WORKFLOW([['other']]));
    assert.match(refusal.message, /adds the job "Typecheck, test, build", which reports "Typecheck, test, build", a check main's ruleset requires/);
    // Guard is no name of niyam's own any more (#494): a job of that name passes unless the ruleset requires it.
    assert.deepEqual(await one(WORKFLOW([['g', 'Guard']]), undefined, 'added'), []);
    const guardRequired = { [`/repos/${REPO}/rules/branches/main`]: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Guard' }] } }] };
    [refusal] = await judge(
      github({ files: [modified('.github/workflows/ci.yml', '@@ -1 +1 @@\n-a\n+b', { status: 'added' })], contents: { '.github/workflows/ci.yml@h': WORKFLOW([['g', 'Guard']]) }, over: guardRequired }),
      REPO,
      1,
      OWNERS,
    );
    assert.match(refusal.message, /reports "Guard", a check main's ruleset requires/);
    [refusal] = await one(WORKFLOW([['niyam']]), WORKFLOW([['other']]));
    assert.match(refusal.message, /reports "niyam \/ Work rules"/);
    // An expression could report any check: the shared Guard's too.
    const expression = await one(WORKFLOW([['x', '"${{ inputs.name }}"']]), WORKFLOW([['other']]));
    assert.deepEqual(expression.map((one) => /whose name is an expression|could report "niyam-guard \/ judge"/.test(one.message)), [true, true]);
    [refusal] = await one('jobs: [', WORKFLOW([['other']]));
    assert.match(refusal.message, /does not parse as a workflow/);
    // A second job of a required name counts as added.
    [refusal] = await one(WORKFLOW([['check', 'Typecheck, test, build'], ['again', 'Typecheck, test, build']]), WORKFLOW([['check', 'Typecheck, test, build']]));
    assert.match(refusal.message, /adds the job "Typecheck, test, build"/);
    // A base that no longer parses keeps no names.
    [refusal] = await one(WORKFLOW([['check', 'Typecheck, test, build']]), 'jobs: [');
    assert.match(refusal.message, /reports "Typecheck, test, build"/);
  });

  test("only the caller as onboard writes it may report the shared Guard's check, Guards: or not", async () => {
    const CALLER = 'name: niyam guard\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  niyam-guard:\n    name: niyam-guard\n    uses: veda-hq/niyam/.github/workflows/shared-guard.yml@v0.8.0\n';
    const one = async (now, before, status = 'modified') =>
      judge(
        github({
          files: [modified('.github/workflows/niyam-guard.yml', '@@ -1 +1 @@\n-a\n+b', { status })],
          contents: { '.github/workflows/niyam-guard.yml@h': now, ...(before ? { '.github/workflows/niyam-guard.yml@m': before } : {}) },
          body: '**Guards:** `.github/workflows/niyam-guard.yml`',
          over: onMain('v0.8.0', 'v0.8.1'),
        }),
        REPO,
        1,
        OWNERS,
      );
    // Added where there was none, as onboard writes it, it passes; so does a move to another release.
    assert.deepEqual(await one(CALLER, undefined, 'added'), []);
    assert.deepEqual(await one(CALLER.replace('v0.8.0', 'v0.8.1'), CALLER), []);
    // A trigger that runs the pull request's own copy, with the job's name unchanged, is refused.
    let [refusal, ...rest] = await one(CALLER.replace('  pull_request_target:', '  pull_request:\n  pull_request_target:'), CALLER);
    assert.equal(rest.length, 0);
    assert.match(refusal.message, /has the job "niyam-guard", which could report "niyam-guard \/ judge", the shared Guard's check, but is not its caller/);
    // So are steps of its own, or a workflow of its own, under the name.
    [refusal] = await one(CALLER.replace(/uses: .*/, "runs-on: ubuntu-latest\n    steps: [{ run: 'true' }]"), CALLER);
    assert.match(refusal.message, /is not its caller/);
    [refusal] = await one(CALLER.replace('veda-hq/niyam/.github/workflows/shared-guard.yml@v0.8.0', './.github/workflows/mine.yml'), CALLER);
    assert.match(refusal.message, /is not its caller/);
    // And a job named after the whole check.
    [refusal] = await one(WORKFLOW([['x', 'niyam-guard / judge']]), WORKFLOW([['other']]));
    assert.match(refusal.message, /has the job "niyam-guard \/ judge"/);
  });

  test("the caller's pin only moves forward to a niyam release on niyam's main, Guards: or not (#512)", async () => {
    const caller = (ref) => `name: niyam guard\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  niyam-guard:\n    name: niyam-guard\n    uses: veda-hq/niyam/.github/workflows/shared-guard.yml@${ref}\n`;
    /** The pull request's caller at `ref`, the default branch's at `held` (none when undefined), the slice naming it. */
    const one = (ref, held, status = 'modified') =>
      judge(
        github({
          files: [modified('.github/workflows/niyam-guard.yml', '@@ -1 +1 @@\n-a\n+b', { status })],
          contents: { '.github/workflows/niyam-guard.yml@h': caller(ref), ...(held ? { '.github/workflows/niyam-guard.yml@main': caller(held) } : {}) },
          body: '**Guards:** `.github/workflows/niyam-guard.yml`',
          over: onMain('v0.7.8', 'v0.8.0', 'v0.10.0', 'v0.8.10', 'v10.0.0'),
        }),
        REPO,
        1,
        OWNERS,
      );
    // Forward to a release on niyam's main, the same release, or a new caller: it passes.
    assert.deepEqual(await one('v0.8.0', 'v0.7.8'), []);
    // Releases of any width, pinned or held.
    assert.deepEqual(await one('v10.0.0', 'v0.8.0'), []);
    assert.deepEqual(await one('v0.8.10', 'v0.8.0'), []);
    assert.match((await one('v0.8.0', 'v10.0.0'))[0]?.message ?? '', /at v0\.8\.0, older than v10\.0\.0, which main's copy pins/);
    assert.match((await one('v0.8.0', 'v0.8.10'))[0]?.message ?? '', /at v0\.8\.0, older than v0\.8\.10, which main's copy pins/);
    // A tag with more around it is no release.
    for (const ref of ['xv0.8.0', 'v0.8.0x']) {
      const refusals = await one(ref, 'v0.7.8');
      assert.ok(refusals.some((refusal) => refusal.message.includes(`at ${ref}, which is not a niyam release tag (vX.Y.Z)`)), JSON.stringify(refusals));
    }
    assert.deepEqual(await one('v0.10.0', 'v0.8.0'), [], 'versions compare as numbers');
    assert.deepEqual(await one('v0.8.0', 'v0.8.0'), []);
    assert.deepEqual(await one('v0.8.0', undefined, 'added'), []);
    // Backwards, a commit sha, or a tag off niyam's main is refused, though the approved slice names the file.
    let [refusal, ...rest] = await one('v0.7.8', 'v0.8.0');
    assert.deepEqual(rest, []);
    assert.equal(refusal.file, '.github/workflows/niyam-guard.yml');
    assert.match(refusal.message, /calls the shared Guard at v0\.7\.8, older than v0\.8\.0, which main's copy pins\. The caller's pin picks which Guard judges every pull request/);
    [refusal] = await one('0'.repeat(40), 'v0.8.0');
    assert.match(refusal.message, /at 0{40}, which is not a niyam release tag \(vX\.Y\.Z\)/);
    [refusal] = await one('v0.9.0', 'v0.8.0');
    assert.match(refusal.message, /at v0\.9\.0, a tag that is not on veda-hq\/niyam's main/);
    // A default branch copy pinned at no release holds nothing back.
    assert.deepEqual(await one('v0.8.0', 'main'), []);
    // Two callers at one release read its tag once.
    const gh = github({
      files: ['a', 'b'].map((name) => modified(`.github/workflows/${name}.yml`)),
      contents: { '.github/workflows/a.yml@h': caller('v0.8.0'), '.github/workflows/b.yml@h': caller('v0.8.0').replace(/niyam-guard/g, 'other-guard') },
      body: '**Guards:** `.github/workflows/`',
      over: onMain('v0.8.0'),
    });
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
    assert.equal(gh.calls.filter((call) => call === `/repos/${NIYAM}/git/ref/tags/v0.8.0`).length, 1);
  });

  test('pinsIn reads the refs a workflow calls the shared Guard at', () => {
    assert.deepEqual(pinsIn('on: push\njobs:\n  a:\n    uses: veda-hq/niyam/.github/workflows/shared-guard.yml@v1.2.3\n  b:\n    uses: ./x.yml\n  c:\n    runs-on: x\n'), ['v1.2.3']);
    assert.deepEqual(pinsIn('not: [yaml'), []);
    assert.deepEqual(pinsIn(undefined), []);
    assert.deepEqual(pinsIn('on: push\njobs:\n  a: null\n'), []);
  });

  test('a workflow change when the ruleset cannot be read fails closed', async () => {
    const files = [modified('.github/workflows/ci.yml')];
    const contents = ciContents();
    await assert.rejects(judge(github({ files, contents, over: { [`/repos/${REPO}/rules/branches/main`]: { status: 403, json: { message: 'Resource not accessible' } } } }), REPO, 1, OWNERS, []), /HTTP 403: Resource not accessible/);
    await assert.rejects(judge(github({ files, contents, over: { [`/repos/${REPO}/rules/branches/main`]: { a: 1 } } }), REPO, 1, OWNERS, []), /rules as a list/);
  });

  test('a removed workflow reports nothing', async () => {
    assert.deepEqual(await judge(github({ files: [{ filename: '.github/workflows/ci.yml', status: 'removed' }] }), REPO, 1, OWNERS, []), []);
  });

  test('a workflow is a .yml or .yaml right in .github/workflows/, nowhere else', async () => {
    const job = WORKFLOW([['check', 'Typecheck, test, build']]);
    for (const path of ['docs/.github/workflows/ci.yml', '.github/workflows/ci.yml.txt']) {
      const gh = github({ files: [modified(path)], contents: { [`${path}@h`]: job }, body: '**Guards:** `.github/`' });
      assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), [], path);
    }
  });

  test('asks GitHub for the slice body revisions by the query that names them', async () => {
    const gh = github({ files: [modified('.github/workflows/ci.yml')], contents: ciContents() });
    const posted = [];
    const post = gh.post;
    gh.post = async (path, body) => {
      posted.push([path, body]);
      return post(path, body);
    };
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
    assert.deepEqual(posted, [
      [
        '/graphql',
        {
          query:
            'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { body createdAt lastEditedAt userContentEdits(first: 100) { totalCount nodes { editedAt deletedAt diff } } } } }',
          variables: { owner: 'o', name: 'r', number: 10 },
        },
      ],
    ]);
  });

  test("reads a file's text raw, and names the failing commit by its short sha", async () => {
    const head = 'abcdef0'.padEnd(40, '1');
    const gh = github({ files: [modified('.github/workflows/ci.yml')], pull: { head: { sha: head } } });
    const get = gh.get;
    const raw = [];
    gh.get = async (path, options) => {
      if (!path.includes('/contents/')) return get(path, options);
      raw.push(options?.raw);
      return { status: 500, json: undefined, text: '' };
    };
    await assert.rejects(judge(gh, REPO, 1, OWNERS, []), /^Error: GitHub did not answer \.github\/workflows\/ci\.yml at abcdef0 \(HTTP 500\)$/);
    assert.deepEqual(raw, [true]);
  });

  test("a read GitHub refuses with no message fails closed, saying the status alone", async () => {
    for (const json of [null, {}]) {
      await assert.rejects(judge(github({ over: { [`/repos/${REPO}/pulls/1`]: { status: 500, json } } }), REPO, 1, OWNERS, []), /^Error: GitHub did not answer \/repos\/o\/r\/pulls\/1 \(HTTP 500\)$/);
    }
    // So does an answer that is no JSON.
    await assert.rejects(judge(github({ over: { [`/repos/${REPO}/pulls/1`]: { status: 200, json: undefined } } }), REPO, 1, OWNERS, []), /^Error: GitHub did not answer \/repos\/o\/r\/pulls\/1 \(HTTP 200\)$/);
  });

  test('a list GitHub does not hold fails closed, unless it may be missing', async () => {
    // The slice's own comments are always there.
    await assert.rejects(
      judge(github({ files: [modified('.github/workflows/ci.yml')], contents: ciContents(), over: { [`/repos/${REPO}/issues/10/comments`]: { status: 404, json: { message: 'Not Found' } } } }), REPO, 1, OWNERS, []),
      /GitHub did not answer \/repos\/o\/r\/issues\/10\/comments \(HTTP 404: Not Found\)/,
    );
    // An Approvals issue GitHub cannot find answers nothing.
    const late = { [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }] };
    const [refusal] = await judge(github({ files: [modified('.github/workflows/ci.yml')], contents: ciContents(), over: late }), REPO, 1, OWNERS, [], 'main', undefined, 7);
    assert.match(refusal.message, /has written no unedited Decision: settling it since, on the slice, on Work item #9 or in a batch answer on the Approvals issue, #7/);
  });

  test("an approval by no one GitHub names is no owner's", async () => {
    const over = { [`/repos/${REPO}/issues/9/timeline`]: [{ event: 'labeled', label: { name: 'approved' }, created_at: APPROVED }] };
    const [refusal] = await judge(github({ files: [modified('.github/workflows/ci.yml')], contents: ciContents(), over }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /Work item #9, https:\/\/github\.com\/o\/r\/issues\/9, is not approved by Owner/);
  });

  test('package.json whose text does not parse needs naming where there was none, even when it reads undefined', async () => {
    const files = [{ filename: 'package.json', status: 'added', patch: '@@ -0,0 +1 @@\n+undefined' }];
    const [refusal, ...rest] = await judge(github({ files, contents: { 'package.json@h': 'undefined' }, body: '**Guards:** `.github/`' }), REPO, 1, OWNERS, []);
    assert.deepEqual(rest, []);
    assert.match(refusal.message, /changes the scripts of package\.json, a guard file, package\.json/);
  });
});

describe('reading every page', () => {
  /** `gh` answering `path`'s list `items` a page of 100 at a time, as GitHub does, and 404 for a page past `pages` when given. */
  const paging = (gh, path, items, pages = Infinity) => {
    const get = gh.get;
    gh.get = async (asked, options) => {
      const [bare, query = ''] = asked.split('?');
      if (bare !== path) return get(asked, options);
      gh.calls.push(asked);
      const page = Number(new URLSearchParams(query).get('page'));
      if (page > pages) return { status: 404, json: { message: 'Not Found' } };
      const json = items.slice((page - 1) * 100, page * 100);
      return { status: 200, json, text: JSON.stringify(json) };
    };
    return gh;
  };
  const files = [modified('.github/workflows/ci.yml')];

  test('reads past a full page, and stops at the most it reads', async () => {
    // The approval on the second page of 150 events still counts.
    const events = [...Array.from({ length: 149 }, () => ({ event: 'commented', created_at: '2025-12-01T00:00:00Z' })), { event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: APPROVED }];
    assert.deepEqual(await judge(paging(github({ files, contents: ciContents() }), `/repos/${REPO}/issues/9/timeline`, events), REPO, 1, OWNERS, []), []);
    // 3,000 files are read in 30 pages, and no 31st.
    const many = Array.from({ length: 3000 }, (_, i) => modified(`src/a${i}.ts`));
    const gh = paging(github({ files: many }), `/repos/${REPO}/pulls/1/files`, many);
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
    assert.equal(gh.calls.filter((call) => call.startsWith(`/repos/${REPO}/pulls/1/files?`)).length, 30);
  });

  test('a list that may be missing still fails past its first page', async () => {
    const late = { [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }] };
    const comments = Array.from({ length: 100 }, () => ({ user: { login: 'someone' }, body: 'x', created_at: '2026-01-04T00:00:00Z', updated_at: '2026-01-04T00:00:00Z' }));
    const gh = paging(github({ files, contents: ciContents(), over: late }), `/repos/${REPO}/issues/7/comments`, comments, 1);
    await assert.rejects(judge(gh, REPO, 1, OWNERS, [], 'main', undefined, 7), /GitHub did not answer \/repos\/o\/r\/issues\/7\/comments \(HTTP 404: Not Found\)/);
  });

  test('asks for a page beside the query a list path has', async () => {
    const over = {
      [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }],
      [`/repos/${REPO}/issues/10/comments`]: [{ id: 5, user: { login: 'AthyaBot' }, body: 'Proposal: add #10 (x) to work item #9.', created_at: '2026-01-03T12:00:00Z', updated_at: '2026-01-03T12:00:00Z' }],
      [`/repos/${REPO}/issues/comments/5/reactions`]: [{ user: { login: 'Owner' }, content: '+1', created_at: '2026-01-04T00:00:00Z' }],
    };
    const gh = github({ files, contents: ciContents(), over });
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, [], 'main', undefined, undefined, ['AthyaBot']), []);
    assert.ok(gh.calls.includes(`/repos/${REPO}/issues/comments/5/reactions?content=%2B1&per_page=100&page=1`), gh.calls.join('\n'));
  });
});

describe('judging, at its edges (#632)', () => {
  const files = [modified('.github/workflows/ci.yml')];
  /** The slice joined Work item #9 after its approval, at `joined`, so only an answer since settles it. */
  const late = (joined = '2026-01-03T00:00:00Z') => ({ [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: joined }] });
  const owner = (body, at, extra = {}) => ({ user: { login: 'Owner' }, body, created_at: at, updated_at: at, ...extra });
  const settledBy = async (over, agents = []) => judge(github({ files, contents: ciContents(), over }), REPO, 1, OWNERS, [], 'main', undefined, undefined, agents);

  test("package.json's scripts compare by text where they do not parse", async () => {
    const pkg = [modified('package.json')];
    const [refusal] = await judge(github({ files: pkg, contents: { 'package.json@m': 'not json', 'package.json@h': 'not json either' }, body: 'none' }), REPO, 1, OWNERS, []);
    assert.match(refusal.message, /changes the scripts of package\.json, a guard file, package\.json/);
    assert.deepEqual(await judge(github({ files: pkg, contents: { 'package.json@m': 'not json', 'package.json@h': 'not json' }, body: 'none' }), REPO, 1, OWNERS, []), []);
  });

  test("reads niyam's tag as a commit on niyam's main, and nothing GitHub gives that is not one", async () => {
    const caller = 'name: niyam guard\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  niyam-guard:\n    name: niyam-guard\n    uses: veda-hq/niyam/.github/workflows/shared-guard.yml@v0.8.0\n';
    const pin = (over) =>
      judge(github({ files: [modified('.github/workflows/niyam-guard.yml')], contents: { '.github/workflows/niyam-guard.yml@h': caller }, body: '**Guards:** `.github/workflows/`', over }), REPO, 1, OWNERS, []);
    const TAG = 'c'.repeat(40);
    const COMMIT = 'd'.repeat(40);
    const ref = `/repos/${NIYAM}/git/ref/tags/v0.8.0`;
    const tag = `/repos/${NIYAM}/git/tags/${TAG}`;
    const behind = { [`/repos/${NIYAM}/compare/main...${COMMIT}`]: { status: 'behind' } };
    assert.deepEqual(await pin({ [ref]: { object: { type: 'tag', sha: TAG } }, [tag]: { object: { type: 'commit', sha: COMMIT } }, ...behind }), []);
    for (const [why, over] of [
      ['a ref GitHub refuses', { [ref]: { status: 404, json: { object: { type: 'commit', sha: COMMIT } } }, ...behind }],
      ['a ref of no JSON', { [ref]: { status: 200, json: null }, ...behind }],
      ['an annotated tag GitHub refuses', { [ref]: { object: { type: 'tag', sha: TAG } }, [tag]: { status: 404, json: { object: { type: 'commit', sha: COMMIT } } }, ...behind }],
      ['an annotated tag of no JSON', { [ref]: { object: { type: 'tag', sha: TAG } }, [tag]: { status: 200, json: null }, ...behind }],
      ['a commit of no sha', { [ref]: { object: { type: 'commit' } }, ...behind }],
      ['a sha with more before it', { [ref]: { object: { type: 'commit', sha: `x${COMMIT}` } }, [`/repos/${NIYAM}/compare/main...x${COMMIT}`]: { status: 'behind' } }],
      ['a sha with more after it', { [ref]: { object: { type: 'commit', sha: `${COMMIT}x` } }, [`/repos/${NIYAM}/compare/main...${COMMIT}x`]: { status: 'behind' } }],
      ['a compare GitHub refuses', { [ref]: { object: { type: 'commit', sha: COMMIT } }, [`/repos/${NIYAM}/compare/main...${COMMIT}`]: { status: 404, json: { status: 'behind' } } }],
      ['a compare of no JSON', { [ref]: { object: { type: 'commit', sha: COMMIT } }, [`/repos/${NIYAM}/compare/main...${COMMIT}`]: { status: 200, json: null } }],
    ]) {
      const refusals = await pin(over);
      assert.ok(refusals.some((refusal) => refusal.message.includes("a tag that is not on veda-hq/niyam's main")), `${why}: ${JSON.stringify(refusals)}`);
    }
  });

  test("another repository's settings name its Approvals issue only where its default branch is a name, and that do not parse name none", async () => {
    const PLANS = 'other-org/plans';
    const there = (repository, contents = {}) => {
      const over = {
        [`/repos/${REPO}/issues/10/parent`]: undefined,
        [`/repos/${PLANS}`]: repository,
        [`/repos/${PLANS}/issues/10/parent`]: { number: 9 },
        [`/repos/${PLANS}/issues/9/timeline`]: [{ event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: APPROVED }],
        [`/repos/${PLANS}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-01T00:00:00Z' }],
        [`/repos/${PLANS}/issues/10/comments`]: [],
      };
      return github({ files, pull: { body: `Slice: ${PLANS}#10` }, contents: { ...ciContents(), ...contents }, over });
    };
    for (const repository of [{ default_branch: '' }, { default_branch: 7 }, {}]) {
      const gh = there(repository);
      assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), [], JSON.stringify(repository));
      assert.ok(!gh.calls.some((call) => call.startsWith(`/repos/${PLANS}/contents/`)), JSON.stringify(gh.calls));
    }
    const unparsed = there({ default_branch: 'trunk' }, { '.github/niyam.json@trunk': '{' });
    assert.deepEqual(await judge(unparsed, REPO, 1, OWNERS, []), []);
    assert.ok(!unparsed.calls.some((call) => /\/issues\/\d+\/comments/.test(call) && !call.includes('/issues/10/')), 'no Approvals issue read');
  });

  test('names every owner in its refusals', async () => {
    const [refusal] = await judge(github({ files: [modified('.githooks/pre-push')] }), REPO, 1, ['Owner', 'Second'], []);
    assert.match(refusal.message, /as it stood when Work item #9 got the approved label \(2026-01-02T00:00:00Z\), Owner or Second's latest answer/);
    const [unapproved] = await judge(github({ files: [modified('.githooks/pre-push')], over: { [`/repos/${REPO}/issues/9/timeline`]: [] } }), REPO, 1, ['Owner', 'Second'], []);
    assert.match(unapproved.message, /is not approved by Owner or Second, so slice #10's/);
  });

  test("a slice joins at the last time it was added, whatever order GitHub lists them in", async () => {
    const timeline = [
      { event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' },
      { event: 'parent_issue_added', created_at: '2026-01-01T00:00:00Z' },
    ];
    const [refusal] = await settledBy({ [`/repos/${REPO}/issues/10/timeline`]: timeline });
    assert.match(refusal?.message ?? '', /joined Work item #9, https:\/\/github\.com\/o\/r\/issues\/9, after its approval/);
  });

  test("holds a caller's pin back to the newest release the default branch's copy pins, whatever order its jobs are in", async () => {
    const job = (id, ref) => `  ${id}:\n    name: ${id}\n    uses: veda-hq/niyam/.github/workflows/shared-guard.yml@${ref}\n`;
    const caller = (...refs) => `name: niyam guard\non:\n  pull_request_target:\n    branches: [main]\njobs:\n${refs.map((ref, i) => job(`niyam-guard${i ? `-${i}` : ''}`, ref)).join('')}`;
    const gh = github({
      files: [modified('.github/workflows/niyam-guard.yml')],
      contents: { '.github/workflows/niyam-guard.yml@h': caller('v0.8.5'), '.github/workflows/niyam-guard.yml@main': caller('v0.9.0', 'v0.8.0') },
      body: '**Guards:** `.github/workflows/`',
      over: onMain('v0.8.5'),
    });
    const refusals = await judge(gh, REPO, 1, OWNERS, []);
    assert.ok(refusals.some((refusal) => refusal.message.includes("at v0.8.5, older than v0.9.0, which main's copy pins")), JSON.stringify(refusals));
  });

  test('a stacked draft passes each file some pull request it tests passes, though none passes them all', async () => {
    const draft = { title: 'merge queue: checking #2 on main (634865a), stacked on #3', body: 'x', user: { login: 'mergify[bot]', type: 'Bot' }, head: { sha: 'h', ref: 'mergify/merge-queue/1', repo: { full_name: REPO } } };
    const over = {
      [`/repos/${REPO}/pulls/2`]: { title: '✨ feat(x): y', body: 'Slice: #10', user: { login: 'AthyaBot', type: 'User' } },
      [`/repos/${REPO}/pulls/3`]: { title: '✨ feat(x): z', body: 'Slice: #11', user: { login: 'AthyaBot', type: 'User' } },
      [`/repos/${REPO}/issues/11/parent`]: { number: 9 },
      [`/repos/${REPO}/issues/11/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-01T00:00:00Z' }],
      [`/repos/${REPO}/issues/11/comments`]: [],
    };
    const gh = github({ files: [modified('.githooks/pre-push'), modified('.husky/pre-commit')], pull: draft, over });
    const post = gh.post;
    // Slice #10 names the git hooks alone, slice #11 the husky ones alone.
    const bodies = { 10: '**Guards:** `.githooks/`', 11: '**Guards:** `.husky/`' };
    gh.post = async (path, body) => {
      const answer = await post(path, body);
      return { ...answer, json: { data: { repository: { issue: { ...answer.json.data.repository.issue, body: bodies[body.variables.number] } } } } };
    };
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
  });

  test("takes the Work item's last approved label alone, past events of other labels or none", async () => {
    const approved = { event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: APPROVED };
    const later = '2026-01-02T12:00:00Z';
    for (const after of [
      { event: 'labeled', label: { name: 'bug' }, actor: { login: 'someone' }, created_at: later },
      { event: 'unlabeled', label: { name: 'bug' }, actor: { login: 'someone' }, created_at: later },
      { event: 'milestoned', label: { name: 'approved' }, actor: { login: 'someone' }, created_at: later },
      { event: 'labeled', actor: { login: 'someone' }, created_at: later },
    ]) {
      assert.deepEqual(await settledBy({ [`/repos/${REPO}/issues/9/timeline`]: [approved, after] }), [], JSON.stringify(after));
    }
  });

  test('a slice joins when it is added, not at its other events, and joining as it is approved is joining before', async () => {
    const timeline = [
      { event: 'parent_issue_added', created_at: '2026-01-01T00:00:00Z' },
      { event: 'commented', created_at: '2026-01-05T00:00:00Z' },
    ];
    assert.deepEqual(await settledBy({ [`/repos/${REPO}/issues/10/timeline`]: timeline }), []);
    assert.deepEqual(await settledBy(late(APPROVED)), []);
  });

  test("counts a Decision after the slice joined, opening its first line, spaces before it or not, and nothing else", async () => {
    const joined = '2026-01-03T00:00:00Z';
    const comments = (body, at) => ({ ...late(joined), [`/repos/${REPO}/issues/10/comments`]: [owner(body, at)] });
    assert.deepEqual(await settledBy(comments('  Decision: approve', '2026-01-04T00:00:00Z')), []);
    for (const [body, at] of [
      ['Decision: approve', joined],
      ['I see no Decision: yet', '2026-01-04T00:00:00Z'],
      [null, '2026-01-04T00:00:00Z'],
    ]) {
      assert.match((await settledBy(comments(body, at)))[0]?.message ?? '', /has written no unedited Decision: settling it since/, String(body));
    }
    // On the Work item, only its comments count.
    const event = { event: 'cross-referenced', body: 'Decision: approve #10', user: { login: 'Owner' }, created_at: '2026-01-04T00:00:00Z', updated_at: '2026-01-04T00:00:00Z' };
    const timeline = [{ event: 'labeled', label: { name: 'approved' }, actor: { login: 'owner' }, created_at: APPROVED }, event];
    assert.match((await settledBy({ ...late(joined), [`/repos/${REPO}/issues/9/timeline`]: timeline }))[0]?.message ?? '', /has written no unedited Decision/);
  });

  test('reads no Approvals issue where the settings name none', async () => {
    const gh = github({ files, contents: ciContents(), over: late() });
    await judge(gh, REPO, 1, OWNERS, []);
    assert.ok(!gh.calls.some((call) => call.includes('/issues/undefined')), gh.calls.join('\n'));
  });

  test('settles a slice by the latest of two answers given at one moment, as it lists them', async () => {
    const at = '2026-01-04T00:00:00Z';
    const over = { ...late(), [`/repos/${REPO}/issues/10/comments`]: [owner('Decision: approve', at)], [`/repos/${REPO}/issues/7/comments`]: [owner('Decision: approve #10', at)] };
    const [refusal] = await judge(github({ files: [modified('.githooks/pre-push')], over }), REPO, 1, OWNERS, [], 'main', undefined, 7);
    // The batch answer is listed after the slice's own comments.
    assert.match(refusal.message, /as it stood when Owner's batch answer on the Approvals issue, #7, settled slice #10 \(2026-01-04T00:00:00Z\)/);
  });

  test("reads an agent's proposals past comments of no user or no proposal, and their 👍 past reactions of no user", async () => {
    const proposed = '2026-01-03T12:00:00Z';
    const proposal = { id: 5, user: { login: 'AthyaBot' }, body: 'Proposal: add #10 (x) to work item #9.', created_at: proposed, updated_at: proposed };
    const over = (reactions, extra = {}) => ({
      ...late(),
      [`/repos/${REPO}/issues/10/comments`]: [{ id: 3, user: null, body: 'x', created_at: proposed, updated_at: proposed }, { id: 4, user: { login: 'AthyaBot' }, body: 'no proposal', created_at: proposed, updated_at: proposed }, { ...proposal, ...extra }],
      [`/repos/${REPO}/issues/comments/5/reactions`]: reactions,
    });
    const thumb = (at, user = { login: 'Owner' }) => ({ user, content: '+1', created_at: at });
    // A 👍 at the proposal's own moment counts; one at the moment the slice joined, or of no user, does not.
    assert.deepEqual(await settledBy(over([thumb(proposed)]), ['AthyaBot']), []);
    for (const reactions of [[thumb('2026-01-03T00:00:00Z')], [thumb('2026-01-04T00:00:00Z', null)]]) {
      assert.match((await settledBy(over(reactions), ['AthyaBot']))[0]?.message ?? '', /nor reacted 👍 to an agent's proposal for it/, JSON.stringify(reactions));
    }
    // On an edited proposal, a 👍 after the edit counts, and one at the edit's moment does not.
    const edited = '2026-01-04T00:00:00Z';
    assert.deepEqual(await settledBy(over([thumb('2026-01-05T00:00:00Z')], { updated_at: edited }), ['AthyaBot']), []);
    assert.match((await settledBy(over([thumb(edited)], { updated_at: edited }), ['AthyaBot']))[0]?.message ?? '', /nor reacted 👍/);
  });

  test("asks the owner for a 👍 on the proposal the agent will post, where there is none yet, and for a Decision where no agent is named", async () => {
    const [none] = await settledBy(late(), ['AthyaBot']);
    assert.match(none.message, /have Owner react 👍 to a `Proposal:` for slice #10 that the agent posts on https:\/\/github\.com\/o\/r\/issues\/10, or write a `Decision:` there/);
    const [no] = await judge(github({ files: [modified('.githooks/pre-push')], over: late() }), REPO, 1, OWNERS, []);
    assert.match(no.message, /have Owner write a `Decision:` on slice #10, https:\/\/github\.com\/o\/r\/issues\/10\b/);
    assert.ok(!no.message.includes('Proposal:'), no.message);
  });

  test("judges a Mergify draft's slice body through GitHub's GraphQL API, as the pull request it tests", async () => {
    const draft = { title: 'merge queue: checking #2 on main (634865a)', body: 'x', user: { login: 'mergify[bot]', type: 'Bot' }, head: { sha: 'h', ref: 'mergify/merge-queue/1', repo: { full_name: REPO } } };
    const over = { [`/repos/${REPO}/pulls/2`]: { title: '✨ feat(x): y', body: 'Slice: #10', user: { login: 'AthyaBot', type: 'User' } } };
    assert.deepEqual(await judge(github({ files: [modified('.githooks/pre-push')], pull: draft, body: '**Guards:** `.githooks/`', over }), REPO, 1, OWNERS, []), []);
  });

  test("exempts Dependabot's sha moves only where every file is modified with a diff GitHub shows, and reads a pull request of no user", async () => {
    const move = `@@ -1 +1 @@\n-      - uses: actions/checkout@${SHA_A} # v7.0.0\n+      - uses: actions/checkout@${SHA_B} # v7.0.1`;
    const bot = { user: { login: 'dependabot[bot]' } };
    assert.deepEqual(await judge(github({ files: [modified('.github/workflows/ci.yml', move)], contents: ciContents(), pull: bot, body: 'none' }), REPO, 1, OWNERS, []), []);
    for (const [why, extra] of [
      ['added', [{ filename: '.github/workflows/new.yml', status: 'added', patch: move }]],
      ['with no diff shown', [{ filename: '.github/workflows/other.yml', status: 'modified' }]],
    ]) {
      const refusals = await judge(github({ files: [modified('.github/workflows/ci.yml', move), ...extra], contents: ciContents(), pull: bot, body: 'none' }), REPO, 1, OWNERS, []);
      assert.ok(refusals.some((refusal) => refusal.file === '.github/workflows/ci.yml'), `${why}: ${JSON.stringify(refusals)}`);
    }
    assert.equal((await judge(github({ files: [modified('.githooks/pre-push')], pull: { user: null }, body: 'none' }), REPO, 1, OWNERS, [])).length, 1);
  });

  test('exempts onboard only where every file moves to its release or changes nothing else', async () => {
    const mover = (path) => modified(path, '@@ -1 +1 @@\n-x 0.6.16\n+x 0.6.17');
    const COMMIT = 'd'.repeat(40);
    const over = { [`/repos/${NIYAM}/git/ref/tags/v0.6.17`]: { object: { type: 'commit', sha: COMMIT } }, [`/repos/${NIYAM}/compare/main...${COMMIT}`]: { status: 'behind' } };
    const pull = { title: '🔧 chore(niyam): onboard at v0.6.17' };
    const swap = modified('.github/niyam/cloud-setup.sh', `@@ -1 +1 @@\n-x ${'1'.repeat(64)}\n+x ${'2'.repeat(64)}`);
    assert.deepEqual(await judge(github({ files: [mover('.github/niyam.json'), swap], body: 'none', pull, over }), REPO, 1, OWNERS, []), []);
    const more = [mover('.github/niyam.json'), mover('.github/niyam/cloud-setup.sh'), modified('.githooks/pre-push')];
    assert.ok((await judge(github({ files: more, body: 'none', pull, over }), REPO, 1, OWNERS, [])).length > 0);
    const added = [mover('.github/niyam.json'), mover('.github/niyam/cloud-setup.sh'), { filename: '.githooks/new', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }];
    assert.ok((await judge(github({ files: added, body: 'none', pull, over }), REPO, 1, OWNERS, [])).length > 0);
  });

  test("reads the ruleset's required checks once, from its required-checks rules alone, whatever they hold", async () => {
    const two = ['a', 'b'].map((name) => modified(`.github/workflows/${name}.yml`));
    const contents = Object.fromEntries(['a', 'b'].flatMap((name) => [[`.github/workflows/${name}.yml@h`, WORKFLOW([[name]])], [`.github/workflows/${name}.yml@m`, WORKFLOW([[name]])]]));
    const gh = github({ files: two, contents, body: '**Guards:** `.github/workflows/`' });
    assert.deepEqual(await judge(gh, REPO, 1, OWNERS, []), []);
    assert.equal(gh.calls.filter((call) => call.startsWith(`/repos/${REPO}/rules/branches/`)).length, 1);
    const added = [{ filename: '.github/workflows/new.yml', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }];
    for (const rules of [
      [{ type: 'pull_request', parameters: { required_status_checks: [{ context: 'Lint' }] } }],
      [{ type: 'required_status_checks' }],
      [{ type: 'required_status_checks', parameters: {} }],
    ]) {
      const one = github({ files: added, contents: { '.github/workflows/new.yml@h': WORKFLOW([['lint', 'Lint']]) }, body: '**Guards:** `.github/workflows/`', over: { [`/repos/${REPO}/rules/branches/main`]: rules } });
      assert.deepEqual(await judge(one, REPO, 1, OWNERS, []), [], JSON.stringify(rules));
    }
  });

  test("names a file by its new path alone where it has no old one, a folder of the repository's own included", async () => {
    assert.deepEqual(await judge(github({ files: [modified('src/a.ts')] }), REPO, 1, OWNERS, ['lint/']), []);
    assert.equal((await judge(github({ files: [modified('lint/a.ts')] }), REPO, 1, OWNERS, ['lint/'])).length, 1);
  });

  test('reads package.json at the head only where the pull request leaves it there', async () => {
    for (const file of [{ filename: 'package.json', status: 'removed' }, { filename: 'other.json', previous_filename: 'package.json', status: 'renamed' }]) {
      const gh = github({ files: [file], contents: { 'package.json@m': '{"scripts":{}}' }, body: '**Guards:** `package.json`' });
      await judge(gh, REPO, 1, OWNERS, []);
      assert.ok(!gh.calls.some((call) => call.includes('/contents/package.json?ref=h')), `${file.status}: ${gh.calls.join('\n')}`);
    }
  });

  test('reads a workflow at the merge base only where it was one there, and at the default branch only where it pins the Guard', async () => {
    const job = WORKFLOW([['check', 'Typecheck, test, build']]);
    const added = github({ files: [{ filename: '.github/workflows/new.yml', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }], contents: { '.github/workflows/new.yml@h': WORKFLOW([['other']]) }, body: '**Guards:** `.github/`' });
    assert.deepEqual(await judge(added, REPO, 1, OWNERS, []), []);
    assert.ok(!added.calls.some((call) => call.includes('ref=m') || call.includes('ref=main')), added.calls.join('\n'));
    // Renamed from a file that was no workflow, every job it has is added.
    const renamed = github({ files: [{ filename: '.github/workflows/ci.yml', previous_filename: 'docs/ci.yml', status: 'renamed', patch: '@@ -1 +1 @@\n-a\n+b' }], contents: { '.github/workflows/ci.yml@h': job, 'docs/ci.yml@m': job }, body: '**Guards:** `.github/`' });
    const [refusal] = await judge(renamed, REPO, 1, OWNERS, []);
    assert.match(refusal?.message ?? '', /adds the job "Typecheck, test, build"/);
    // A workflow GitHub does not have at the head does not parse.
    const [missing] = await judge(github({ files: [modified('.github/workflows/gone.yml')], body: '**Guards:** `.github/`' }), REPO, 1, OWNERS, []);
    assert.match(missing?.message ?? '', /gone\.yml does not parse as a workflow/);
  });

  test("refuses where GitHub's GraphQL API gives no slice body, whatever it answers", async () => {
    for (const answer of [{ status: 500, json: { data: { repository: { issue: { body: '**Guards:** `.github/`', createdAt: '2026-01-01T00:00:00Z', lastEditedAt: null, userContentEdits: { totalCount: 0, nodes: [] } } } } } }, { status: 200, json: null }, { status: 200, json: {} }, { status: 200, json: { data: {} } }]) {
      const [refusal] = await judge(github({ files, contents: ciContents(), over: { '/graphql': answer } }), REPO, 1, OWNERS, []);
      assert.match(refusal?.message ?? '', new RegExp(`GitHub's GraphQL API did not give slice #10's body revisions \\(HTTP ${answer.status}\\)`), JSON.stringify(answer));
    }
  });
});

describe('main, at its edges (#632)', () => {
  const output = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(['log', line]), error: (line) => lines.push(['error', line]) };
  };
  const env = { REPO, PR: '1', GH_TOKEN: 'x', GITHUB_EVENT_NAME: 'pull_request_target' };
  const settings = { '.github/niyam.json@main': JSON.stringify({ owner: 'Owner' }) };

  test('takes a repository name of any width, and nothing around it', async () => {
    for (const repo of ['ab/cd', 'o.x/r-y_z']) {
      const out = output();
      const gh = github({ files: [modified('src/a.ts')], contents: settings });
      const get = gh.get;
      gh.get = (path, options) => get(path.replace(`/repos/${repo}`, `/repos/${REPO}`), options);
      assert.equal(await main({ ...env, REPO: repo }, out, gh), 0, `${repo}: ${JSON.stringify(out.lines)}`);
    }
    for (const repo of ['x y/z', 'o/r x']) {
      const out = output();
      assert.equal(await main({ ...env, REPO: repo }, out, github()), 2, repo);
    }
  });

  test('needs no token where it is given its GitHub', async () => {
    const out = output();
    assert.equal(await main({ ...env, GH_TOKEN: undefined }, out, github({ files: [modified('src/a.ts')], contents: settings })), 0, JSON.stringify(out.lines));
  });

  test("names the event it was run by, or that none was given", async () => {
    for (const [event, said] of [
      ['push', 'push'],
      [undefined, 'not given'],
    ]) {
      const out = output();
      assert.equal(await main({ ...env, GITHUB_EVENT_NAME: event }, out, github()), 1);
      assert.deepEqual(out.lines, [
        [
          'error',
          `::error::Guard runs only on pull_request_target, so that GitHub runs its caller from the default branch, never the pull request; this run's event is ${said}. Call it from a workflow run by pull_request_target alone, as niyam onboard writes it.`,
        ],
      ]);
    }
  });

  test("asks GitHub's API at the address Actions gives, else GitHub's own, with the token", async (t) => {
    for (const [url, api] of [
      [undefined, 'https://api.github.com'],
      ['', 'https://api.github.com'],
      ['https://ghe.example/api/v3', 'https://ghe.example/api/v3'],
    ]) {
      const asked = [];
      const fetched = t.mock.method(globalThis, 'fetch', async (address, init) => {
        asked.push([address, init.headers.authorization]);
        return { status: 404, text: async () => '{"message":"Not Found"}' };
      });
      const out = output();
      assert.equal(await main({ ...env, GITHUB_API_URL: url }, out), 1);
      assert.deepEqual(asked, [[`${api}/repos/${REPO}`, 'Bearer x']], String(url));
      fetched.mock.restore();
    }
  });

  test('says GitHub named no default branch where it named none, or an empty one', async () => {
    for (const repository of [{}, { default_branch: '' }, { default_branch: 7 }]) {
      const out = output();
      assert.equal(await main(env, out, github({ contents: settings, over: { [`/repos/${REPO}`]: repository } })), 1);
      assert.deepEqual(out.lines, [['error', '::error::Guard could not judge this pull request: GitHub named no default branch for o/r. Run Guard again once GitHub answers.']], JSON.stringify(repository));
    }
  });

  test('entry exits with main’s code run as the file, and does nothing imported', async () => {
    const url = new URL('./guard.mjs', import.meta.url).href;
    const exits = [];
    await entry(['node', fileURLToPath(url)], url, async () => 3, (code) => exits.push(code));
    assert.deepEqual(exits, [3]);
    const never = () => assert.fail('nothing runs on import');
    await entry(['node', '/repo/scripts/other.mjs'], url, never, never);
    await entry(['node'], url, never, never);
  });
});

/** ci.yml at the merge base and the head, with the same required job. */
function ciContents() {
  const ci = WORKFLOW([['check', 'Typecheck, test, build']]);
  return { '.github/workflows/ci.yml@h': ci, '.github/workflows/ci.yml@m': ci };
}

describe('main', () => {
  const output = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(['log', line]), error: (line) => lines.push(['error', line]) };
  };
  const env = { REPO, PR: '1', GH_TOKEN: 'x', GITHUB_EVENT_NAME: 'pull_request_target' };
  /** main's settings, read through the API at the default branch's tip. */
  const settings = (json = { owner: 'Owner', agent: 'AthyaBot' }) => ({ '.github/niyam.json@main': JSON.stringify(json) });

  test('passes, refuses, fails closed and checks its usage', async () => {
    let out = output();
    assert.equal(await main(env, out, github({ files: [modified('src/a.ts')], contents: settings() })), 0);
    assert.match(out.lines[0][1], /^Guard: /);

    out = output();
    assert.equal(await main(env, out, github({ files: [modified('.githooks/pre-push')], contents: settings() })), 1);
    assert.match(out.lines[0][1], /^::error file=\.githooks\/pre-push::This pull request changes a guard file/);

    out = output();
    assert.equal(await main(env, out, github({ files: [modified('README.md')], pull: { changed_files: 9 }, contents: settings() })), 1);
    assert.match(out.lines[0][1], /^::error::GitHub listed 1/);

    out = output();
    assert.equal(await main(env, out, github({ contents: settings(), over: { [`/repos/${REPO}/pulls/1`]: { status: 404, json: { message: 'Not Found' } } } })), 1);
    assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: GitHub did not answer \/repos\/o\/r\/pulls\/1 \(HTTP 404: Not Found\)/);

    for (const bad of [{ ...env, REPO: undefined }, { ...env, REPO: 'a b' }, { ...env, PR: 'x' }, { ...env, PR: '0' }, { ...env, GH_TOKEN: undefined }]) {
      out = output();
      assert.equal(await main(bad, out, undefined), 2);
      assert.match(out.lines[0][1], /^usage:/);
    }
  });

  test("reads the owners and the repository's own guard paths from the default branch's settings", async () => {
    let out = output();
    const files = [modified('scripts/guard.mjs')];
    assert.equal(await main(env, out, github({ files, contents: settings({ owner: 'Owner', agent: 'AthyaBot', guard: ['scripts/*.mjs'] }) })), 1);
    assert.match(out.lines[0][1], /^::error file=scripts\/guard\.mjs::This pull request changes a guard file/);

    // No settings, settings naming no owner, or a guard list that is not one, fail closed.
    for (const contents of [{}, settings({ agent: 'AthyaBot' }), settings({ owner: 'Owner', guard: 'scripts/' }), { '.github/niyam.json@main': '{' }]) {
      out = output();
      assert.equal(await main(env, out, github({ files, contents })), 1);
      assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: /);
    }
    out = output();
    await main(env, out, github({ files, contents: {} }));
    assert.match(out.lines[0][1], /main has no \.github\/niyam\.json; run niyam onboard/);

    // No default branch named fails closed too.
    for (const repository of [{}, { default_branch: '' }, { status: 404, json: { message: 'Not Found' } }]) {
      out = output();
      assert.equal(await main(env, out, github({ files, contents: settings(), over: { [`/repos/${REPO}`]: repository } })), 1);
      assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: /);
    }
  });

  test("a default branch other than main: its settings and its ruleset", async () => {
    const out = output();
    const files = [{ filename: '.github/workflows/new.yml', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }];
    const contents = {
      '.github/niyam.json@release/1': JSON.stringify({ owner: 'Owner', agent: 'AthyaBot' }),
      '.github/workflows/new.yml@h': WORKFLOW([['lint', 'Lint']]),
    };
    const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Lint' }] } }];
    const gh = github({ files, body: '**Guards:** `.github/workflows/new.yml`', contents, over: { [`/repos/${REPO}`]: { default_branch: 'release/1' }, [`/repos/${REPO}/rules/branches/release/1`]: rules } });
    assert.equal(await main(env, out, gh), 1);
    assert.match(out.lines[0][1], /reports "Lint", a check release\/1's ruleset requires/);
    assert.ok(!gh.calls.some((path) => path.includes('ref=main') || path.endsWith('/rules/branches/main')));
  });

  test('judges no slice where the settings turn work rules off, and still refuses what no slice passes (#485)', async () => {
    const off = settings({ owner: 'Owner', agent: 'AthyaBot', features: ['identity', 'pr-identity'] });
    let out = output();
    const gh = github({ files: [modified('.githooks/pre-push'), modified('package.json')], contents: { ...off, 'package.json@m': '{"scripts":{"a":"x"}}', 'package.json@h': '{"scripts":{"a":"y"}}' } });
    assert.equal(await main(env, out, gh), 0);
    assert.deepEqual(out.lines, [
      ['log', 'Guard: this pull request changes a guard file, .githooks/pre-push; .github/niyam.json turns work rules off, so no slice is asked to name it.'],
      ['log', 'Guard: this pull request changes the scripts of package.json, a guard file, package.json; .github/niyam.json turns work rules off, so no slice is asked to name it.'],
      ['log', 'Guard: work rules are off here, so only the refusals no slice can pass were judged, and none applies.'],
    ]);
    assert.ok(!gh.calls.some((path) => path.includes('/issues/') || path === '/graphql'), 'no slice or approval read');

    // A job added under a required check's name is still refused.
    out = output();
    const files = [{ filename: '.github/workflows/new.yml', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }];
    const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Lint' }] } }];
    assert.equal(await main(env, out, github({ files, contents: { ...off, '.github/workflows/new.yml@h': WORKFLOW([['lint', 'Lint']]) }, over: { [`/repos/${REPO}/rules/branches/main`]: rules } })), 1);
    assert.match(out.lines[0][1], /reports "Lint", a check main's ruleset requires/);
    assert.equal(out.lines.length, 1, 'the guard-file change is no refusal of its own');

    // Work rules on, listed with spaces, or every feature on with none listed: the slice is judged as before.
    for (const json of [{ owner: 'Owner', features: ['identity', ' work-rules '] }, { owner: 'Owner' }]) {
      out = output();
      assert.equal(await main(env, out, github({ files: [modified('.githooks/pre-push')], contents: settings(json) })), 1, JSON.stringify(json));
      assert.match(out.lines[0][1], /\*\*Guards:\*\* section, as it stood when .*, does not name it/);
    }
    // A features value Guard cannot read fails closed.
    for (const features of ['work-rules', [1]]) {
      out = output();
      assert.equal(await main(env, out, github({ files: [modified('.githooks/pre-push')], contents: settings({ owner: 'Owner', features }) })), 1);
      assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: \.github\/niyam\.json's "features" must be a list of feature names/);
    }
    // So does a name niyam does not know: a typo must not turn the slice check off.
    for (const features of [['identity', 'work-rule'], ['constructor']]) {
      out = output();
      assert.equal(await main(env, out, github({ files: [modified('.githooks/pre-push')], contents: settings({ owner: 'Owner', features }) })), 1, JSON.stringify(features));
      assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: \.github\/niyam\.json lists unknown feature "(work-rule|constructor)"; the features are identity, pr-identity/);
    }
    // The older name design is still a feature, and turns work rules off.
    out = output();
    assert.equal(await main(env, out, github({ files: [modified('.githooks/pre-push')], contents: settings({ owner: 'Owner', features: ['identity', 'design'] }) })), 0);
  });

  test("reads the settings' Approvals issue for a slice added after approval, and fails closed on a bad one (#501)", async () => {
    const over = {
      [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }],
      [`/repos/${REPO}/issues/7/comments`]: [{ user: { login: 'Owner' }, body: 'Decision: approve #10', created_at: '2026-01-04T00:00:00Z', updated_at: '2026-01-04T00:00:00Z' }],
    };
    const files = [modified('.github/workflows/ci.yml')];
    let out = output();
    assert.equal(await main(env, out, github({ files, contents: { ...ciContents(), ...settings({ owner: 'Owner', approvals: 7 }) }, over })), 0, JSON.stringify(out.lines));
    out = output();
    assert.equal(await main(env, out, github({ files, contents: { ...ciContents(), ...settings({ owner: 'Owner' }) }, over })), 1);
    assert.match(out.lines[0][1], /has written no unedited Decision: settling it since\./);
    out = output();
    assert.equal(await main(env, out, github({ files, contents: { ...ciContents(), ...settings({ owner: 'Owner', approvals: '7' }) }, over })), 1);
    assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: \.github\/niyam\.json's "approvals" must be the number/);
  });

  test("reads the settings' agents for the owner's 👍 on a proposal, and fails closed on a bad one (#515)", async () => {
    const over = {
      [`/repos/${REPO}/issues/10/timeline`]: [{ event: 'parent_issue_added', created_at: '2026-01-03T00:00:00Z' }],
      [`/repos/${REPO}/issues/10/comments`]: [{ id: 5, user: { login: 'AthyaBot' }, body: 'Proposal: add #10 (x) to work item #9.', created_at: '2026-01-03T12:00:00Z', updated_at: '2026-01-03T12:00:00Z' }],
      [`/repos/${REPO}/issues/comments/5/reactions`]: [{ user: { login: 'Owner' }, content: '+1', created_at: '2026-01-04T00:00:00Z' }],
    };
    const files = [modified('.github/workflows/ci.yml')];
    let out = output();
    assert.equal(await main(env, out, github({ files, contents: { ...ciContents(), ...settings({ owner: 'Owner', agent: 'AthyaBot' }) }, over })), 0, JSON.stringify(out.lines));
    out = output();
    assert.equal(await main(env, out, github({ files, contents: { ...ciContents(), ...settings({ owner: 'Owner', agent: ['Other'] }) }, over })), 1);
    assert.match(out.lines[0][1], /nor reacted 👍 to an agent's proposal for it/);
    out = output();
    assert.equal(await main(env, out, github({ files, contents: { ...ciContents(), ...settings({ owner: 'Owner', agent: 7 }) }, over })), 1);
    assert.match(out.lines[0][1], /^::error::Guard could not judge this pull request: \.github\/niyam\.json's "agent" must be the agent account's login/);
  });

  test('knows the features src/features.ts lists, and its renamed ones (#485)', () => {
    const source = readFileSync(new URL('../src/features.ts', import.meta.url), 'utf8');
    const listed = /export const FEATURES = \[([^\]]*)\] as const;/.exec(source);
    assert.ok(listed, 'src/features.ts lists FEATURES');
    assert.deepEqual(FEATURES, [...listed[1].matchAll(/'([^']+)'/g)].map((match) => match[1]));
    const renamed = /const RENAMED = new Map<string, Feature>\(\[(.*)\]\);/.exec(source);
    assert.ok(renamed, 'src/features.ts lists RENAMED');
    assert.deepEqual(RENAMED_FEATURES, [...renamed[1].matchAll(/\['([^']+)', '[^']+'\]/g)].map((match) => match[1]));
  });

  test('refuses any event but pull_request_target', async () => {
    for (const event of ['pull_request', 'push', undefined]) {
      const out = output();
      const gh = github({ files: [modified('src/a.ts')], contents: settings() });
      assert.equal(await main({ ...env, GITHUB_EVENT_NAME: event }, out, gh), 1);
      assert.match(out.lines[0][1], /^::error::Guard runs only on pull_request_target/);
      assert.deepEqual(gh.calls, []);
    }
  });

  test('client calls GitHub with the token, as JSON or raw', async () => {
    const seen = [];
    const doFetch = async (url, init) => {
      seen.push({ url, init });
      return { status: 200, text: async () => (url.endsWith('raw') ? 'plain text' : '{"a":1}') };
    };
    const gh = client('tok', 'https://api.example', doFetch);
    assert.deepEqual(await gh.get('/x'), { status: 200, json: { a: 1 }, text: '{"a":1}' });
    assert.deepEqual(await gh.get('/raw', { raw: true }), { status: 200, json: undefined, text: 'plain text' });
    await gh.post('/graphql', { query: 'q' });
    assert.equal(seen[0].url, 'https://api.example/x');
    assert.equal(seen[0].init.headers.authorization, 'Bearer tok');
    assert.equal(seen[1].init.headers.accept, 'application/vnd.github.raw');
    assert.equal(seen[2].init.method, 'POST');
    assert.equal(seen[2].init.body, '{"query":"q"}');
    assert.equal(seen[2].init.headers['content-type'], 'application/json');
    assert.equal(client('t').get.length, 2);
    // Every request to the letter, at GitHub's own API when none is given.
    const asked = [];
    const plain = client('tok', undefined, async (url, init) => {
      asked.push([url, init]);
      return { status: 200, text: async () => 'null' };
    });
    await plain.get('/x');
    await plain.get('/y', { raw: true });
    await plain.post('/z', { q: 1 });
    const headers = { authorization: 'Bearer tok', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'niyam-guard' };
    assert.deepEqual(asked, [
      ['https://api.github.com/x', { method: 'GET', headers }],
      ['https://api.github.com/y', { method: 'GET', headers: { ...headers, accept: 'application/vnd.github.raw' } }],
      ['https://api.github.com/z', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"q":1}' }],
    ]);
  });
});
