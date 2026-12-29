import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, mergeRecords, options, parseWorkflows, publicHistory, useRepoName } from '../.github/skills/copilot-cost-discovery/discover.mjs';
import { appJwt, resolveAuth } from '../.github/skills/copilot-cost-discovery/lib/auth.mjs';
import { attributePullRequest, classifyPath, collectRepo, distinctJobs, isSettled, jobMinutes } from '../.github/skills/copilot-cost-discovery/lib/collect.mjs';
import { COPILOT, createClient, REST } from '../.github/skills/copilot-cost-discovery/lib/github.mjs';
import { renderHtml } from '../.github/skills/copilot-cost-discovery/report.mjs';

test('classifyPath knows the GitHub and gh-aw workflows', () => {
	assert.equal(classifyPath('dynamic/agents/copilot-pull-request-reviewer'), 'code-review');
	assert.equal(classifyPath('dynamic/github-code-scanning/ai-scan'), 'ai-security-scan');
	assert.equal(classifyPath('.github/workflows/quality.lock.yml'), 'agentic-workflow');
	assert.equal(classifyPath('.github/workflows/ci.yml'), null);
	assert.equal(classifyPath('dynamic/dependabot/dependabot-updates'), null);
});

test('attributePullRequest falls back to commit, then branch', () => {
	const pulls = [{ number: 5, created_at: '2026-12-01', head: { sha: 'x', ref: 'b', repo: { full_name: 'o/r' } } }];
	const run = { event: 'dynamic', head_sha: 'y', head_branch: 'b', created_at: '2026-12-02', head_repository: { full_name: 'o/r' } };
	assert.equal(attributePullRequest(run, pulls), 5);
	assert.equal(attributePullRequest({ ...run, event: 'schedule' }, pulls), null);
	assert.equal(attributePullRequest({ ...run, event: 'schedule', head_sha: 'x' }, pulls), 5);
});

test('parseWorkflows groups the CSV entries per repository', () => {
	const parsed = parseWorkflows(['o/r/.github/workflows/a.yml', 'O/R/b.yaml']);
	assert.deepEqual(parsed.get('o/r').paths, ['.github/workflows/a.yml', 'b.yaml']);
	assert.throws(() => parseWorkflows(['o/r']));
});

test('options reads the CSV and repositories from the environment', () => {
	const opts = options([], { COPILOT_COST_REPOS: 'o/a, o/*', COPILOT_COST_WORKFLOWS: 'o/r/.github/workflows/a b.yml,\no/r/c.yml' });
	assert.deepEqual(opts.repos, ['o/a', 'o/*']);
	assert.deepEqual(opts.workflows.get('o/r').paths, ['.github/workflows/a b.yml', 'c.yml']);
	assert.throws(() => options(['--repo', 'nope'], {}));
});

/** A folder with these files, and the path of its config.local.json. */
function configFolder(t, files = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-config-'));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
	}
	return { local: path.join(dir, 'config.local.json'), file: name => path.join(dir, name) };
}

test('settings come from flags, then the environment, then the configuration file', t => {
	const { local, file } = configFolder(t, {
		'config.local.json': { repos: ['file/a'], workflows: ['file/a/w.yml'], creditUsd: 1, actionsMinuteUsd: { linux: 1, macos: 1 } },
		'other.json': { repos: ['other/a'] },
	});
	const env = {
		COPILOT_COST_REPOS: 'env/a',
		COPILOT_COST_WORKFLOWS: 'env/a/w.yml',
		COPILOT_COST_PRICES: '{ "creditUsd": 2, "actionsMinuteUsd": { "linux": 2 } }',
	};
	const read = (argv, vars) => {
		const { repos, workflows, creditUsd, actionsMinuteUsd } = options(argv, vars, local);
		return { repos, workflows: [...workflows.keys()], creditUsd, actionsMinuteUsd };
	};
	const fromFile = { repos: ['file/a'], workflows: ['file/a'], creditUsd: 1, actionsMinuteUsd: { linux: 1, windows: 0.01, macos: 1 } };
	assert.deepEqual(read([], {}), fromFile);
	// Unset repository variables arrive as empty strings.
	assert.deepEqual(read([], { COPILOT_COST_REPOS: '', COPILOT_COST_WORKFLOWS: '', COPILOT_COST_PRICES: '' }), fromFile);
	assert.deepEqual(read([], env), { repos: ['env/a'], workflows: ['env/a'], creditUsd: 2, actionsMinuteUsd: { linux: 2, windows: 0.01, macos: 1 } });
	const flags = read(['--repo', 'flag/a', '--workflows', 'flag/a/w.yml', '--credit-usd', '3'], env);
	assert.deepEqual([flags.repos, flags.workflows, flags.creditUsd], [['flag/a'], ['flag/a'], 3]);
	assert.deepEqual(options(['--config', file('other.json')], {}, local).repos, ['other/a']);
});

test('configuration mistakes are reported clearly', t => {
	const { local, file } = configFolder(t, { 'broken.json': '{ "repos": [', 'empty.json': {}, 'bom.json': '\uFEFF{ "repos": ["o/a"] }' });
	assert.throws(() => options(['--config', file('missing.json'), '--repo', 'o/a'], {}, local), /Configuration file not found: .*missing\.json/);
	assert.throws(() => options(['--config', file('broken.json')], {}, local), /broken\.json is not valid JSON/);
	for (const argv of [[], ['--config', file('empty.json')]]) {
		assert.throws(() => options(argv, {}, local), /No repositories configured[^]*--repo[^]*config\.local\.json[^]*COPILOT_COST_REPOS/);
	}
	const prices = value => () => options(['--repo', 'o/a'], { COPILOT_COST_PRICES: value }, local);
	assert.throws(prices('0.02'), /COPILOT_COST_PRICES must be a JSON object/);
	assert.throws(prices('{'), /COPILOT_COST_PRICES is not valid JSON/);
	assert.throws(prices('{ "creditUsd": "free" }'), /creditUsd/);
	assert.throws(prices('{ "actionsMinuteUsd": { "Linux": 1 } }'), /linux, windows or macos/);
	assert.deepEqual(options(['--config', file('bom.json')], {}, local).repos, ['o/a']);
	assert.equal(options(['--help'], {}, local).help, true);
});

