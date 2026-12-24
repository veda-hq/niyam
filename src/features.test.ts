import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { decisionsWeekly } from './decisions.ts';
import { prDesign } from './design.ts';
import { AGENT, FakeSys, ROOT, capture } from './fake.test.ts';
import { DEFAULT_SCHEDULE, FEATURES, FIGMA_FILE_KEY, GUARD_FEATURE, NEEDS_ISSUE_TYPES, PERSONAL_REPO, featuresIn, isOn, isPersonal, needsWorkflow, notAdoptedLine, offLine, parseFeatures, renamedLines, scheduleIn } from './features.ts';
import { prIdentity } from './identity.ts';
import { reviewsDue } from './reviews.ts';
import { prePush, prWorkRules, propose } from './work.ts';

const SETTINGS = `${ROOT}/.github/niyam.json`;

describe('features', () => {
  it('keeps every feature on for settings that list none', () => {
    assert.deepEqual(featuresIn({ owner: 'o', agent: 'a' }), [...FEATURES]);
  });

  it('reads a list, always with identity, in a fixed order', () => {
    assert.deepEqual(featuresIn({ features: ['review', 'board'] }), ['identity', 'board', 'review']);
    assert.deepEqual(parseFeatures(''), ['identity']);
  });

  it("names the Guard's feature as the one scripts/guard.mjs reads", () => {
    const source = readFileSync(new URL('../scripts/guard.mjs', import.meta.url), 'utf8');
    const read = /export function workRulesIn\(text\) \{[\s\S]*?return features\.some\(\(one\) => one\.trim\(\) === '([^']+)'\);\n\}/.exec(source);
    assert.equal(read?.[1], GUARD_FEATURE);
  });

  it('needs the workflow for every feature but identity', () => {
    assert.equal(needsWorkflow(['identity']), false);
    for (const feature of FEATURES.filter((one) => one !== 'identity')) assert.equal(needsWorkflow(['identity', feature]), true, feature);
  });

  it('refuses features that are not a list of names', () => {
    assert.throws(() => featuresIn({ features: 'board' }), /"features" must be a list of feature names/);
    assert.throws(() => featuresIn({ features: [1] }), /"features" must be a list of feature names/);
    assert.throws(() => featuresIn({ features: ['boards'] }), /unknown feature "boards"/);
    assert.throws(() => featuresIn({ features: ['board,review'] }), /unknown feature "board,review"/);
    assert.deepEqual(featuresIn({ features: [] }), ['identity']);
  });

  it('reads design, the older name of figma, and says so', () => {
    assert.deepEqual(featuresIn({ features: [' design ', 'board'] }), ['identity', 'board', 'figma']);
    assert.deepEqual(renamedLines({ features: ['design', 'figma'] }), ['.github/niyam.json lists "design", which is now named "figma"; run niyam onboard to rename it']);
    assert.deepEqual(renamedLines({ features: ['figma', 2] }), []);
    assert.deepEqual(renamedLines({}), []);
    assert.deepEqual(renamedLines({ features: ['constructor'] }), []);
    assert.throws(() => featuresIn({ features: ['constructor'] }), /unknown feature "constructor"/);
    assert.throws(() => parseFeatures('design'), /unknown feature design/);
  });

  it('reads the decisions schedule, Mondays 06:17 UTC by default', () => {
    assert.equal(scheduleIn({ owner: 'o', agent: 'a' }), DEFAULT_SCHEDULE);
    assert.equal(DEFAULT_SCHEDULE, '17 6 * * 1');
    assert.equal(scheduleIn(null), DEFAULT_SCHEDULE);
    assert.equal(scheduleIn({ schedule: '  30 7 * * 3 ' }), '30 7 * * 3');
    assert.equal(scheduleIn({ schedule: '0  9\t*  *  1-5' }), '0 9 * * 1-5');
    assert.throws(() => scheduleIn({ schedule: '41  * * * *' }), /"schedule" may not be 41 \* \* \* \*, the hourly needs-owner sweep's cron/);
    for (const cron of ['*/15 * * * *', '0,30 8-18/2 1 jan-jun MON', '59 23 31 12 6', '0 0 1-15/3 DEC sun-sat', '5 4 * * 0']) {
      assert.equal(scheduleIn({ schedule: cron }), cron);
    }
  });

  it('refuses a schedule that is not a five-field cron', () => {
    for (const schedule of [
      '',
      '17 6 * *',
      '17 6 * * 1 2026',
      '60 6 * * 1',
      '17 24 * * 1',
      '17 6 0 * 1',
      '17 6 * 13 1',
      '17 6 * * 7',
      '17 6 * * MO',
      '17 6 * * 5-1',
      '17 6 * * 1-',
      '*/0 * * * *',
      '1-2-3 * * * *',
      '17 6 * * ,1',
      '@weekly',
      7,
      ['17 6 * * 1'],
    ]) {
      assert.throws(() => scheduleIn({ schedule }), /"schedule" must be a five-field cron, such as "17 6 \* \* 1" \(Mondays, 06:17 UTC\)/, JSON.stringify(schedule));
    }
  });

  it('reads whether a feature is on from the settings file', () => {
    const sys = new FakeSys();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity'] }));
    assert.equal(isOn(sys, ROOT, 'identity'), true);
    assert.equal(isOn(sys, ROOT, 'board'), false);
    assert.equal(offLine('pr-design', 'figma'), 'pr-design: figma is off in .github/niyam.json; nothing to check');
  });

  const ALL = 'identity, pr-identity, board, work-rules, figma, decisions, review';

  it('reads a typed list with spaces around its names, and names every unknown one', () => {
    assert.deepEqual(parseFeatures(' review , board'), ['identity', 'board', 'review']);
    assert.deepEqual(parseFeatures('board'), ['identity', 'board']);
    assert.throws(() => parseFeatures('board,x, y'), { message: `unknown feature x, y; the features are ${ALL}` });
  });

  it('reads listed names with spaces around them, settings of null as none, and names every unknown one', () => {
    assert.deepEqual(featuresIn({ features: [' board '] }), ['identity', 'board']);
    assert.deepEqual(featuresIn(null), [...FEATURES]);
    assert.throws(() => featuresIn({ features: ['x', 'board', 'y'] }), { message: `.github/niyam.json: unknown feature "x", "y"; the features are ${ALL}` });
  });

  it('says what an older name with spaces around it is now, and nothing for settings of null', () => {
    assert.deepEqual(renamedLines({ features: [' design '] }, 'niyam.json'), ['niyam.json lists "design", which is now named "figma"; run niyam onboard to rename it']);
    assert.deepEqual(renamedLines(null), []);
  });

  it('names the features that need issue types', () => {
    assert.deepEqual(NEEDS_ISSUE_TYPES, ['work-rules', 'figma', 'decisions']);
  });

  it('takes a Figma file key of letters and digits alone', () => {
    assert.deepEqual(
      ['abc123', 'Ab', 'x', '', 'ab-1', '-ab', 'ab-', 'a/b'].map((key) => FIGMA_FILE_KEY.test(key)),
      [true, true, true, false, false, false, false, false],
    );
  });

  it('reads every month and day by name, a month name in a range with a number, and a step of 1', () => {
    for (const cron of [
      '0 0 * JAN,FEB,MAR,APR,MAY,JUN,JUL,AUG,SEP,OCT,NOV,DEC SUN,MON,TUE,WED,THU,FRI,SAT',
      '0 0 * 2-FEB *',
      '0 0 * * 1-1',
      '*/1 * * * *',
    ]) {
      assert.equal(scheduleIn({ schedule: cron }), cron);
    }
    assert.throws(() => scheduleIn({ schedule: '0 0 * 3-FEB *' }), /"schedule" must be a five-field cron/);
  });

  it('refuses a number JavaScript reads but cron does not', () => {
    for (const minute of ['0x1', '1e1', '1x', 'x1']) {
      assert.throws(() => scheduleIn({ schedule: `${minute} * * * *` }), /"schedule" must be a five-field cron/, minute);
    }
  });
});

describe('pull request checks on a base not adopted yet', () => {
  for (const [command, check] of [
    ['pr-identity', prIdentity],
    ['pr-work-rules', prWorkRules],
    ['pr-design', prDesign],
  ] as const) {
    it(`${command} passes, saying the base has no settings, and asks GitHub nothing`, async () => {
      const sys = new FakeSys();
      sys.files.delete(SETTINGS);
      sys.files.set('/tmp/event.json', JSON.stringify({ action: 'opened', pull_request: { number: 7, body: 'Slice: #1', user: { login: AGENT }, base: { sha: 'b' }, head: { ref: 'w', repo: null } } }));
      sys.env = { GITHUB_EVENT_PATH: '/tmp/event.json', GITHUB_ACTOR: AGENT, GITHUB_REPOSITORY: 'example-org/example-app', GH_TOKEN: 'ghs_run', FIGMA_TOKEN: 'figd' };
      const { io, out } = capture();
      assert.equal(await check(sys, io), 0);
      assert.deepEqual(out, [`${command}: the base branch has no .github/niyam.json, so the repo is not adopted on its base yet; nothing to check`]);
      assert.deepEqual(sys.requests, []);
    });
  }

  it('says nothing once the base has settings, and counts no file before niyam as them (P-57)', () => {
    const sys = new FakeSys();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT }));
    assert.equal(notAdoptedLine(sys, ROOT, 'pr-identity'), undefined);
    const older = new FakeSys();
    older.files.delete(SETTINGS);
    older.files.set(`${ROOT}/.github/process-rules.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT }));
    assert.match(notAdoptedLine(older, ROOT, 'pr-identity') ?? '', /has no \.github\/niyam\.json/);
  });
});

describe('checks of features that are off', () => {
  /** A client with identity alone on, in Actions or in an agent session. */
  function identityOnly(): FakeSys {
    const sys = new FakeSys();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity'] }));
    sys.files.set('/tmp/event.json', JSON.stringify({ action: 'opened', pull_request: { number: 7, body: 'Slice: #1', user: { login: AGENT }, base: { sha: 'b' }, head: { ref: 'w', repo: null } } }));
    sys.env = {
      GITHUB_EVENT_PATH: '/tmp/event.json',
      GITHUB_ACTOR: AGENT,
      GITHUB_REPOSITORY: 'example-org/example-app',
      GH_TOKEN: 'ghs_run',
      FIGMA_TOKEN: 'figd',
      NIYAM_AGENT: AGENT,
    };
    return sys;
  }

  for (const [command, check, line] of [
    ['pr-identity', prIdentity, 'pr-identity: pr-identity is off in .github/niyam.json; nothing to check'],
    ['pr-work-rules', prWorkRules, 'pr-work-rules: work-rules is off in .github/niyam.json; nothing to check'],
    ['pr-design', prDesign, 'pr-design: figma is off in .github/niyam.json; nothing to check'],
    ['decisions-weekly', decisionsWeekly, 'decisions-weekly: decisions is off in .github/niyam.json; nothing to check'],
  ] as const) {
    it(`${command} passes, saying so, and asks GitHub nothing`, async () => {
      const sys = identityOnly();
      const { io, out } = capture();
      assert.equal(await check(sys, io), 0);
      assert.deepEqual(out, [line]);
      assert.deepEqual(sys.requests, []);
    });
  }

  it('reviews-due lists nothing', async () => {
    const sys = identityOnly();
    const { io, out, err } = capture();
    assert.equal(await reviewsDue(sys, io), 0);
    assert.deepEqual({ out, err }, { out: [], err: ['reviews-due: review is off in .github/niyam.json; nothing to check'] });
  });

  it('pre-push checks only that an agent pushes as the agent, saying the work rules are off', async () => {
    const sys = identityOnly();
    sys.acceptToken('ghs_run', AGENT);
    const { io, err } = capture();
    assert.equal(await prePush(sys, io, `refs/heads/w ${'a'.repeat(40)} refs/heads/w ${'b'.repeat(40)}`, 'https://github.com/example-org/example-app.git', 'origin'), 0);
    assert.deepEqual(err, ['pre-push: work-rules is off in .github/niyam.json; nothing to check']);
  });

  it('reviews-due needs no token when review is off', async () => {
    const sys = identityOnly();
    delete sys.env.GH_TOKEN;
    assert.equal(await reviewsDue(sys, capture().io), 0);
  });

  it('the weekly job still expires vetoes when review is on and decisions are off', async () => {
    const sys = identityOnly();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['review'] }));
    sys.route('GET', '/repos/example-org/example-app/issues?state=all&type=Decision&labels=veto&per_page=100&page=1', { status: 200, json: [] });
    sys.route('GET', '/repos/example-org/example-app/issues?state=all&type=Decision&labels=needs-owner&per_page=100&page=1', { status: 200, json: [] });
    sys.route('GET', '/repos/example-org/example-app/issues?state=open&type=Decision&per_page=100&page=1', { status: 200, json: [] });
    const { io, out } = capture();
    assert.equal(await decisionsWeekly(sys, io), 0);
    assert.ok(sys.requests.some((r) => r.url.includes('labels=veto')));
    assert.ok(sys.requests.some((r) => r.url.includes('labels=needs-owner')));
    assert.deepEqual(out, ['decisions-weekly: decisions is off in .github/niyam.json; nothing to check']);
  });

  it('the weekly job leaves vetoes alone when review is off', async () => {
    const sys = identityOnly();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['decisions'] }));
    sys.route('GET', '/repos/example-org/example-app/issues?state=open&type=Decision&per_page=100&page=1', { status: 200, json: [] });
    sys.route('GET', '/repos/example-org/example-app/issues?state=open&labels=needs-owner&per_page=100&page=1', { status: 200, json: [] });
    assert.equal(await decisionsWeekly(sys, capture().io), 0);
    assert.ok(!sys.requests.some((r) => r.url.includes('labels=veto')));
  });
});

describe('checks on a personal repository', () => {
  /** A client with every feature on, in a repository a personal account owns, in Actions or in an agent session. */
  function personal(): FakeSys {
    const sys = new FakeSys();
    sys.ownerType = 'User';
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT }));
    sys.files.set('/tmp/event.json', JSON.stringify({ action: 'opened', pull_request: { number: 7, body: 'Slice: #1', user: { login: AGENT }, base: { sha: 'b' }, head: { ref: 'w', repo: null } } }));
    sys.env = {
      GITHUB_EVENT_PATH: '/tmp/event.json',
      GITHUB_ACTOR: AGENT,
      GITHUB_REPOSITORY: 'example-org/example-app',
      GH_TOKEN: 'ghs_run',
      FIGMA_TOKEN: 'figd',
      FIGMA_LIBRARY: 'abc',
      NIYAM_AGENT: AGENT,
    };
    return sys;
  }
  const WHY = 'on a repository owned by a personal account, since GitHub has issue types for organisations only';
  /** Only the repository was asked about, once, with the run's token. */
  const askedOnce = (sys: FakeSys): void =>
    assert.deepEqual(sys.requests.filter((r) => r.url.startsWith('https://api.github.com/repos/')), [{ url: 'https://api.github.com/repos/example-org/example-app', method: 'GET', token: 'ghs_run' }]);

  it('says why', () => {
    assert.equal(offLine('pr-work-rules', 'work-rules', PERSONAL_REPO), `pr-work-rules: work-rules is off ${WHY}; nothing to check`);
  });

  for (const [command, check, line] of [
    ['pr-work-rules', prWorkRules, `pr-work-rules: work-rules is off ${WHY}; nothing to check`],
    ['pr-design', prDesign, `pr-design: figma is off ${WHY}; nothing to check`],
    ['decisions-weekly', decisionsWeekly, `decisions-weekly: decisions is off ${WHY}; nothing to check`],
  ] as const) {
    it(`${command} passes, saying why, and asks GitHub only whose the repository is`, async () => {
      const sys = personal();
      const { io, out } = capture();
      assert.equal(await check(sys, io), 0);
      assert.deepEqual(out, [line]);
      askedOnce(sys);
    });
  }

  it('the weekly job leaves vetoes alone when review is on and decisions are off', async () => {
    const sys = personal();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['review'] }));
    const { io, out } = capture();
    assert.equal(await decisionsWeekly(sys, io), 0);
    assert.deepEqual(out, [`decisions-weekly: review is off ${WHY}; nothing to check`]);
    askedOnce(sys);
  });

  it('the weekly job asks GitHub nothing when review and decisions are off', async () => {
    const sys = personal();
    sys.files.set(SETTINGS, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity'] }));
    assert.equal(await decisionsWeekly(sys, capture().io), 0);
    assert.deepEqual(sys.requests, []);
  });

  it('reviews-due lists nothing, saying why', async () => {
    const sys = personal();
    const { io, out, err } = capture();
    assert.equal(await reviewsDue(sys, io), 0);
    assert.deepEqual({ out, err }, { out: [], err: [`reviews-due: review is off ${WHY}; nothing to check`] });
    askedOnce(sys);
  });

  it('pre-push checks only that an agent pushes as the agent and not to a retired branch, saying why the work rules cannot run', async () => {
    const sys = personal();
    sys.acceptToken('ghs_run', AGENT);
    const { io, err } = capture();
    assert.equal(await prePush(sys, io, `refs/heads/w ${'a'.repeat(40)} refs/heads/w ${'b'.repeat(40)}`, 'https://github.com/example-org/example-app.git', 'origin'), 0);
    assert.deepEqual(err, [`pre-push: work-rules is off ${WHY}; nothing to check`]);
    const [retired, ...rest] = sys.requests.filter((r) => r.url.startsWith('https://api.github.com/repos/'));
    assert.deepEqual(retired, { url: 'https://api.github.com/repos/example-org/example-app/pulls?head=example-org%3Aw&state=all&per_page=20', method: 'GET', token: 'ghs_run', timeoutMs: 30_000 });
    assert.deepEqual(rest, [{ url: 'https://api.github.com/repos/example-org/example-app', method: 'GET', token: 'ghs_run' }]);
  });

  it('propose posts nothing, saying why', async () => {
    const sys = personal();
    const { io, out } = capture();
    assert.equal(await propose(sys, io, [1]), 0);
    assert.deepEqual(out, [`propose: work-rules is off ${WHY}; nothing to check`]);
    askedOnce(sys);
  });
});

describe('isPersonal', () => {
  it("reads the repository's owner type once per run", async () => {
    const sys = new FakeSys();
    assert.equal(await isPersonal(sys, 'example-org/example-app', 'ghs_run'), false);
    assert.equal(await isPersonal(sys, 'example-org/example-app', 'ghs_run'), false);
    assert.equal(sys.requests.length, 1);
    const mine = new FakeSys();
    mine.ownerType = 'User';
    assert.equal(await isPersonal(mine, 'example-org/example-app', 'ghs_run'), true);
  });

  it('throws when GitHub will not say', async () => {
    const sys = new FakeSys().route('GET', '/repos/example-org/example-app', { status: 403, json: { message: 'Forbidden' } });
    await assert.rejects(isPersonal(sys, 'example-org/example-app', 'ghs_run'), /cannot tell whether a personal account owns example-org\/example-app \(HTTP 403\)/);
    const odd = new FakeSys().route('GET', '/repos/example-org/example-app', { status: 200, json: { owner: { type: 'Enterprise' } } });
    await assert.rejects(isPersonal(odd, 'example-org/example-app', 'ghs_run'), /cannot tell whether a personal account owns example-org\/example-app: GitHub names its owner a "Enterprise"/);
  });

  for (const [what, answer] of [
    ['a refusal that names an owner', { status: 403, json: { owner: { type: 'User' } } }],
    ['an answer of null', { status: 200, json: null }],
    ['an answer with no owner type', { status: 200, json: { owner: {} } }],
  ] as const) {
    it(`throws, naming the status, on ${what}`, async () => {
      const sys = new FakeSys().route('GET', '/repos/example-org/example-app', answer);
      await assert.rejects(isPersonal(sys, 'example-org/example-app', 'ghs_run'), {
        message: `cannot tell whether a personal account owns example-org/example-app (HTTP ${answer.status})`,
      });
    });
  }
});
