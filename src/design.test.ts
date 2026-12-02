import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { designLibrary, frameProblem, prDesign, workItemKind } from './design.ts';
import { AGENT, FakeSys, ROOT, capture } from './fake.test.ts';

const FIGMA = 'https://api.figma.com/v1';
const LINK = 'https://www.figma.com/design/FILE1/Screens?node-id=12-34&t=x';
const KEYS = new Set(['lib-button']);
const box = (width: number, height: number) => ({ width, height });

/** A frame in Figma: children inside a 100×100 frame, with the components they instance. */
function frameReply(children: Record<string, unknown>[], type = 'FRAME'): Record<string, unknown> {
  return {
    nodes: {
      '12:34': {
        document: { id: '12:34', type, absoluteBoundingBox: box(100, 100), children },
        components: { 'c:1': { key: 'lib-button' }, 'c:2': { key: 'local-thing' }, 'c:3': {} },
      },
    },
  };
}

function figma(sys: FakeSys, reply: unknown, status = 200): void {
  sys.route('GET', `${FIGMA}/files/FILE1/nodes?ids=12%3A34`, { status, json: reply });
}

async function problem(reply: unknown, link = LINK): Promise<string | undefined> {
  const sys = new FakeSys();
  figma(sys, reply);
  return frameProblem(sys, 'figd_tok', link, KEYS);
}

/** What fetch rejects with when its time runs out. */
const timesOut = (): never => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

const button = { id: '1:1', type: 'INSTANCE', componentId: 'c:1', absoluteBoundingBox: box(20, 10) };

