import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyReviews, configuredRepos, main, pushChange, remoteRepo, reviewRepos, runGit } from '../.github/skills/copilot-cost-discovery/publish-reviews.mjs';

const session = { id: 'session:s', repo: 'o/Repo', kind: 'code-review', runId: 7, pr: 3, createdAt: '2026-12-10', aic: 5, reason: null, models: [], actionsMinutes: 0 };
const run = { id: 'run:7', repo: 'o/repo', kind: 'code-review', runId: 7, createdAt: '2026-12-10', aic: null, reason: 'no-user-token', models: [], attempt: 1, actionsMinutes: 4, url: 'u' };
const other = { id: 'run:8', repo: 'o/repo', kind: 'agentic-workflow', runId: 8, createdAt: '2026-12-11', aic: 1, reason: null, models: [] };
const sessionsRead = { at: '2026-12-12T00:00:00.000Z', since: '2026-12-01' };
const published = {
	schemaVersion: 1,
	repos: [{ name: 'o/repo', private: false, onlyConfigured: false, coverageSince: '2026-11-01', retentionDays: 90, blindSpots: ['b'], warnings: ['Agent sessions of 2 pull request(s) could not be read.', 'Something else'] }],
	records: [run, other],
};
const result = { repo: { name: 'o/Repo', private: false, coverageSince: '2026-12-01', sessionsRead, warnings: [] }, records: [session] };

test('applyReviews adds the cost, keeps the minutes of the run and leaves the rest alone', () => {
	const data = applyReviews(published, [result]);
	assert.deepEqual(data.records.map(r => [r.id, r.repo, r.aic, r.actionsMinutes]), [['run:8', 'o/Repo', 1, undefined], ['session:s', 'o/Repo', 5, 4]]);
	const [repo] = data.repos;
	assert.deepEqual([data.repos.length, repo.coverageSince, repo.retentionDays, repo.sessionsRead, repo.warnings], [1, '2026-11-01', 90, sessionsRead, ['Something else']]);
});

test('reviewRepos skips repositories that are only there for one workflow', () => {
	const data = { repos: [{ name: 'o/a', onlyConfigured: false }, { name: 'o/b', onlyConfigured: true }] };
	assert.deepEqual(reviewRepos(data), ['o/a']);
	assert.deepEqual(reviewRepos(data, ['O/A', 'o/b', 'o/*']), ['o/a', 'o/b']);
});