test('the example configuration is valid', () => {
	const example = new URL('../config.example.json', import.meta.url);
	assert.ok(options(['--config', fileURLToPath(example)], {}).repos.length > 0);
});

test('a repository keeps one name, however it is spelled in the settings', () => {
	const data = useRepoName({
		repos: [{ name: 'o/Repo', coverageSince: 'a' }, { name: 'o/repo', coverageSince: 'b' }, { name: 'o/other' }],
		records: [{ id: '1', repo: 'o/repo' }, { id: '2', repo: 'o/Repo' }, { id: '3', repo: 'o/other' }],
	}, 'o/Repo');
	assert.deepEqual(data.repos.map(r => [r.name, r.coverageSince]), [['o/Repo', 'a'], ['o/other', undefined]]);
	assert.deepEqual(data.records.map(r => r.repo), ['o/Repo', 'o/Repo', 'o/other']);
});

test('mergeRecords never replaces a known cost with unknown', () => {
	const base = { createdAt: '2026-12-01', models: [], costSource: 'usage-log' };
	const merged = mergeRecords(
		[{ ...base, id: 'run:1', aic: 5, reason: null }, { ...base, id: 'run:2', aic: null }],
		[{ ...base, id: 'run:1', aic: null, reason: 'expired' }, { ...base, id: 'session:s', runId: 2, aic: 9 }],
	);
	assert.deepEqual(merged.map(r => [r.id, r.aic]), [['run:1', 5], ['session:s', 9]]);
});

test('mergeRecords replaces "no model called" when a later attempt did call one', () => {
	const base = { id: 'run:1', createdAt: '2026-12-01', models: [] };
	const [merged] = mergeRecords([{ ...base, aic: 0, costSource: 'no-model-call', reason: null }], [{ ...base, aic: null, costSource: 'none', reason: 'no-usage-reported' }]);
	assert.deepEqual([merged.aic, merged.reason], [null, 'no-usage-reported']);
});

test('mergeRecords drops the cost of an earlier attempt when the new one is unknown', () => {
	const base = { id: 'run:1', createdAt: '2026-12-01', models: [], costSource: 'usage-log' };
	const merge = (old, now) => mergeRecords([{ ...base, aic: 5, reason: null, ...old }], [{ ...base, aic: null, costSource: 'none', reason: 'expired', ...now }])[0];
	assert.deepEqual([merge({ attempt: 1 }, { attempt: 2 }).aic, merge({ attempt: 1 }, { attempt: 2 }).reason], [null, 'expired']);
	assert.equal(merge({ attempt: 2 }, { attempt: 2 }).aic, 5);
	assert.equal(merge({}, { attempt: 1 }).aic, 5);
});

test('mergeRecords moves the minutes per operating system to the session of the run', () => {
	const minutes = { actionsMinutes: 5, minutesByOs: { linux: 3, macos: 2 }, runnerOs: 'macos' };
	const base = { createdAt: '2026-12-01', models: [], runId: 1 };
	const [merged] = mergeRecords([{ ...base, id: 'run:1', aic: null, attempt: 1, ...minutes }], [{ ...base, id: 'session:s', aic: 9, actionsMinutes: 0 }]);
	assert.deepEqual([merged.id, merged.minutesByOs], ['session:s', minutes.minutesByOs]);
});

test('records missing a token are retried, reported ones are not', () => {
	const old = '2026-01-01T00:00:00Z';
	assert.equal(isSettled({ aic: 1, createdAt: old }), true);
	assert.equal(isSettled({ aic: null, reason: 'no-user-token', createdAt: old }), false);
	assert.equal(isSettled({ aic: null, reason: 'expired', createdAt: old }), true);
	assert.equal(isSettled(undefined), false);
});

test('appJwt is signed with the App key', () => {
	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const [header, payload, signature] = appJwt('123', privateKey, 1000).split('.');
	assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { iat: 940, exp: 1540, iss: '123' });
	assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, signature, 'base64url'));
});

test('installation tokens and PATs give no access to agent sessions', () => {
	assert.equal(resolveAuth({}, { GITHUB_TOKEN: 'ghs_x' }).userClient, null);
	assert.ok(resolveAuth({}, { COPILOT_COST_TOKEN: 'gho_x', GITHUB_TOKEN: 'ghs_x' }).userClient);
	for (const pat of ['ghp_x', 'github_pat_x']) assert.equal(resolveAuth({}, { COPILOT_COST_TOKEN: pat }).userClient, null);
	assert.throws(() => resolveAuth({ 'app-id': '1' }, {}));
	assert.throws(() => resolveAuth({}, {}, { ghFallback: () => '' }));
});

