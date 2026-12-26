import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRepo } from '../.github/skills/copilot-cost-discovery/lib/collect.mjs';
import { createClient } from '../.github/skills/copilot-cost-discovery/lib/github.mjs';
import { calledNoModel, looksLikeAiWorkflow, stepsWithoutModel } from '../.github/skills/copilot-cost-discovery/lib/workflow.mjs';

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

/**
 * Runs 1 (gate said no), 2 (model called, no usage printed) and 3 (no jobs) of one workflow.
 * @param versions the workflow file per commit, where it differs from `source`; null when it did not exist
 * @param commits commits on the default branch that changed the workflow file, newest first
 */
async function scan({ previous, source = SOURCE, versions = {}, commits = [], log = 'nothing', gate = '' } = {}) {
	const calls = [];
	const jobs = {
		1: [ran(step('Check contributor')), { conclusion: 'skipped', steps: [] }],
		2: [{ ...ran(step('Ask the model')), id: 20 }],
		3: [],
	};
	const run = id => ({ id, status: 'completed', conclusion: 'success', event: 'pull_request', created_at: '2026-12-01T10:00:00Z', head_branch: 'b', head_sha: 's', html_url: 'https://github.com/o/r' });
	const fetchFn = async url => {
		const { pathname, searchParams } = new URL(url);
		calls.push(pathname);
		const id = /runs\/(\d+)\/jobs$/.exec(pathname)?.[1];
		if (id) return Response.json({ jobs: jobs[id] });
		if (pathname.endsWith('/logs')) return new Response(log);
		if (pathname.endsWith('/git/blobs/g')) return new Response(gate);
		if (pathname.includes('/contents/')) {
			const ref = searchParams.get('ref');
			const file = ref in versions ? versions[ref] : source;
			return file === null ? new Response('', { status: 404 }) : new Response(file);
		}
		const routes = {
			'/repos/o/r': { private: false },
			'/repos/o/r/pulls': [],
			'/repos/o/r/git/trees/s': { tree: [{ path: 'scripts/gate.sh', type: 'blob', sha: 'g' }] },
			'/repos/o/r/commits': commits.map(([sha, date]) => ({ sha, commit: { committer: { date } } })),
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
	assert.equal(logCalls, 2, 'the log of a run that looks free is read too');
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

/** The gate step of an older version of the workflow, which did call a model. */
const OLDER = SOURCE.replace('        run: echo ok', '        run: npx @github/copilot -p hi');
const usageLog = 'Copilot usage:\n  total: 1 input, 1 output, 0 cache-read, 0 cache-write, 2.5 AI credits\n';

test('a run is judged by the workflow file of its own commit, not by the one of today', async () => {
	assert.notEqual(OLDER, SOURCE);
	const { results, logCalls } = await scan({ versions: { s: OLDER }, log: usageLog });
	assert.deepEqual(results, [[1, 2.5, 'usage-log', null], [2, 2.5, 'usage-log', null], [3, 0, 'no-model-call', null]]);
	assert.equal(logCalls, 2);
	assert.deepEqual((await scan({ versions: { s: OLDER } })).results[0], [1, null, 'none', 'no-usage-reported']);
	assert.deepEqual((await scan({ versions: { s: null } })).results[0], [1, null, 'none', 'no-usage-reported'], 'no file at that commit');
});

test('a run is also judged by the file that was on the default branch at that time', async () => {
	const versions = { old: OLDER };
	const at = commits => scan({ versions, commits }).then(({ results }) => results[0][2]);
	assert.equal(await at([['new', '2026-12-05T00:00:00Z'], ['old', '2026-11-01T00:00:00Z']]), 'none');
	assert.equal(await at([['new', '2026-11-20T00:00:00Z'], ['old', '2026-11-01T00:00:00Z']]), 'no-model-call');
	assert.equal(await at([['old', '2026-12-05T00:00:00Z']]), 'no-model-call', 'a later change says nothing about the run');
});

test('a step that names the Copilot CLI is not safe, whatever token it uses', () => {
	const safe = step => stepsWithoutModel(`jobs:\n  a:\n    steps:\n      - name: Step\n        env:\n          GH_TOKEN: x\n        ${step}\n`).has('Step');
	for (const command of [
		'copilot -p hi', 'copilot', 'sudo copilot -p hi', 'cat x | copilot --silent', 'X=1 copilot -p hi', 'out="$(copilot -p hi)"', '"copilot" -p hi',
		'/usr/local/bin/copilot -p hi', 'copilot.exe -p hi', 'gh copilot -p hi', 'npx copilot@1 -p hi', 'npm i @github/copilot-sdk',
	]) {
		assert.equal(safe(`run: ${command}`), false, command);
		assert.equal(safe(`run: |\n          echo start\n          ${command}`), false, `${command}, in a block`);
	}
	for (const uses of ['actions/ai-inference@v2', 'some/run-copilot-action@v1', "'./local'"]) assert.equal(safe(`uses: ${uses}`), false, uses);
	for (const command of ['cat /tmp/copilot-prompt.md', 'cat .github/copilot-instructions.md', 'git push origin copilot/fix', 'ls ~/.copilot', 'node copilot.mjs.txt', 'gh pr view']) {
		assert.equal(safe(`run: ${command}`), true, command);
	}
	assert.equal(safe('uses: actions/checkout@v7'), true);
});

test('a cost in the log counts, also when the steps look free', async () => {
	const { results } = await scan({ log: usageLog });
	assert.deepEqual(results.map(r => r[1]), [2.5, 2.5, 0]);
	assert.equal((await scan({ log: usageLog.replace('2.5 AI', '0 AI') })).results[0][2], 'no-model-call', 'an empty block is no cost');
});

/** Scans a detected workflow with 12 runs, of which only `costly` (1 is the newest) reports a cost. */
const scanDetected = costly => collectRepo({
	repo: 'o/r', since: '2026-12-08T00:00:00Z', now: Date.parse('2026-12-12T00:00:00Z'),
	rest: {
		json: async () => ({ private: false }),
		async *pages() {},
		all: async path => {
			if (path.includes('/runs?')) {
				return Array.from({ length: 12 }, (_, i) => ({
					id: i + 1, status: 'completed', conclusion: 'success', event: 'push', head_sha: 's', html_url: 'u',
					created_at: new Date(Date.parse('2026-12-11T00:00:00Z') - i * 3_600_000).toISOString(),
				}));
			}
			const run = /\/runs\/(\d+)\/jobs/.exec(path);
			if (run) return [{ id: Number(run[1]), name: 'review', ...ran(step('Review')) }];
			return path.endsWith('/workflows') ? [{ id: 1, name: 'Found', path: '.github/workflows/found.yml', state: 'active' }] : [];
		},
		text: async path => (path.includes('/contents/') ? 'jobs:\n  review:\n    steps:\n      - name: Review\n        run: copilot -p hi\n'
			: path.includes(`/jobs/${costly}/logs`) ? usageLog : 'nothing'),
	},
});

test('a detected workflow keeps all its runs when only an old one reports a cost', async () => {
	for (const costly of [1, 11, 12]) {
		const { repo, records } = await scanDetected(costly);
		assert.deepEqual([records.length, records.find(r => r.runId === costly)?.aic, records.filter(r => r.aic === null).length], [12, 2.5, 11]);
		assert.deepEqual(repo.blindSpots, []);
	}
});

test('a detected workflow of which no run reports a cost is named, with the number of runs', async () => {
	const { repo, records } = await scanDetected(null);
	assert.deepEqual(records, []);
	assert.deepEqual(repo.blindSpots, [{ workflow: 'Found', path: '.github/workflows/found.yml', runs: 12 }]);
});

test('workflows that run the Copilot CLI are found without configuration, ones that only mention it are not', () => {
	for (const line of ['run: copilot -p hi', 'run: cat x | copilot --silent', 'run: cat x | copilot', '"$HOME/bin/copilot" --model x', 'copilot \\', 'gh copilot -p hi', 'copilot.exe -p hi',
		'uses: actions/ai-inference@v2', 'uses: o/run-copilot-action@v1', 'run: npm i @github/copilot-sdk', 'COPILOT_GITHUB_TOKEN: x']) {
		assert.equal(looksLikeAiWorkflow(`      - ${line}\n`), true, line);
	}
	for (const line of ['environment: copilot', 'echo "_@copilot: work on this_"', 'gh issue edit 1 --add-assignee "@copilot" --repo x', 'gh pr edit 1 --add-reviewer copilot --repo x',
		"grep -iE '(claude|copilot|gpt)'", 'cat .github/copilot-instructions.md', 'git push origin copilot/fix', '# copilot -p hi', 'uses: actions/checkout@v7']) {
		assert.equal(looksLikeAiWorkflow(`      ${line}\n`), false, line);
	}
});

test('a run is only free when the scripts its steps started do not name Copilot', async () => {
	const source = SOURCE.replace('        run: echo ok', '        run: bash scripts/gate.sh');
	assert.notEqual(source, SOURCE);
	assert.equal((await scan({ source, gate: 'echo ok' })).results[0][2], 'no-model-call');
	assert.deepEqual((await scan({ source, gate: 'copilot -p hi' })).results[0], [1, null, 'none', 'no-usage-reported']);
});

/** Before the gate step got its current name. */
const RENAMED = SOURCE.replace('- name: Check contributor', '- name: Verify contributor');

test('a run is judged by the file of its own time when steps were renamed since', async () => {
	assert.notEqual(RENAMED, SOURCE);
	// Today's file does not have the step that run 1 executed.
	const older = { source: RENAMED, versions: { s: SOURCE, old: SOURCE }, commits: [['new', '2026-12-05T00:00:00Z'], ['old', '2026-11-01T00:00:00Z']] };
	assert.deepEqual((await scan(older)).results, EXPECTED);
	assert.equal((await scan({ ...older, versions: { s: SOURCE, old: OLDER } })).results[0][2], 'none', 'the default branch called a model');
	assert.equal((await scan({ ...older, versions: { s: OLDER, old: SOURCE } })).results[0][2], 'none', 'the commit of the run called a model');
	assert.equal((await scan({ ...older, versions: { s: RENAMED, old: RENAMED } })).results[0][2], 'none', 'no version has the step');
});

test('runs that an earlier version of the check left unknown are looked at once more', async () => {
	const older = { source: RENAMED, versions: { s: SOURCE } };
	const { records } = await scan(older);
	const stored = records.map(r => ({ ...r, aic: null, costSource: 'none', reason: 'no-usage-reported', modelCallChecked: true }));
	const byId = list => new Map(list.map(r => [r.id, r]));
	const second = await scan({ ...older, previous: byId(stored) });
	assert.deepEqual([second.results, second.jobCalls, second.logCalls], [EXPECTED, 3, 0]);
	const third = await scan({ ...older, previous: byId(second.records) });
	assert.deepEqual([third.results, third.jobCalls], [EXPECTED, 0]);
});