describe('frameProblem', () => {
  it('passes a frame built from the library', async () => {
    assert.equal(await problem(frameReply([{ id: '1:0', type: 'GROUP', children: [button] }])), undefined);
  });

  it('asks Figma with the token in its header', async () => {
    const sys = new FakeSys();
    figma(sys, frameReply([button]));
    await frameProblem(sys, 'figd_tok', LINK, KEYS);
    assert.deepEqual(sys.requests[0]?.headers, { 'x-figma-token': 'figd_tok' });
  });

  for (const [name, reply, expected] of [
    ['a frame with no library component', frameReply([{ id: '1:2', type: 'INSTANCE', componentId: 'c:2' }, { id: '1:3', type: 'INSTANCE', componentId: 'c:3' }, { id: '1:4', type: 'INSTANCE', componentId: 'c:9' }, { id: '1:5', type: 'TEXT' }]), 'links a frame that uses no component from the design library'],
    ['a captured screenshot', frameReply([button, { id: '1:6', type: 'RECTANGLE', fills: [{ type: 'IMAGE' }], absoluteBoundingBox: box(100, 80) }]), 'links a captured image, not a frame built from the library'],
    ['a link to something other than a frame', frameReply([button], 'TEXT'), 'links a TEXT, not a frame'],
    ['a frame that does not exist', { nodes: { '12:34': null } }, 'links frame 12:34, which does not exist in Figma file FILE1'],
    ['a reply with no nodes', {}, 'links frame 12:34, which does not exist in Figma file FILE1'],
  ] as const) {
    it(`refuses ${name}`, async () => {
      assert.equal(await problem(reply), expected);
    });
  }

  it('lets small, hidden or unsized images be', async () => {
    const images = [
      { id: '2:1', type: 'RECTANGLE', fills: [{ type: 'IMAGE' }], absoluteBoundingBox: box(10, 10) },
      { id: '2:2', type: 'RECTANGLE', fills: [{ type: 'IMAGE', visible: false }], absoluteBoundingBox: box(100, 100) },
      { id: '2:3', type: 'RECTANGLE', fills: [{ type: 'SOLID' }], absoluteBoundingBox: box(100, 100) },
      { id: '2:4', type: 'RECTANGLE', fills: [{ type: 'IMAGE' }], absoluteBoundingBox: null },
    ];
    assert.equal(await problem(frameReply([button, ...images])), undefined);
  });

  it('finds no capture in a frame Figma gives no size', async () => {
    const reply = frameReply([button, { id: '3:1', type: 'RECTANGLE', fills: [{ type: 'IMAGE' }], absoluteBoundingBox: box(5, 5) }]);
    ((reply.nodes as Record<string, { document: Record<string, unknown> }>)['12:34'] as { document: Record<string, unknown> }).document.absoluteBoundingBox = undefined;
    assert.equal(await problem(reply), undefined);
  });

  it('refuses a state with no Figma frame link', async () => {
    assert.equal(await problem(frameReply([button]), 'see https://figma.com/file/FILE1/x'), 'links no Figma frame (a figma.com/design link with node-id)');
  });

  it('reads older file links and colon ids', async () => {
    assert.equal(await problem(frameReply([button]), 'https://figma.com/file/FILE1/S?type=design&node-id=12:34'), undefined);
  });

  it('throws when Figma refuses', async () => {
    const sys = new FakeSys();
    figma(sys, null, 403);
    await assert.rejects(frameProblem(sys, 'figd_tok', LINK, KEYS), /Figma refused \/files\/FILE1\/nodes\?ids=12%3A34 \(HTTP 403\)/);
  });

  it('gives a Figma call 30 seconds', async () => {
    const sys = new FakeSys();
    figma(sys, frameReply([button]));
    await frameProblem(sys, 'figd_tok', LINK, KEYS);
    assert.equal(sys.requests[0]?.timeoutMs, 30_000);
  });

  it('gives up on a Figma call that runs out of time, and says what to check', async () => {
    const sys = new FakeSys();
    sys.route('GET', `${FIGMA}/files/FILE1/nodes?ids=12%3A34`, timesOut);
    await assert.rejects(
      frameProblem(sys, 'figd_tok', LINK, KEYS),
      { message: "Figma did not answer /files/FILE1/nodes?ids=12%3A34 within 30s, the limit for one call; check Figma's status (status.figma.com), that the FIGMA_TOKEN secret is valid, and how large the linked file is" },
    );
  });

  it('asks nothing once the deadline is now', async () => {
    const sys = new FakeSys();
    figma(sys, frameReply([button]));
    await assert.rejects(frameProblem(sys, 'figd_tok', LINK, KEYS, sys.now().getTime()), /^Error: Figma \/files\/FILE1\/nodes\?ids=12%3A34 not asked: the 120s/);
    assert.deepEqual(sys.requests, []);
  });

  it('counts only an instance of a keyed library component, in a reply that may list no components', async () => {
    const bare = frameReply([{ id: '4:1', type: 'INSTANCE', componentId: 'c:1' }]);
    delete (bare.nodes as Record<string, Record<string, unknown>>)['12:34']?.components;
    assert.equal(await problem(bare), 'links a frame that uses no component from the design library');
    // A component node is not an instance of it.
    assert.equal(await problem(frameReply([{ id: '4:2', type: 'COMPONENT', componentId: 'c:1' }])), 'links a frame that uses no component from the design library');
    // A library may publish a component with no key, which no instance's missing key matches.
    const sys = new FakeSys();
    figma(sys, frameReply([{ id: '4:3', type: 'INSTANCE', componentId: 'c:3' }, { id: '4:4', type: 'INSTANCE' }]));
    assert.equal(await frameProblem(sys, 'figd_tok', LINK, new Set(['lib-button', undefined])), 'links a frame that uses no component from the design library');
  });

  it('counts a node with any visible image fill covering half the frame or more as a capture', async () => {
    const half = { id: '5:1', type: 'RECTANGLE', fills: [{ type: 'SOLID' }, { type: 'IMAGE' }], absoluteBoundingBox: box(100, 50) };
    assert.equal(await problem(frameReply([button, half])), 'links a captured image, not a frame built from the library');
  });

  it('passes on a failure other than running out of time', async () => {
    const sys = new FakeSys();
    sys.route('GET', `${FIGMA}/files/FILE1/nodes?ids=12%3A34`, () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(frameProblem(sys, 'figd_tok', LINK, KEYS), { name: 'TypeError', message: 'fetch failed' });
  });
});

describe('workItemKind', () => {
  for (const [body, kind] of [
    ['**Kind:** Process.', 'Process'],
    ['Goal: x\n**Kind:** Experience.\nMore', 'Experience'],
    ['Kind: Process (spec is a published page).', 'Process'],
    ['  kind:   experience', 'experience'],
    ['- **Kind:** Contract (identity, sync).', 'Contract'],
    ['* Kind: Process.', 'Process'],
    ['+ **Kind:** Experience', 'Experience'],
    ['Goal: x\n  -   **Kind:** Process.', 'Process'],
    ['-**Kind:** Process.', undefined],
    ['a Kind: Process', undefined],
    ['see - Kind: Process', undefined],
    ['-- Kind: Process', undefined],
    ['The Kind: line comes later', undefined],
    ['', undefined],
    [null, undefined],
  ] as const) {
    it(`reads ${JSON.stringify(body)} as ${kind ?? 'no kind'}`, () => {
      assert.equal(workItemKind(body), kind);
    });
  }
});

describe('designLibrary', () => {
  it('reads the library from the FIGMA_LIBRARY secret, or none', () => {
    const sys = new FakeSys();
    assert.deepEqual(designLibrary(sys, ROOT), { warnings: [] });
    sys.env.FIGMA_LIBRARY = ' LIB2 ';
    assert.deepEqual(designLibrary(sys, ROOT), { library: 'LIB2', warnings: [] });
    sys.env.FIGMA_LIBRARY = 'a/b';
    assert.throws(() => designLibrary(sys, ROOT), /the FIGMA_LIBRARY secret must be the file key/);
  });

  it('still reads a library the settings name, with a warning, and the secret over it', () => {
    const sys = new FakeSys();
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, figma: { library: 'LIB1' } }));
    assert.deepEqual(designLibrary(sys, ROOT), {
      library: 'LIB1',
      warnings: ['.github/niyam.json names the Figma library; move it to the FIGMA_LIBRARY Actions secret and take the top-level "figma" object out of the settings (the figma feature stays)'],
    });
    sys.env.FIGMA_LIBRARY = 'LIB2';
    assert.deepEqual(designLibrary(sys, ROOT), { library: 'LIB2', warnings: [] });
    delete sys.env.FIGMA_LIBRARY;
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ figma: { library: 'a/b' } }));
    assert.throws(() => designLibrary(sys, ROOT), /"figma.library" must be the file key/);
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ figma: null }));
    assert.throws(() => designLibrary(sys, ROOT), /"figma.library" must be the file key/);
  });
});