test('with an App the user token only reaches the Copilot API', async () => {
	const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const key = privateKey.export({ type: 'pkcs1', format: 'pem' });
	const seen = [];
	let installations = [{ id: 1 }];
	const fetchFn = async (url, { headers }) => {
		const { host, pathname } = new URL(url);
		seen.push([host, pathname, headers.Authorization.replace('Bearer ', '')]);
		if (pathname === '/repos/o/in/installation') return Response.json({ id: 1 });
		if (pathname === '/app/installations/1/access_tokens') return Response.json({ token: 'ghs_app', expires_at: '2999-01-01T00:00:00Z' });
		if (pathname === '/app/installations') return Response.json(installations);
		if (pathname.endsWith('/installation')) return new Response('', { status: 404 });
		return Response.json({});
	};
	const env = { COPILOT_COST_APP_ID: '1', COPILOT_COST_APP_PRIVATE_KEY: key, COPILOT_COST_TOKEN: 'gho_user' };
	const auth = resolveAuth({}, { ...env, GITHUB_TOKEN: 'ghs_workflow' }, { fetchFn });
	const rest = await auth.clientFor('o/in');
	await rest.json('/repos/o/in');
	await (await auth.clientFor('o/out')).json('/repos/o/out');
	await auth.userClient.json('https://api.githubcopilot.com/agents/tasks/1');
	const tokenFor = path => seen.find(s => s[1] === path)[2];
	assert.equal(tokenFor('/repos/o/in'), 'ghs_app');
	assert.equal(tokenFor('/repos/o/out'), 'ghs_app', 'public repositories need no installation');
	assert.deepEqual(seen.filter(s => s[2] === 'gho_user').map(s => s[0]), ['api.githubcopilot.com']);
	assert.equal(auth.calls['user token, Copilot API'], 1);

	await assert.rejects(auth.userClient.json('/repos/o/in'), /only for/);
	await assert.rejects(rest.json('https://api.githubcopilot.com/x'), /only for/);
	installations = [];
	await (await resolveAuth({}, { ...env, GITHUB_TOKEN: 'ghs_workflow' }, { fetchFn }).clientFor('o/none')).json('/repos/o/none');
	assert.equal(tokenFor('/repos/o/none'), 'ghs_workflow');
	await assert.rejects(resolveAuth({}, env, { fetchFn }).clientFor('o/out'), /not installed/);
});

test('without an App the user token is used for everything', async () => {
	const seen = [];
	const fetchFn = async (url, { headers }) => { seen.push(headers.Authorization); return Response.json({}); };
	const auth = resolveAuth({}, { COPILOT_COST_TOKEN: 'gho_user', GITHUB_TOKEN: 'ghs_workflow' }, { fetchFn });
	await (await auth.clientFor('o/r')).json('/repos/o/r');
	await auth.userClient.json('https://api.githubcopilot.com/agents/tasks/1');
	assert.deepEqual(seen, ['Bearer gho_user', 'Bearer gho_user']);
});

test('a client sends its token to the exact origin it is for, and nothing to another one', async () => {
	const seen = [];
	let tokens = 0;
	const fetchFn = async (url, { headers }) => {
		seen.push([url, headers.Authorization]);
		return Response.json([], { headers: { link: '<https://api.github.com.example.org/x?page=2>; rel="next"' } });
	};
	const client = only => createClient(async () => { tokens++; return 't'; }, { only, fetchFn, sleep: async () => {} });
	const lookalikes = host => [
		`https://${host}.example.org/x`, `https://${host}@example.org/x`, `https://${host}:x@example.org/x`,
		`https://${host}:8443/x`, `http://${host}/x`, `https://example.org/${host}/`,
	];
	// `undefined` is a client without `only`: it must not be open to every host.
	for (const only of [REST, COPILOT, undefined]) {
		for (const url of [...lookalikes('api.github.com'), ...lookalikes('api.githubcopilot.com'), '//example.org/x', '\\\\example.org/x']) {
			await assert.rejects(client(only).json(url), /only for/, `${only}: ${url}`);
		}
	}
	await assert.rejects(client(undefined).json(`${COPILOT}/x`), /only for/);
	assert.deepEqual([seen, tokens], [[], 0], 'refused before a token is read or a request is made');

	await client(REST).json('/repos/o/r?a=b%2Fc');
	await client(REST).json(`${REST}/x`);
	await client(COPILOT).json(`${COPILOT}/x?page_size=1`);
	// Pages are counted, so a `Link` header cannot send the client elsewhere.
	await client(REST).all('/y');
	assert.deepEqual(seen, [
		[`${REST}/repos/o/r?a=b%2Fc`, 'Bearer t'], [`${REST}/x`, 'Bearer t'], [`${COPILOT}/x?page_size=1`, 'Bearer t'],
		[`${REST}/y?per_page=100&page=1`, 'Bearer t'],
	]);
});

test('a download follows a redirect to another host without the token', async () => {
	const seen = [];
	const serve = async handler => {
		const server = http.createServer((req, res) => { seen.push([req.url, req.headers.authorization]); handler(res); });
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		return { server, origin: `http://127.0.0.1:${server.address().port}` };
	};
	const storage = await serve(res => res.end('the log'));
	const api = await serve(res => res.writeHead(302, { location: `${storage.origin}/blob` }).end());
	try {
		const client = createClient(async () => 't', { only: api.origin });
		assert.equal(await client.text(`${api.origin}/logs`), 'the log');
		assert.deepEqual(seen, [['/logs', 'Bearer t'], ['/blob', undefined]]);
	} finally {
		for (const { server } of [api, storage]) { server.closeAllConnections(); server.close(); }
	}
});

/** A fake GitHub with one PR, one Copilot review and its run. */
const fakeGitHub = (task, isPrivate = false) => async url => {
	const { pathname } = new URL(url);
	const run = { id: 7, status: 'completed', conclusion: 'success', event: 'dynamic', created_at: '2026-12-10T10:00:00Z', head_branch: 'b', head_sha: 's', head_repository: { full_name: 'o/r' }, html_url: 'https://github.com/o/r/actions/runs/7' };
	const routes = {
		'/repos/o/r': { private: isPrivate },
		'/repos/o/r/pulls': [{ id: 1, number: 3, title: 'T', updated_at: '2026-12-11', created_at: '2026-12-09', html_url: 'https://github.com/o/r/pull/3', head: { sha: 's', ref: 'b', repo: { full_name: 'o/r' } } }],
		'/agents/sessions/resource/pull/1': { sessions: [{ id: 's1', task_id: 't1', agent_slug: 'copilot-pr-reviews', state: 'completed', created_at: '2026-12-10T10:00:00Z', workflow_run_id: 7 }] },
		'/agents/tasks/t1': task,
		'/repos/o/r/actions/workflows': { workflows: [{ id: 9, name: 'Copilot code review', path: 'dynamic/agents/copilot-pull-request-reviewer', state: 'active' }] },
		'/repos/o/r/actions/workflows/9/runs': { workflow_runs: [run] },
		'/repos/o/r/actions/runs/7/jobs': { jobs: [{ id: 70, name: 'review', conclusion: 'success', started_at: '2026-12-10T10:00:00Z', completed_at: '2026-12-10T10:04:30Z', labels: ['ubuntu-latest'] }] },
	};
	if (pathname.endsWith('/logs')) return new Response('no usage here');
	return routes[pathname] ? Response.json(routes[pathname]) : new Response('', { status: 404 });
};
const collect = (fetchFn, withUser, extra) => {
	const client = only => createClient(async () => 't', { only, fetchFn, sleep: async () => {} });
	return collectRepo({ rest: client(REST), userClient: withUser ? client(COPILOT) : null, repo: 'o/r', since: '2026-12-08T00:00:00Z', now: Date.parse('2026-12-12T00:00:00Z'), ...extra });
};

