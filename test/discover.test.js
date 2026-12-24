import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeRecords, options, parseWorkflows, useRepoName } from '../.github/skills/copilot-cost-discovery/discover.mjs';
import { appJwt, resolveAuth } from '../.github/skills/copilot-cost-discovery/lib/auth.mjs';
import { attributePullRequest, classifyPath, collectRepo, isSettled } from '../.github/skills/copilot-cost-discovery/lib/collect.mjs';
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
