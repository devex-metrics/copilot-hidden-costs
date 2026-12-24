import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRepo } from '../.github/skills/copilot-cost-discovery/lib/collect.mjs';
import { createClient } from '../.github/skills/copilot-cost-discovery/lib/github.mjs';
import { calledNoModel, stepsWithoutModel } from '../.github/skills/copilot-cost-discovery/lib/workflow.mjs';

const SOURCE = `name: Review
# COPILOT_GITHUB_TOKEN in a comment does not count
on: pull_request
jobs:
  gate:
    steps:
      - name: Check contributor
        run: echo ok
  review:
    steps:
    - uses: actions/checkout@abc
    - name: "Get the diff"
      run: |
        - name: not a step
        git diff
    - id: ai
      name: Ask the model
      env:
        COPILOT_GITHUB_TOKEN: \${{ secrets.PAT }}
      run: npx @github/copilot -p hi
    - name: Local action
      uses: ./.github/actions/x
    - name: Post comment
      run: gh pr comment
`;
const step = (name, conclusion = 'success') => ({ name, conclusion });
const ran = (...steps) => ({ conclusion: 'success', runner_id: 1, steps: [step('Set up job'), ...steps, step('Complete job')] });

test('stepsWithoutModel lists named steps without the Copilot token, CLI or a local action', () => {
	assert.deepEqual([...stepsWithoutModel(SOURCE)], ['Check contributor', 'Get the diff', 'Post comment']);
	assert.deepEqual([...stepsWithoutModel(SOURCE.replaceAll('\n', '\r\n'))], ['Check contributor', 'Get the diff', 'Post comment']);
});

test('stepsWithoutModel judges nothing when a whole job has the token or lives in another file', () => {
	assert.equal(stepsWithoutModel(`env:\n  COPILOT_GITHUB_TOKEN: x\n${SOURCE}`), null);
	assert.equal(stepsWithoutModel(`${SOURCE}  other:\n    uses: o/r/.github/workflows/x.yml@main\n`), null);
	assert.equal(stepsWithoutModel('jobs: {}'), null);
});

test('a name shared with a model step is not safe', () => {
	assert.ok(!stepsWithoutModel(`${SOURCE}    - name: Ask the model\n      run: echo\n`).has('Ask the model'));
});

test('calledNoModel only says so when nothing that ran can have called a model', () => {
	const safe = stepsWithoutModel(SOURCE);
	const gate = ran(step('Check contributor'));
	assert.equal(calledNoModel([], null), true, 'the run never started a job');
	assert.equal(calledNoModel([gate, { conclusion: 'skipped', steps: [] }], safe), true);
	assert.equal(calledNoModel([gate, ran(step('Get the diff'), step('Ask the model', 'skipped'), step('Post Get the diff'))], safe), true);
	assert.equal(calledNoModel([gate, { conclusion: 'cancelled', runner_id: 0, steps: [] }], safe), true);
	assert.equal(calledNoModel([gate, ran(step('Ask the model', 'cancelled'))], safe), false);
	assert.equal(calledNoModel([gate, ran(step('A step from an older version'))], safe), false);
	assert.equal(calledNoModel([gate, { conclusion: 'failure', runner_id: 0, steps: [] }], safe), false);
	assert.equal(calledNoModel([gate], null), false, 'the workflow file could not be judged');
});

/** Runs 1 (gate said no), 2 (model called, no usage printed) and 3 (no jobs) of one workflow. */
async function scan({ previous, source = SOURCE } = {}) {
	const calls = [];
	const jobs = {
		1: [ran(step('Check contributor')), { conclusion: 'skipped', steps: [] }],
		2: [{ ...ran(step('Ask the model')), id: 20 }],
		3: [],
	};
	const run = id => ({ id, status: 'completed', conclusion: 'success', event: 'pull_request', created_at: '2026-12-01T10:00:00Z', head_branch: 'b', head_sha: 's', html_url: 'https://github.com/o/r' });
	const fetchFn = async url => {
		const { pathname } = new URL(url);
		calls.push(pathname);
		const id = /runs\/(\d+)\/jobs$/.exec(pathname)?.[1];
		if (id) return Response.json({ jobs: jobs[id] });
		if (pathname.endsWith('/logs')) return new Response('nothing');
		if (pathname.includes('/contents/')) return source === null ? new Response('', { status: 404 }) : new Response(source);
		const routes = {
			'/repos/o/r': { private: false },
			'/repos/o/r/pulls': [],
			'/repos/o/r/actions/workflows': { workflows: [{ id: 9, name: 'Review', path: '.github/workflows/review.yml', state: 'active' }] },
			'/repos/o/r/actions/workflows/9/runs': { workflow_runs: [run(1), run(2), run(3)] },
		};
		return routes[pathname] ? Response.json(routes[pathname]) : new Response('', { status: 404 });
	};
	const rest = createClient(async () => 't', { fetchFn, sleep: async () => {} });
	const { records } = await collectRepo({
		rest, userClient: null, repo: 'o/r', since: '2026-12-01T00:00:00Z', now: Date.parse('2026-12-10T00:00:00Z'), configured: ['review.yml'], previous,
	});
	const count = part => calls.filter(c => c.endsWith(part)).length;
	return { records, results: records.map(r => [r.runId, r.aic, r.costSource, r.reason]).sort((a, b) => a[0] - b[0]), jobCalls: count('/jobs'), logCalls: count('/logs') };
}
const EXPECTED = [[1, 0, 'no-model-call', null], [2, null, 'none', 'no-usage-reported'], [3, 0, 'no-model-call', null]];

test('runs that ended before the AI step are recorded apart from runs without a reported cost', async () => {
	const { results, logCalls } = await scan();
	assert.deepEqual(results, EXPECTED);
	assert.equal(logCalls, 1, 'only the log of the run that may have called a model is read');
});

test('stored runs without a cost are checked once, without reading their logs again', async () => {
	const { records } = await scan();
	const stored = records.map(({ modelCallChecked, ...r }) => ({ ...r, aic: null, costSource: 'none', reason: 'no-usage-reported' }));
	const byId = list => new Map(list.map(r => [r.id, r]));
	const second = await scan({ previous: byId(stored) });
	assert.deepEqual([second.results, second.jobCalls, second.logCalls], [EXPECTED, 3, 0]);
	const third = await scan({ previous: byId(second.records) });
	assert.deepEqual([third.results, third.jobCalls], [EXPECTED, 0]);
});

test('without the workflow file only a run without jobs is known to have called no model', async () => {
	const { results } = await scan({ source: null });
	assert.deepEqual(results.map(r => r[1]), [null, null, 0]);
});