test('a review is one record with cost from its task and minutes from its run', async () => {
	const { records } = await collect(fakeGitHub({ sessions: [{ id: 's1', model: 'x:gpt[ReasoningEffort=high]', usage: { type: 'ai_credits', amount: 2e9 } }] }), true);
	assert.equal(records.length, 1);
	const [r] = records;
	assert.deepEqual([r.kind, r.pr, r.aic, r.actionsMinutes, r.models[0].model], ['code-review', 3, 2, 5, 'gpt']);
});

test('unchanged pull requests are not read from the Copilot API again', async () => {
	const fake = fakeGitHub({ sessions: [{ id: 's1', model: 'gpt', usage: { type: 'ai_credits', amount: 2e9 } }] });
	const first = await collect(fake, true);
	assert.deepEqual(first.repo.sessionsRead, { at: '2026-12-12T00:00:00.000Z', since: '2026-12-08T00:00:00Z' });
	const later = async lastRead => {
		let copilotCalls = 0;
		const counting = async url => { if (url.includes('githubcopilot')) copilotCalls++; return fake(url); };
		const previous = new Map(first.records.map(r => [r.id, r]));
		const { records } = await collect(counting, true, { previous, lastRead, now: Date.parse('2026-12-16T00:00:00Z') });
		return [copilotCalls, records.map(r => [r.id, r.aic, r.actionsMinutes])];
	};
	const kept = [['session:s1', 2, 5]];
	assert.deepEqual(await later({ at: '2026-12-15T00:00:00Z', since: '2026-12-08T00:00:00Z' }), [0, kept]);
	// Changed within the margin, or an earlier scan that did not look back as far: read again.
	assert.deepEqual(await later({ at: '2026-12-12T00:00:00Z', since: '2026-12-08T00:00:00Z' }), [1, kept]);
	assert.deepEqual(await later({ at: '2026-12-15T00:00:00Z', since: '2026-12-10T00:00:00Z' }), [1, kept]);
});

test('reviews stored without their effort level are read once more, for the level only', async () => {
	const fake = fakeGitHub({ sessions: [{ id: 's1', model: 'gpt', usage: { type: 'ai_credits', amount: 2e9 } }] });
	const first = await collect(fake, true);
	assert.equal(first.records[0].review, null);
	const calls = [];
	const counting = async url => { if (url.includes('githubcopilot')) calls.push(new URL(url).pathname); return fake(url); };
	const { review, ...old } = first.records[0];
	const again = previous => collect(counting, true, { previous: new Map([[old.id, previous]]), lastRead: { at: '2026-12-15T00:00:00Z', since: '2026-12-08T00:00:00Z' }, now: Date.parse('2026-12-16T00:00:00Z') });
	const { records } = await again(old);
	assert.deepEqual(calls, ['/agents/sessions/resource/pull/1']);
	assert.deepEqual([records[0].aic, records[0].review], [2, null]);
	await again(records[0]);
	assert.equal(calls.length, 1);
	await again({ ...old, createdAt: '2026-12-01T00:00:00Z' });
	assert.equal(calls.length, 1, 'reviews from before the scanned period cannot be completed');
	const known = { level: 'max' };
	assert.deepEqual((await again({ ...old, review: known })).records[0].review, known);
});

test('a security session lists its scans and their models, without a cost, also when it was stored before', async () => {
	const base = fakeGitHub({ sessions: [{ id: 's1', model: 'x:opus[ReasoningEffort=high]', premium_requests: 0 }] });
	const setup = { run_security_detector: true, xpia_reviewer_enabled: true, xpia_reviewer_model: 'opus[ReasoningEffort=medium]' };
	const calls = [];
	const fake = usage => async url => {
		const { pathname } = new URL(url);
		if (url.includes('githubcopilot')) calls.push(pathname);
		if (pathname === '/agents/sessions/resource/pull/1') return Response.json({ sessions: [{ id: 's1', task_id: 't1', agent_slug: 'copilot-developer', event_type: 'code_scanning_ai_findings', model: 'x:opus[ReasoningEffort=high]', event_identifiers: [`gh.turboscan.v1:${JSON.stringify(setup)}`], state: 'completed', created_at: '2026-12-10T10:00:00Z', workflow_run_id: 7 }] });
		if (usage && pathname === '/agents/tasks/t1') return Response.json({ sessions: [{ id: 's1', model: 'x:opus[ReasoningEffort=high]', usage }] });
		return base(url);
	};
	const scans = [{ scan: 'pull-request', model: 'opus', effort: 'high' }, { scan: 'ai-applications', model: 'opus', effort: 'medium' }];
	const models = [{ model: 'opus', effort: 'high', aic: 0 }, { model: 'opus', effort: 'medium', aic: 0 }];
	const { records: [record] } = await collect(fake(), true);
	assert.deepEqual([record.kind, record.pr, record.aic, record.reason, record.scans, record.models], ['security-agent', 3, null, 'not-in-api', scans, models]);

	const { scans: _, ...old } = { ...record, models: [models[0]] };
	const again = previous => collect(fake(), true, { previous: new Map([[old.id, previous]]), lastRead: { at: '2026-12-15T00:00:00Z', since: '2026-12-08T00:00:00Z' }, now: Date.parse('2026-12-16T00:00:00Z') });
	calls.length = 0;
	const { records: [completed] } = await again(old);
	assert.deepEqual([completed.scans, completed.models, completed.aic, calls], [scans, models, null, ['/agents/sessions/resource/pull/1']]);
	await again(completed);
	await again({ ...old, scans: null });
	assert.equal(calls.length, 1, 'read once');

	// Should GitHub ever report a cost, it stays with the model that GitHub names.
	const { records: [priced] } = await collect(fake({ type: 'ai_credits', amount: 2e9 }), true);
	assert.deepEqual([priced.aic, priced.models, priced.scans], [2, [{ model: 'opus', effort: 'high', aic: 2 }], scans]);
});