describe('prDesign', () => {
  const EVENT = '/tmp/event.json';
  const SETTINGS = JSON.stringify({ owner: 'example-owner', agent: AGENT });
  const state = (number: number, body: string, extra: Record<string, unknown> = {}) => ({ number, issueType: { name: 'State' }, stateReason: null, body, ...extra });

  function actions(states: unknown[] | null, user = AGENT, body: string | null = 'Slice: #12', parent: { number: number; body: string | null; issueType?: { name: string } | null } | null = null): FakeSys {
    const sys = new FakeSys();
    sys.env = { GITHUB_EVENT_PATH: EVENT, GITHUB_REPOSITORY: 'example-org/example-app', GH_TOKEN: 'ghs_run', FIGMA_TOKEN: 'figd_tok', FIGMA_LIBRARY: 'LIB1' };
    sys.files.set(`${ROOT}/.github/niyam.json`, SETTINGS);
    sys.files.set(EVENT, JSON.stringify({ pull_request: { number: 40, body, user: { login: user } } }));
    sys.route('POST', '/graphql', { status: 200, json: { data: { repository: { issue: states ? { parent, subIssues: { nodes: states } } : null } } } });
    sys.route('GET', `${FIGMA}/files/LIB1/components`, { status: 200, json: { meta: { components: [{ key: 'lib-button' }, {}] } } });
    figma(sys, frameReply([button]));
    return sys;
  }
  async function check(sys: FakeSys): Promise<{ code: number; out: string[]; err: string[] }> {
    const { io, out, err } = capture();
    return { code: await prDesign(sys, io), out, err };
  }

  it("passes when each of the slice's states links a library frame", async () => {
    const sys = actions([
      state(30, `Frame: ${LINK}`),
      state(31, 'dropped', { stateReason: 'NOT_PLANNED' }),
      { number: 32, issueType: { name: 'Brief' }, stateReason: null, body: '' },
    ]);
    assert.deepEqual(await check(sys), { code: 0, out: ['✓ pr-design: 1 state of #12, each a frame built from the design library'], err: [] });
  });

  it("with two agents, checks either agent's pull request, and not an owner's", async () => {
    const team = (user: string): FakeSys => {
      const sys = actions([state(30, LINK)], user);
      sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: ['example-owner', 'Second-Owner'], agent: [AGENT, 'OtherBot'] }));
      return sys;
    };
    assert.deepEqual((await check(team('OtherBot'))).out, ['✓ pr-design: 1 state of #12, each a frame built from the design library']);
    assert.deepEqual((await check(team('Second-Owner'))).out, ['pr-design: not an agent pull request naming a slice; nothing to check']);
  });

  it('counts states in the plural', async () => {
    const sys = actions([state(30, LINK), state(33, LINK)]);
    assert.deepEqual((await check(sys)).out, ['✓ pr-design: 2 states of #12, each a frame built from the design library']);
  });

  it('refuses a state whose frame is not built from the library', async () => {
    const sys = actions([state(30, LINK), state(34, 'no link yet')]);
    assert.deepEqual(await check(sys), {
      code: 1,
      out: [],
      err: ['✗ state #34 links no Figma frame (a figma.com/design link with node-id)', 'pr-design: refused by the design check'],
    });
  });

  const workItem = (body: string | null, type = 'Work item') => ({ number: 7, body, issueType: { name: type } });
  const figmaCalls = (sys: FakeSys) => sys.requests.filter((request) => request.url.startsWith(FIGMA)).length;

  it('passes a slice of a Process work item without asking Figma: frames are for Experience work', async () => {
    const sys = actions([state(30, 'no link yet')], AGENT, 'Slice: #12', workItem('Goal: tidy the rules.\n\n**Kind:** Process.\n'));
    assert.deepEqual(await check(sys), { code: 0, out: ['✓ pr-design: #12 builds Process work item #7; frames are for Experience work'], err: [] });
    assert.equal(figmaCalls(sys), 0);
    assert.match((sys.requests.find((request) => request.url.endsWith('/graphql'))?.body as { query: string }).query, /issue\(number: \$number\) \{ parent \{ number body issueType \{ name \} \} subIssues/);
  });

  it('still refuses a state with no frame in an Experience work item', async () => {
    const sys = actions([state(30, LINK), state(34, 'no link yet')], AGENT, 'Slice: #12', workItem('**Kind:** Experience.'));
    assert.deepEqual(await check(sys), {
      code: 1,
      out: [],
      err: ['✗ state #34 links no Figma frame (a figma.com/design link with node-id)', 'pr-design: refused by the design check'],
    });
  });

  for (const [name, body] of [
    ['names no kind', 'Goal: a new screen.'],
    ['has no body', null],
  ] as const) {
    it(`still checks a slice whose work item ${name}`, async () => {
      const sys = actions([state(34, 'no link yet')], AGENT, 'Slice: #12', workItem(body));
      assert.equal((await check(sys)).err[0], '✗ state #34 links no Figma frame (a figma.com/design link with node-id)');
    });
  }

  it('still checks a slice whose parent names a kind but is not a Work item', async () => {
    const sys = actions([state(34, 'no link yet')], AGENT, 'Slice: #12', workItem('**Kind:** Process.', 'Slice'));
    assert.equal((await check(sys)).err[0], '✗ state #34 links no Figma frame (a figma.com/design link with node-id)');
  });

  it('reads the plain Kind: line as well as the bold one', async () => {
    const sys = actions([state(34, 'no link yet')], AGENT, 'Slice: #12', workItem('Kind: Process (spec is a published page).'));
    assert.deepEqual((await check(sys)).out, ['✓ pr-design: #12 builds Process work item #7; frames are for Experience work']);
    assert.equal(figmaCalls(sys), 0);
  });

  it('reads a Kind: line written as a list item (athya_mono#4333)', async () => {
    const sys = actions([state(34, 'no link yet')], AGENT, 'Slice: #12', workItem('**Goal:** one identity.\n\n- **Kind:** Contract (identity, sync).\n- **Spec:** none.'));
    assert.deepEqual(await check(sys), { code: 0, out: ['✓ pr-design: #12 builds Contract work item #7; frames are for Experience work'], err: [] });
    assert.equal(figmaCalls(sys), 0);
  });

  it('is off, and says so, without a FIGMA_LIBRARY secret', async () => {
    const sys = actions([]);
    delete sys.env.FIGMA_LIBRARY;
    assert.deepEqual((await check(sys)).out, ['pr-design: no FIGMA_LIBRARY secret names the Figma design library; the design check is off until the owner adds one']);
  });

  it('warns about older settings: the design feature, and a committed library', async () => {
    const sys = actions([state(30, LINK)]);
    delete sys.env.FIGMA_LIBRARY;
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity', 'design'], figma: { library: 'LIB1' } }));
    assert.deepEqual((await check(sys)).out, [
      '::warning::.github/niyam.json lists "design", which is now named "figma"; run niyam onboard to rename it',
      '::warning::.github/niyam.json names the Figma library; move it to the FIGMA_LIBRARY Actions secret and take the top-level "figma" object out of the settings (the figma feature stays)',
      '✓ pr-design: 1 state of #12, each a frame built from the design library',
    ]);
  });

  it('reads no settings from .github/process-rules.json, where niyam.json is missing (P-57)', async () => {
    const sys = actions([state(30, LINK)]);
    sys.files.delete(`${ROOT}/.github/niyam.json`);
    sys.files.set(`${ROOT}/.github/process-rules.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity', 'figma'] }));
    assert.deepEqual((await check(sys)).out, ['pr-design: the base branch has no .github/niyam.json, so the repo is not adopted on its base yet; nothing to check']);
  });

  it('is off when the figma feature is', async () => {
    const sys = actions([]);
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 'example-owner', agent: AGENT, features: ['identity'] }));
    assert.deepEqual((await check(sys)).out, ['pr-design: figma is off in .github/niyam.json; nothing to check']);
  });

  it('is off, and says so, without a Figma token', async () => {
    const sys = actions([]);
    delete sys.env.FIGMA_TOKEN;
    assert.deepEqual((await check(sys)).out, ['pr-design: no FIGMA_TOKEN secret; the design check is off until the owner adds one']);
  });

  for (const [name, sys] of [
    ["the owner's pull request", () => actions([], 'example-owner')],
    ['a pull request naming no slice', () => actions([], AGENT, null)],
  ] as const) {
    it(`skips ${name}`, async () => {
      assert.deepEqual((await check(sys())).out, ['pr-design: not an agent pull request naming a slice; nothing to check']);
    });
  }

  it('skips events that are not pull requests', async () => {
    const sys = actions([]);
    sys.files.set(EVENT, '{}');
    assert.equal((await check(sys)).code, 0);
  });

  it('needs the Actions environment', async () => {
    await assert.rejects(check(new FakeSys()), /pr-design runs in GitHub Actions/);
    for (const name of ['GITHUB_EVENT_PATH', 'GITHUB_REPOSITORY', 'GH_TOKEN'] as const) {
      const sys = actions([state(30, LINK)]);
      delete sys.env[name];
      await assert.rejects(check(sys), { message: 'pr-design runs in GitHub Actions: GITHUB_EVENT_PATH, GITHUB_REPOSITORY and GH_TOKEN must be set' }, name);
    }
  });

  it('refuses settings it cannot read before anything else', async () => {
    const sys = actions([state(30, LINK)]);
    sys.files.set(`${ROOT}/.github/niyam.json`, JSON.stringify({ owner: 5, agent: AGENT, features: ['identity'] }));
    await assert.rejects(check(sys), /\.github\/niyam\.json/);
  });

  it('is off on a repository a personal account owns', async () => {
    const sys = actions([state(30, LINK)]);
    sys.ownerType = 'User';
    assert.deepEqual(await check(sys), {
      code: 0,
      out: ['pr-design: figma is off on a repository owned by a personal account, since GitHub has issue types for organisations only; nothing to check'],
      err: [],
    });
  });

  for (const [name, status, json] of [
    ['no JSON', 200, null],
    ['no data', 200, {}],
    ['no repository', 200, { data: {} }],
    ['a refusal with a page', 502, { data: { repository: { issue: { parent: null, subIssues: { nodes: [] } } } } }],
  ] as const) {
    it(`throws when GitHub answers the states with ${name}`, async () => {
      const sys = actions(null);
      sys.route('POST', '/graphql', { status, json });
      await assert.rejects(check(sys), { message: `cannot read the states of #12 (HTTP ${status})` });
    });
  }

  it('checks a slice whose parent has no issue type, and skips a sub-issue with none', async () => {
    const sys = actions([state(34, 'no link yet'), { number: 35, issueType: null, stateReason: null, body: '' }], AGENT, 'Slice: #12', { number: 7, body: '**Kind:** Process.', issueType: null });
    assert.deepEqual((await check(sys)).err, ['✗ state #34 links no Figma frame (a figma.com/design link with node-id)', 'pr-design: refused by the design check']);
  });

  it('reads a library whose published list names no components as none', async () => {
    const sys = actions([state(30, LINK)]);
    sys.route('GET', `${FIGMA}/files/LIB1/components`, { status: 200, json: { meta: {} } });
    assert.equal((await check(sys)).err[0], '✗ state #30 links a frame that uses no component from the design library');
  });

  it("checks the slice's states past the first page", async () => {
    const sys = actions(null);
    const first = Array.from({ length: 100 }, (_, n) => state(100 + n, LINK));
    sys.route('POST', '/graphql', () => {
      const { after } = (sys.requests.at(-1)?.body as { variables: { after: string | null } }).variables;
      const subIssues = after === null
        ? { nodes: first, pageInfo: { hasNextPage: true, endCursor: 'p2' } }
        : { nodes: [state(250, 'no link yet')], pageInfo: { hasNextPage: false, endCursor: null } };
      return { status: 200, json: { data: { repository: { issue: { subIssues } } } } };
    });
    assert.deepEqual((await check(sys)).err, ['✗ state #250 links no Figma frame (a figma.com/design link with node-id)', 'pr-design: refused by the design check']);
    const cursors = sys.requests.filter((request) => request.url.endsWith('/graphql')).map((request) => (request.body as { variables: { after: string | null } }).variables.after);
    assert.deepEqual(cursors, [null, 'p2']);
  });

  it('throws when GitHub will not list the states', async () => {
    await assert.rejects(check(actions(null)), /cannot read the states of #12 \(HTTP 200\)/);
  });

  it("reads a slice in another repository there, naming it in full", async () => {
    const sys = actions([state(30, `Frame: ${LINK}`)], AGENT, 'Slice: other-org/plans#12');
    assert.deepEqual(await check(sys), { code: 0, out: ['✓ pr-design: 1 state of other-org/plans#12, each a frame built from the design library'], err: [] });
    const asked = sys.requests.find((request) => request.url.endsWith('/graphql'))?.body as { variables: Record<string, unknown> };
    assert.deepEqual(asked.variables, { owner: 'other-org', name: 'plans', number: 12, after: null });
    await assert.rejects(check(actions(null, AGENT, 'Slice: https://github.com/other-org/plans/issues/12')), /cannot read the states of other-org\/plans#12 \(HTTP 200\)/);
  });

  it('reads a library with no published components as none', async () => {
    const sys = actions([state(30, LINK)]);
    sys.route('GET', `${FIGMA}/files/LIB1/components`, { status: 200, json: {} });
    assert.equal((await check(sys)).err[0], '✗ state #30 links a frame that uses no component from the design library');
  });

  /** A clock that each Figma call moves on by the seconds it took. */
  function slowFigma(sys: FakeSys, secondsEach: number, last?: () => never): void {
    let at = 0;
    sys.now = () => new Date(Date.UTC(2026, 0, 1) + at);
    const reply = (json: unknown) => () => {
      at += secondsEach * 1000;
      return { status: 200, json };
    };
    sys.route('GET', `${FIGMA}/files/LIB1/components`, reply({ meta: { components: [{ key: 'lib-button' }] } }));
    sys.route('GET', `${FIGMA}/files/FILE1/nodes?ids=12%3A34`, () => (last && at >= 100_000 ? last() : reply(frameReply([button]))()));
  }

  it("keeps all of a check's Figma calls within one budget", async () => {
    const sys = actions([state(30, LINK), state(31, LINK), state(32, LINK)]);
    slowFigma(sys, 50);
    await assert.rejects(
      check(sys),
      { message: "Figma /files/FILE1/nodes?ids=12%3A34 not asked: the 120s for all of the design check's Figma calls ran out; check Figma's status (status.figma.com), that the FIGMA_TOKEN secret is valid, and how large the linked file is" },
    );
    assert.deepEqual(sys.requests.filter((request) => request.url.startsWith(FIGMA)).map((request) => request.timeoutMs), [30_000, 30_000, 20_000]);
  });

  it('says so when a call runs out of what was left of the budget', async () => {
    const sys = actions([state(30, LINK), state(31, LINK)]);
    slowFigma(sys, 50, timesOut);
    await assert.rejects(check(sys), /Figma did not answer \/files\/FILE1\/nodes\?ids=12%3A34 within 20s, what was left of the 120s for all of the design check's Figma calls; check Figma's status/);
  });
});