test('pushChange repeats the change on top of a push by someone else', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chc-test-'));
	const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	try {
		const [bare, nightly, local] = ['bare', 'nightly', 'local'].map(n => path.join(dir, n));
		run(dir, 'init', '-q', '--bare', '-b', 'gh-pages', bare);
		run(dir, 'clone', '-q', bare, nightly);
		const commit = (file, message) => { fs.writeFileSync(path.join(nightly, file), message); run(nightly, 'add', '-A'); run(nightly, 'commit', '-qm', message); run(nightly, 'push', '-q', 'origin', 'HEAD:gh-pages'); };
		commit('data', 'one');
		run(dir, 'clone', '-q', '--depth', '1', '--branch', 'gh-pages', `file://${bare.replaceAll('\\', '/')}`, local);
		commit('data', 'two');
		const file = path.join(local, 'data');
		const seen = [];
		pushChange({ git: (...args) => run(local, ...args), change: () => { seen.push(fs.readFileSync(file, 'utf8')); fs.appendFileSync(file, '+reviews'); } });
		assert.deepEqual(seen, ['one', 'two']);
		assert.equal(run(bare, 'show', 'gh-pages:data'), 'two+reviews');
		assert.throws(() => pushChange({
			git: name => { if (name === 'push') throw new Error('denied'); }, change: () => {}, attempts: 2,
		}), /denied/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
});

test('remoteRepo only accepts repositories on github.com', () => {
	for (const url of ['https://github.com/o/r.git', 'https://github.com/o/r', 'https://u:secret@github.com/o/r/', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r.git', 'ssh://git@ssh.github.com:443/o/r.git']) {
		assert.equal(remoteRepo(url), 'o/r', url);
	}
	assert.equal(remoteRepo('https://github.com/o/my.site.git'), 'o/my.site');
	for (const url of ['https://gitlab.com/o/r.git', 'https://github.com.evil.example/o/r', 'https://evil.example/github.com/o/r', 'https://github.com/o', 'C:/repos/r', '../r']) {
		assert.equal(remoteRepo(url), null, url);
	}
});

const httpError = status => Object.assign(new Error(`HTTP ${status}`), { status });
const pull = { id: 11, number: 3, title: 't', updated_at: new Date().toISOString(), created_at: new Date().toISOString(), html_url: 'u' };
const info = (name, more = {}) => ({ full_name: name, private: false, default_branch: 'main', permissions: { push: true }, ...more });

/**
 * Runs main() against a bare repository that stands in for github.com/o/site, with a fake API.
 * `repos` holds the answers of /repos/{name}: a repository, or an HTTP status.
 */
async function publish({ args = [], repos = {}, data = published, files, user = { login: 'me', id: 1 }, probe = {}, sessions = () => ({ sessions: [] }), userClient = true, onGit = () => {}, authenticate, dispatch = 204 } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chc-test-'));
	const bare = path.join(dir, 'bare');
	const answer = value => { if (typeof value === 'number') throw httpError(value); return value; };
	const known = { 'o/site': info('o/site'), 'o/repo': info('o/repo'), ...repos };
	const lines = [];
	const clones = [];
	const read = [];
	const posts = [];
	const rest = {
		post: async (url, body) => { posts.push([url, body]); if (dispatch !== 204) throw httpError(dispatch); },
		json: async url => (url === '/user' ? answer(user) : answer(known[url.replace('/repos/', '')] ?? 404)),
		async* pages(url) { read.push(url); yield [pull]; },
	};
	const copilot = { json: async url => (url.includes('/pull/1?') ? answer(probe) : answer(sessions(url))) };
	try {
		runGit(['init', '-q', '--bare', '-b', 'gh-pages', bare]);
		const seed = files ?? { 'cost-data.json': JSON.stringify(data) };
		if (Object.keys(seed).length) {
			const work = path.join(dir, 'seed');
			runGit(['clone', '-q', bare, work]);
			for (const [name, text] of Object.entries(seed)) fs.writeFileSync(path.join(work, name), text);
			runGit(['add', '-A'], work);
			runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'seed'], work);
			runGit(['push', '-q', 'origin', 'HEAD:gh-pages'], work);
		}
		const head = () => { try { return runGit(['rev-parse', '--verify', 'gh-pages'], bare); } catch { return null; } };
		const before = head();
		let error = null;
		await main(['--remote', 'https://me:secret@github.com/o/site.git', ...args.map(a => a.replace('<dir>', dir))], {
			log: message => lines.push(message),
			authenticate: authenticate ?? (() => ({ userClient: userClient ? copilot : null, clientFor: async () => rest, calls: {} })),
			git: (gitArgs, cwd) => {
				if (gitArgs[0] === 'clone') clones.push(gitArgs.at(-1));
				onGit(gitArgs);
				return runGit(['-c', `url.${bare.replaceAll('\\', '/')}.insteadOf=https://me:secret@github.com/o/site.git`, ...gitArgs], cwd);
			},
		}).catch(e => { error = e.message; });
		for (const clone of clones) assert.equal(fs.existsSync(clone), false, 'the temporary clone is removed');
		const output = [...lines, error ?? ''].join('\n');
		assert.doesNotMatch(output, /secret/);
		return { error, output, last: error ?? lines.at(-1), read, posts, pushed: head() !== before,
			changed: before && head() !== before ? runGit(['diff', '--name-only', before, head()], bare).split('\n') : [], wrote: fs.existsSync(path.join(dir, 'out', 'index.html')) };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
}

test('publishes, after saying where, what and as whom', async () => {
	const run = await publish();
	assert.equal(run.error, null);
	assert.equal(run.pushed, true);
	assert.match(run.output, /Will publish to the gh-pages branch of o\/site\. That repository is public[^\n]*\nReads the reviews of o\/repo as me/);
	assert.match(run.last, /^Published to the gh-pages branch of o\/site: the review costs of o\/repo\. The workflow "Copilot cost report" now renders the page/);
});

test('pushes only the data and lets the workflow render the page', async () => {
	const run = await publish({ files: { 'cost-data.json': JSON.stringify(published), 'index.html': 'newer page', 'rollups.json': '{}' } });
	assert.equal(run.error, null);
	assert.deepEqual(run.changed, ['cost-data.json']);
	assert.deepEqual(run.posts, [['/repos/o/site/actions/workflows/cost-report.yml/dispatches', { ref: 'main', inputs: { render_only: 'true' } }]]);
});

test('says that the page is not updated when the workflow cannot be started', async () => {
	const run = await publish({ dispatch: 403 });
	assert.equal(run.pushed, true);
	assert.match(run.error, /^Published .* could not be started: HTTP 403\..*render only/);
	assert.doesNotMatch(run.error, /Nothing was published|Run this again/);
});

test('every check fails before a review is read, and says what to do', async () => {
	const cases = [
		[{ authenticate: () => { throw new Error('No credentials'); } }, /gh auth login/],
		[{ userClient: false }, /cannot read review costs.*gh auth login/],
		[{ user: 401 }, /refused your gh login/],
		[{ probe: 403 }, /login me cannot read review costs/],
		[{ probe: 500 }, /does not answer.*Try again later/],
		[{ args: ['--remote', 'https://gitlab.com/o/r'] }, /not a repository on github\.com/],
		[{ repos: { 'o/site': 404 } }, /cannot find the repository of the remote/],
		[{ repos: { 'o/site': info('o/site', { permissions: { push: false } }) } }, /no push access to o\/site.*--dry-run.*fork/],
		[{ files: {} }, /no gh-pages branch\. Run the workflow/],
		[{ files: { other: 'x' } }, /no cost-data\.json\. Run the workflow/],
		[{ files: { 'cost-data.json': '{' } }, /not valid JSON/],
		[{ files: { 'cost-data.json': '{"schemaVersion":1}' } }, /not a cost report/],
		[{ files: { 'cost-data.json': '{"schemaVersion":2}' } }, /schemaVersion 2.*git pull/],
		[{ onGit: args => { if (args[0] === 'push') throw new Error('git push: denied'); } }, /Git cannot push to o\/site.*gh auth setup-git/],
		[{ args: ['--config', '<dir>/missing.json'] }, /missing\.json does not exist/],
		[{ args: ['--out', 'x'] }, /--out only works with --dry-run/],
		[{ repos: { 'o/repo': 404 } }, /None of the repositories can be read/],
	];
	for (const [options, expected] of cases) {
		const run = await publish(options);
		assert.match(run.error ?? 'no error', expected);
		assert.match(run.error, /Nothing was published\.$/);
		assert.deepEqual([run.read, run.pushed], [[], false], String(expected));
	}
});

test('a dry run needs no push access and pushes nothing', async () => {
	const run = await publish({
		args: ['--dry-run', '--out', '<dir>/out'],
		repos: { 'o/site': info('o/site', { permissions: { push: false } }) },
		onGit: args => assert.notEqual(args[0], 'push'),
	});
	assert.equal(run.error, null);
	assert.deepEqual([run.pushed, run.wrote, run.posts], [false, true, []]);
	assert.match(run.last, /^Dry run: wrote the report to .* and pushed nothing\./);
});

test('publishes what could be read, and still fails when something is missing', async () => {
	const two = { ...published, repos: [...published.repos, { ...published.repos[0], name: 'o/gone' }] };
	const failed = await publish({ data: two, repos: { 'o/gone': 404 } });
	assert.equal(failed.pushed, true);
	assert.match(failed.error, /^Published to the gh-pages branch of o\/site: the review costs of o\/repo\. Not updated, because of the errors above: o\/gone\./);

	const partial = await publish({ sessions: () => 500 });
	assert.equal(partial.pushed, true);
	assert.match(partial.error, /^Published .* Only partly read, see the warnings above: o\/repo\./);

	const dry = await publish({ data: two, repos: { 'o/gone': 404 }, args: ['--dry-run', '--out', '<dir>/out'] });
	assert.deepEqual([dry.pushed, dry.wrote], [false, true]);
	assert.match(dry.error, /pushed nothing.*Not updated.*o\/gone/);
});

test('fails when nothing could be read or the push is refused', async () => {
	const denied = await publish({ sessions: () => 403 });
	assert.equal(denied.pushed, false);
	assert.match(denied.error, /No review costs could be read\. Nothing was published\.$/);

	const refused = await publish({ onGit: args => { if (args[0] === 'push' && !args.includes('--dry-run')) throw new Error('git push: rejected'); } });
	assert.deepEqual([refused.pushed, refused.posts], [false, []]);
	assert.match(refused.error, /Could not push to gh-pages after 4 attempts: git push: rejected\. Nothing was published\.$/);
	assert.doesNotMatch(refused.output, /Published/);
});

test('never prints the names of private repositories', async () => {
	const hidden = { private: true, onlyConfigured: false, coverageSince: '2026-11-01', retentionDays: 90, blindSpots: [], warnings: [] };
	const run = await publish({
		data: { ...published, repos: [...published.repos, { ...hidden, name: 'o/Hidden-A' }, { ...hidden, name: 'o/hidden-b' }] },
		repos: { 'o/site': info('o/site', { private: true }), 'o/Hidden-A': info('o/Hidden-A', { private: true }), 'o/hidden-b': 404 },
	});
	assert.equal(run.pushed, true);
	assert.doesNotMatch(run.output, /hidden|o\/site/i);
	assert.match(run.output, /private repository 2 of 3/);
	assert.match(run.error, /Not updated[^.]*: repository 3 of 3\./);

	const added = await publish({ args: ['--repo', 'o/repo', '--repo', 'o/hidden'], repos: { 'o/hidden': info('o/hidden', { private: true }) } });
	assert.equal(added.error, null);
	assert.doesNotMatch(added.output, /hidden/);
	assert.match(added.last, /Skipped 1 private/);
});

test('configuredRepos uses config.local.json only when it exists', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chc-test-'));
	const cwd = process.cwd();
	try {
		process.chdir(dir);
		fs.writeFileSync('config.json', '{"repos":["o/old"]}');
		assert.deepEqual(configuredRepos(), []);
		assert.throws(() => configuredRepos('config.local.json'), /does not exist/);
		fs.writeFileSync('config.local.json', '{"repos":["o/new","o/*"]}');
		assert.deepEqual(configuredRepos(), ['o/new', 'o/*']);
		fs.writeFileSync('config.local.json', '{"repos":"o/new"}');
		assert.throws(() => configuredRepos(), /must be a list/);
		fs.writeFileSync('config.local.json', '{');
		assert.throws(() => configuredRepos(), /cannot be read/);
	} finally {
		process.chdir(cwd);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('the script exits with 1 when it fails', () => {
	const script = path.resolve('.github/skills/copilot-cost-discovery/publish-reviews.mjs');
	const run = spawnSync(process.execPath, [script, '--config', 'does-not-exist.json'], { encoding: 'utf8' });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /does-not-exist\.json does not exist\. Nothing was published\./);
});