test('without a user token the review is still listed, with the reason its cost is missing', async () => {
	const { records, repo } = await collect(fakeGitHub({}), false);
	assert.deepEqual([records[0].id, records[0].pr, records[0].aic, records[0].reason], ['run:7', 3, null, 'no-user-token']);
	assert.match(repo.warnings[0], /publish-reviews/);
});

test('the nightly scan keeps reviews that were added from a machine, without reading them again', async () => {
	const task = { sessions: [{ id: 's1', model: 'gpt', usage: { type: 'ai_credits', amount: 2e9 } }] };
	const { records } = await collect(fakeGitHub(task), true);
	const lastRead = { at: '2026-12-11T00:00:00Z', since: '2026-12-01T00:00:00Z' };
	let jobCalls = 0;
	const fake = fakeGitHub({});
	const counting = async url => { if (url.includes('/jobs')) jobCalls++; return fake(url); };
	const nightly = await collect(counting, false, { previous: new Map(records.map(r => [r.id, r])), lastRead });
	assert.deepEqual(nightly.records.map(r => [r.id, r.aic, r.actionsMinutes]), [['session:s1', 2, 5]]);
	assert.deepEqual([nightly.repo.sessionsRead, nightly.repo.warnings, jobCalls], [lastRead, [], 0]);
});

test('a throttled Copilot API is retried until it answers', async () => {
	let calls = 0;
	const fetchFn = async () => (++calls < 10 ? new Response('', { status: 429, headers: { 'retry-after': '1' } }) : Response.json({ ok: true }));
	const client = only => createClient(async () => 't', { only, fetchFn, sleep: async () => {} });
	assert.deepEqual(await client(COPILOT).json('https://api.githubcopilot.com/x'), { ok: true });
	calls = 0;
	await assert.rejects(client(REST).json('/x'), { status: 429 });
});

test('publicOnly refuses a private repository', async () => {
	await assert.rejects(collect(fakeGitHub({}, true), true, { publicOnly: true }), /private/);
});

test('renderHtml keeps repository text out of the markup', () => {
	const html = renderHtml({
		generatedAt: '2026-12-17T00:00:00Z', since: '2026-12-01T00:00:00Z', creditUsd: 0.01, actionsMinuteUsd: {},
		repos: [{ name: 'o/r', private: false, coverageSince: '2026-12-01', blindSpots: [], warnings: ['<img src=x>'] }],
		records: [{ prTitle: '</script><script>alert(1)</script>' }],
	});
	assert.ok(!html.includes('alert(1)</script>'));
	assert.ok(!html.includes('<img'));
	assert.ok(html.includes('href="https://github.com/devex-metrics/copilot-hidden-costs"'), 'links back to this repository');
	assert.ok(!/^(import|export) /m.test(html), 'inlined script must be free of module syntax');
});

test('the page follows the browser theme unless one was chosen, and applies that before the first paint', () => {
	const html = renderHtml({ generatedAt: '2026-12-17T00:00:00Z', repos: [], records: [], creditUsd: 0.01 });
	assert.match(html, /<html lang="en">/, 'no theme is forced');
	assert.match(html, /color-scheme: light dark;/);
	const applied = html.indexOf('dataset.theme = theme');
	assert.ok(applied > 0 && applied < html.indexOf('<body>'));
});

const job = (id, over = {}) => ({
	id, name: 'review', run_attempt: 1, conclusion: 'success', runner_id: 1, steps: [{ name: 'Ask', conclusion: 'success' }],
	started_at: '2026-12-10T10:00:00Z', completed_at: '2026-12-10T10:04:30Z', labels: ['ubuntu-latest'], ...over,
});

test('jobs listed again by "Re-run failed jobs" are copies, equal jobs of one attempt are not', () => {
	const ids = jobs => distinctJobs(jobs).map(copies => copies.map(j => j.id));
	assert.deepEqual(ids([job(1), job(2, { run_attempt: 2 }), job(3, { run_attempt: 3 })]), [[1, 2, 3]]);
	assert.deepEqual(ids([job(1), job(2), job(3, { run_attempt: 2 }), job(4, { run_attempt: 2 })]), [[1, 3], [2, 4]]);
	assert.deepEqual(ids([job(1), job(2, { run_attempt: 2, started_at: '2026-12-10T11:00:00Z' })]), [[1], [2]], 'really ran again');
	assert.deepEqual(ids([job(1, { conclusion: 'skipped' })]), []);
});

test('Actions minutes are kept per operating system', () => {
	const mixed = jobMinutes([job(1), job(2, { name: 'w', labels: ['windows-latest'] }), job(3, { name: 'm', labels: ['macos-15'] }), job(4, { name: 's', labels: ['self-hosted', 'macos'] }), job(5, { run_attempt: 2 })]);
	assert.deepEqual(mixed, { actionsMinutes: 15, minutesByOs: { linux: 5, windows: 5, macos: 5 }, runnerOs: 'macos' });
	assert.deepEqual(jobMinutes([]), { actionsMinutes: 0, minutesByOs: {}, runnerOs: 'linux' });
});

