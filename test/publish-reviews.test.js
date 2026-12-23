import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyReviews, pushChange, reviewRepos } from '../.github/skills/copilot-cost-discovery/publish-reviews.mjs';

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