/** The record of one run of an own workflow with these jobs. `logs` has the credits per job id; other logs are gone. */
async function ownRun(jobs, logs, file = 'own.yml') {
	const read = [];
	const fetchFn = async url => {
		const { pathname } = new URL(url);
		const id = /jobs\/(\d+)\/logs$/.exec(pathname)?.[1];
		if (id) {
			read.push(Number(id));
			if (!(id in logs)) return new Response('', { status: 410 });
			return new Response(logs[id] === null ? 'no usage' : `Copilot usage:\n  total: 1 input, 1 output, 0 cache-read, 0 cache-write, ${logs[id]} AI credits\n`);
		}
		const routes = {
			'/repos/o/r': { private: false },
			'/repos/o/r/pulls': [],
			'/repos/o/r/actions/workflows': { workflows: [{ id: 9, name: 'Own', path: `.github/workflows/${file}`, state: 'active' }] },
			'/repos/o/r/actions/workflows/9/runs': { workflow_runs: [{ id: 7, run_attempt: 2, status: 'completed', conclusion: 'success', event: 'schedule', created_at: '2026-12-10T10:00:00Z', head_sha: 's', html_url: 'u' }] },
			'/repos/o/r/actions/runs/7/jobs': { jobs },
			'/repos/o/r/actions/runs/7/artifacts': { artifacts: [] },
		};
		return routes[pathname] ? Response.json(routes[pathname]) : new Response('', { status: 404 });
	};
	const { records: [record] } = await collect(fetchFn, false, { configured: [file] });
	return { result: [record.aic, record.reason], source: record.costSource, read };
}

test('the cost of a job that was not run again counts once', async () => {
	const jobs = [job(1), job(2, { name: 'flaky', conclusion: 'failure' }), job(3, { run_attempt: 2 }), job(4, { name: 'flaky', run_attempt: 2, started_at: '2026-12-10T11:00:00Z', completed_at: '2026-12-10T11:01:00Z' })];
	assert.deepEqual(await ownRun(jobs, { 1: 5, 2: 1, 3: 5, 4: 2 }), { result: [8, null], source: 'usage-log', read: [1, 2, 4] });
	assert.deepEqual(await ownRun(jobs, { 2: 1, 3: 5, 4: 2 }), { result: [8, null], source: 'usage-log', read: [1, 3, 2, 4] }, 'the copy still has the log');
});

test('a cost is unknown when the log of one of the jobs is gone', async () => {
	assert.deepEqual((await ownRun([job(1), job(2, { name: 'other' })], { 1: 5 })).result, [null, 'expired']);
	assert.deepEqual((await ownRun([job(1), job(2, { name: 'other' })], { 1: 5, 2: null })).result, [5, null]);
	const never = job(2, { name: 'other', conclusion: 'cancelled', runner_id: 0, steps: [] });
	assert.deepEqual(await ownRun([job(1), never], { 1: 5 }), { result: [5, null], source: 'usage-log', read: [1] }, 'a job that never started has no log to miss');
});

const HISTORY = {
	schemaVersion: 1,
	repos: [['o/r', false], ['o/opened', false], ['o/hidden', true], ['o/unknown', null], ['o/closed', false], ['o/gone', false]]
		.map(([name, isPrivate]) => ({ name, private: isPrivate, coverageSince: '2026-01-01T00:00:00Z', blindSpots: [], warnings: [] })),
	records: ['o/r', 'o/opened', 'o/hidden', 'o/unknown', 'o/closed', 'o/gone', 'o/unlisted']
		.map((repo, i) => ({ id: `run:${100 + i}`, repo, prTitle: `Title of ${repo}`, createdAt: '2026-01-02T00:00:00Z', aic: 1, models: [], costSource: 'usage-log' })),
};

test('publicHistory keeps only what is recorded as public', () => {
	const kept = publicHistory(HISTORY, name => name === 'o/closed');
	assert.deepEqual([kept.repos.map(r => r.name), kept.records.map(r => r.repo)], [['o/r', 'o/opened', 'o/gone'], ['o/r', 'o/opened', 'o/gone']]);
});

test('--public-only leaves private repositories out of the history and the log too', async t => {
	const { file } = configFolder(t, { 'history.json': HISTORY, 'config.json': {} });
	const original = { fetch: globalThis.fetch, token: process.env.COPILOT_COST_TOKEN };
	t.after(() => {
		globalThis.fetch = original.fetch;
		if (original.token === undefined) delete process.env.COPILOT_COST_TOKEN; else process.env.COPILOT_COST_TOKEN = original.token;
	});
	process.env.COPILOT_COST_TOKEN = 'ghp_test';
	globalThis.fetch = async url => {
		const { pathname } = new URL(url);
		const routes = {
			'/repos/o/r': { full_name: 'o/r', private: false },
			'/repos/o/r/pulls': [],
			'/repos/o/r/actions/workflows': { workflows: [] },
			'/repos/o/closed': { full_name: 'o/closed', private: true },
		};
		return routes[pathname] ? Response.json(routes[pathname]) : new Response('', { status: 404 });
	};
	const run = async (names, ...flags) => {
		const log = [];
		const repos = names.flatMap(repo => ['--repo', repo]);
		await main([...repos, '--config', file('config.json'), '--merge', file('history.json'), '--out', file('out.json'), ...flags], m => log.push(m));
		return { data: JSON.parse(fs.readFileSync(file('out.json'), 'utf8')), output: fs.readFileSync(file('out.json'), 'utf8') + log.join('\n') };
	};
	const all = ['o/r', 'o/closed', 'o/gone'];
	const { data, output } = await run(all, '--public-only');
	assert.deepEqual([data.repos.map(r => r.name), data.records.map(r => r.repo)], [['o/opened', 'o/r'], ['o/r', 'o/opened']]);
	for (const name of ['hidden', 'unknown', 'closed', 'gone', 'unlisted']) assert.ok(!output.includes(`o/${name}`), name);
	const alone = await run(['o/r'], '--public-only');
	for (const name of ['hidden', 'unknown', 'unlisted']) assert.ok(!alone.output.includes(`o/${name}`), `${name}, which this scan does not read`);
	assert.equal((await run(all)).data.records.length, HISTORY.records.length, 'without the flag everything stays');
});

test('an agentic workflow is only free when its model jobs were skipped, or nothing ran', async () => {
	const gate = job(1, { name: 'activation' });
	const agent = (name, over) => job(2, { name, ...over });
	const skipped = { conclusion: 'skipped' };
	const run = (...jobs) => ownRun(jobs, { 1: null, 2: 5 }, 'own.lock.yml');
	for (const name of ['agent', 'detection', 'agent (linux)', 'review / agent', 'review / agent (a, b)', 'renamed']) {
		assert.deepEqual((await run(gate, agent(name))).result, [5, null], `${name} ran`);
	}
	for (const name of ['agent', 'agent (linux)', 'review / agent']) {
		assert.equal((await run(gate, agent(name, skipped))).source, 'no-model-call', `${name} was skipped`);
	}
	assert.deepEqual((await run(gate, agent('renamed', skipped))).result, [null, 'no-usage-reported'], 'no known model job');
	assert.deepEqual((await run(gate, agent('agent (linux)'), job(3, { name: 'agent (windows)', ...skipped }))).result, [5, null]);
	assert.equal((await run(agent('renamed', skipped))).source, 'no-model-call');
	assert.equal((await run()).source, 'no-model-call');
});

test('a workflow that runs the Copilot CLI with GH_TOKEN is found without configuration', async () => {
	const scan = command => collect(async url => {
		const { pathname } = new URL(url);
		if (pathname.endsWith('/logs')) return new Response('Copilot usage:\n  total: 1 input, 1 output, 0 cache-read, 0 cache-write, 5 AI credits\n');
		if (pathname.includes('/contents/')) return new Response(`jobs:\n  a:\n    steps:\n      - name: Ask\n        env:\n          GH_TOKEN: x\n        run: ${command}\n`);
		const routes = {
			'/repos/o/r': { private: false },
			'/repos/o/r/pulls': [],
			'/repos/o/r/actions/workflows': { workflows: [{ id: 9, name: 'Own', path: '.github/workflows/own.yml', state: 'active' }] },
			'/repos/o/r/actions/workflows/9/runs': { workflow_runs: [{ id: 7, status: 'completed', conclusion: 'success', event: 'schedule', created_at: '2026-12-10T10:00:00Z', head_sha: 's', html_url: 'u' }] },
			'/repos/o/r/actions/runs/7/jobs': { jobs: [job(1)] },
		};
		return routes[pathname] ? Response.json(routes[pathname]) : new Response('', { status: 404 });
	}, false).then(({ records }) => records.map(r => r.aic));
	assert.deepEqual(await scan('copilot -p hi'), [5]);
	assert.deepEqual(await scan('gh pr edit 1 --add-reviewer copilot'), []);
});

/** Scans one run of a workflow that GitHub adds itself. `copilot` answers the Copilot API by path. */
async function dynamicRun(path, { log = '', jobs = [job(1)], copilot = {}, user = true, previous } = {}) {
	const calls = [];
	const { records } = await collect(async url => {
		const { origin, pathname } = new URL(url);
		calls.push(pathname);
		if (origin === COPILOT) {
			if (copilot[pathname] === 500) return new Response('', { status: 400 });
			return copilot[pathname] ? Response.json(copilot[pathname]) : new Response('', { status: 404 });
		}
		if (pathname.endsWith('/logs')) return log === null ? new Response('', { status: 410 }) : new Response(log);
		const routes = {
			'/repos/o/r': { private: false },
			'/repos/o/r/pulls': [],
			'/repos/o/r/actions/workflows': { workflows: [{ id: 9, name: 'Dynamic', path, state: 'active' }] },
			'/repos/o/r/actions/workflows/9/runs': { workflow_runs: [{ id: 7, status: 'completed', conclusion: 'success', event: 'dynamic', created_at: '2026-12-08T10:00:00Z', head_branch: 'b', head_sha: 's', html_url: 'u' }] },
			'/repos/o/r/actions/runs/7/jobs': { jobs },
		};
		return routes[pathname] ? Response.json(routes[pathname]) : new Response('', { status: 404 });
	}, user, { previous: new Map((previous ?? []).map(r => [r.id, r])) });
	return { record: records[0], records, calls };
}
const SESSION = '6c07a900-3d67-4786-bec5-c1e52f87fa5d';
const OTHER = '11111111-3d67-4786-bec5-c1e52f87fa5d';
const AGENT = 'dynamic/copilot-swe-agent/copilot';
const agentLog = `x   COPILOT_AGENT_SESSION_ID: ${SESSION}\nx   COPILOT_AGENT_RESUME_SESSION_ID: \nx   COPILOT_AGENT_SESSION_ID: ${SESSION}\n`;
const agentApi = (usage, over) => ({
	[`/agents/sessions/${SESSION}`]: { id: SESSION, task_id: 't1', workflow_run_id: 7, model: 'x:gpt', ...over },
	'/agents/tasks/t1': { sessions: [{ id: OTHER, usage: { type: 'ai_credits', amount: 5e9 } }, { id: SESSION, model: 'x:gpt[ReasoningEffort=high]', usage }] },
});
const USAGE = { type: 'ai_credits', amount: 9660332500 };

test('the cost of an agent run without a pull request is found by the session in its log', async () => {
	const { record, records, calls } = await dynamicRun(AGENT, { log: agentLog, copilot: agentApi(USAGE) });
	assert.equal(records.length, 1);
	assert.deepEqual([record.id, record.kind, record.pr, record.aic, record.costSource, record.reason], ['run:7', 'cloud-agent', null, 9.660333, 'agent-task', null]);
	assert.deepEqual(record.models, [{ model: 'gpt', effort: 'high', aic: 9.660333 }]);
	assert.equal(calls.filter(c => c.startsWith('/agents/sessions/')).length, 1, 'the same id is read once');
	assert.ok(!('session' in record));
	const review = await dynamicRun('dynamic/agents/copilot-pull-request-reviewer', { log: agentLog, copilot: agentApi(USAGE, { resource_type: 'pull', resource_number: 3 }) });
	assert.deepEqual([review.record.pr, review.record.aic, review.record.review], [3, 9.660333, null]);
});

test('a session in the log only counts when GitHub ties it to the run, and never as a guess', async () => {
	const result = async options => { const { record } = await dynamicRun(AGENT, { log: agentLog, ...options }); return [record.aic, record.reason]; };
	assert.deepEqual(await result({ copilot: agentApi(USAGE, { workflow_run_id: 8 }) }), [null, 'no-usage-reported'], 'the session of another run');
	assert.deepEqual(await result({ copilot: {} }), [null, 'no-usage-reported'], 'an unknown session');
	assert.deepEqual(await result({ copilot: agentApi(undefined) }), [null, 'not-in-api']);
	assert.deepEqual(await result({ copilot: { ...agentApi(USAGE), '/agents/tasks/t1': 500 } }), [null, 'read-failed']);
	assert.deepEqual(await result({ log: null, copilot: agentApi(USAGE) }), [null, 'expired']);
	assert.deepEqual(await result({ user: false, copilot: agentApi(USAGE) }), [null, 'no-user-token']);
	const both = `${agentLog}COPILOT_AGENT_SESSION_ID: ${OTHER}\n`;
	const second = { [`/agents/sessions/${OTHER}`]: { id: OTHER, task_id: 't2', workflow_run_id: 7 } };
	assert.deepEqual(await result({ log: both, copilot: { ...agentApi(USAGE), ...second } }), [null, 'not-in-api'], 'a part of the cost is not the cost');
	const priced = { '/agents/tasks/t2': { sessions: [{ id: OTHER, usage: { type: 'ai_credits', amount: 1e9 } }] } };
	assert.deepEqual(await result({ log: both, copilot: { ...agentApi(USAGE), ...second, ...priced } }), [10.660333, null]);
});

test('stored agent runs without a cost are searched for their session once', async () => {
	const { record } = await dynamicRun(AGENT, { log: agentLog, copilot: agentApi(USAGE) });
	const { sessionChecked, ...rest } = record;
	const stored = { ...rest, aic: null, models: [], costSource: 'none', reason: 'no-usage-reported' };
	const again = previous => dynamicRun(AGENT, { log: agentLog, copilot: agentApi(USAGE), previous: [previous] });
	assert.equal((await again(stored)).record.aic, 9.660333);
	const checked = await again({ ...stored, sessionChecked: true });
	assert.deepEqual([checked.record.aic, checked.calls.some(c => c.endsWith('/jobs'))], [null, false]);
	const nightly = await dynamicRun(AGENT, { user: false, previous: [stored] });
	assert.deepEqual([nightly.record.reason, nightly.calls.some(c => c.endsWith('/jobs'))], ['no-usage-reported', false], 'needs the user token');
});

test('a code quality run is only free when all its steps are known CodeQL steps', async () => {
	const names = ['Set up job', 'Checkout repository', 'Setup proxy for registries', 'Initialize CodeQL', 'Perform CodeQL Analysis', 'Post Initialize CodeQL', 'Complete job'];
	const codeql = (extra = []) => [job(1, { steps: [...names, ...extra].map(name => ({ name, conclusion: 'success' })) })];
	const scan = async options => (await dynamicRun('dynamic/github-code-quality/codeql', options)).record;
	const result = async options => { const r = await scan(options); return [r.aic, r.costSource, r.reason]; };
	const free = [0, 'no-model-call', null];
	assert.deepEqual(await result({ jobs: codeql() }), free);
	assert.deepEqual(await result({ jobs: codeql(), log: null }), free, 'also when the log is gone');
	assert.deepEqual(await result({ jobs: codeql(['Suggest fixes']) }), [null, 'none', 'no-usage-reported']);
	assert.deepEqual(await result({ jobs: [...codeql(), job(2, { name: 'Adjust Configuration', steps: [] })] }), [null, 'none', 'no-usage-reported'], 'a job without steps says nothing');
	const log = 'Copilot usage:\n  total: 1 input, 1 output, 0 cache-read, 0 cache-write, 2 AI credits\n';
	assert.deepEqual(await result({ jobs: codeql(), log }), [2, 'usage-log', null]);
	const { modelCallChecked, ...old } = await scan({ jobs: codeql() });
	const previous = [{ ...old, aic: null, costSource: 'none', reason: 'no-usage-reported' }];
	assert.deepEqual(await result({ jobs: codeql(), previous }), free, 'stored before this check');
});

test('post sends JSON, only to the origin of its token', async () => {
	const seen = [];
	const fetchFn = async (url, { method, body }) => { seen.push([url, method, body]); return new Response(null, { status: url.endsWith('/no') ? 403 : 204 }); };
	const client = createClient(async () => 't', { fetchFn, sleep: async () => {} });
	await client.post('/repos/o/r/x', { a: 1 });
	assert.deepEqual(seen, [['https://api.github.com/repos/o/r/x', 'POST', '{"a":1}']]);
	await assert.rejects(client.post('/no', {}), /^HttpError: POST \/no: HTTP 403$/);
	await assert.rejects(client.post('https://example.com/x', {}), /only for/);
	assert.equal(seen.length, 2);
});
