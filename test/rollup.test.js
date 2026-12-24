import assert from 'node:assert/strict';
import test from 'node:test';
import { byModel, forecast, group, legendSources, linearTrend, missingCost, pricedPrs, recordCost, weekly, weekStart } from '../.github/skills/copilot-cost-discovery/lib/rollup.mjs';

const data = {
	generatedAt: '2026-12-17T00:00:00Z',
	creditUsd: 0.01,
	actionsMinuteUsd: { linux: 0.006, windows: 0.01, macos: 0.062 },
	repos: [{ name: 'o/pub', private: false }, { name: 'o/priv', private: true }],
};
const record = over => ({ repo: 'o/pub', kind: 'code-review', pr: 1, createdAt: '2026-12-10T10:00:00Z', aic: 100, models: [], actionsMinutes: 10, runnerOs: 'linux', ...over });

test('Actions minutes only cost money in private repositories', () => {
	assert.equal(recordCost(record(), data).usd, 1);
	assert.equal(recordCost(record({ repo: 'o/priv' }), data).usd, 1.06);
});

test('weeks start on Monday, also around new year', () => {
	assert.equal(weekStart('2026-12-20T23:59:59Z'), '2026-12-14');
	assert.equal(weekStart('2027-01-01T00:00:00Z'), '2026-12-28');
});

test('runs without a cost are counted apart and left out of the average', () => {
	const [g] = group([record(), record({ aic: null })], data, () => 'all');
	assert.deepEqual([g.runs, g.unknown, g.reviews, g.prs, g.avgAic], [2, 1, 2, 1, 100]);
});

test('runs that called no model are neither known nor unknown, and do not lower averages', () => {
	const list = [record(), record({ aic: null }), record({ pr: 2, aic: 0, costSource: 'no-model-call' })];
	const [g] = group(list, data, () => 'all');
	assert.deepEqual([g.runs, g.known, g.unknown, g.idle, g.avgAic], [3, 1, 1, 1, 100]);
	assert.equal(pricedPrs(list), 1);
});

test('missingCost counts runs without a cost per kind and reason, most first', () => {
	const none = (kind, reason) => record({ kind, reason, aic: null });
	assert.deepEqual(missingCost([
		record(), none('code-review', 'expired'), none('custom-workflow', 'expired'),
		none('custom-workflow', 'no-usage-reported'), none('custom-workflow', 'no-usage-reported'),
	]), [
		{ kind: 'custom-workflow', runs: 3, reasons: [['no-usage-reported', 2], ['expired', 1]] },
		{ kind: 'code-review', runs: 1, reasons: [['expired', 1]] },
	]);
	assert.deepEqual(missingCost([record()]), []);
});

test('byModel splits a run over its models', () => {
	const models = byModel([record({ models: [{ model: 'a', effort: 'high', aic: 60 }, { model: 'b', effort: null, aic: 40 }] })], data);
	assert.deepEqual(models.map(m => [m.key, m.aic]), [['a (high)', 60], ['b', 40]]);
});

test('weekly fills empty weeks and marks incomplete ones', () => {
	const weeks = weekly([record()], data, '2026-11-25T00:00:00Z', data.generatedAt);
	assert.deepEqual(weeks.map(w => [w.start, w.usd, w.partial]), [
		['2026-11-23', 0, true], ['2026-11-30', 0, false], ['2026-12-07', 1, false], ['2026-12-14', 0, true],
	]);
});

test('the legend keeps sources that are filtered out, in a fixed order', () => {
	const order = ['code-review', 'agentic-workflow', 'code-quality', 'cloud-agent'];
	const records = [record({ kind: 'agentic-workflow' }), record(), record({ kind: 'code-quality', aic: null })];
	const states = selected => legendSources(records, data, order, new Set(selected)).map(s => [s.kind, s.pressed, s.shown]);
	assert.deepEqual(states([]), [['code-review', false, true], ['agentic-workflow', false, true]]);
	assert.deepEqual(states(['agentic-workflow']), [['code-review', false, false], ['agentic-workflow', true, true]]);
	assert.deepEqual(states(['agentic-workflow', 'code-review']), [['code-review', true, true], ['agentic-workflow', true, true]]);
	// Without a cost it is not in the chart, but the active filter still has to be visible.
	assert.deepEqual(states(['code-quality']).at(-1), ['code-quality', true, true]);
});

test('linearTrend needs four points', () => {
	assert.equal(linearTrend([1, 2, 3]), null);
	assert.equal(linearTrend([1, 2, 3, 4]).slope, 1);
});

test('forecast adds cost per PR x PRs per week and other weekly cost', () => {
	// Exactly two weeks of data: PRs 1 and 2 at $2 each, plus $1 of scheduled work.
	const f = forecast([
		record({ createdAt: '2026-12-03T00:00:00Z', pr: 1, aic: 200 }),
		record({ pr: 2, aic: 200 }),
		record({ pr: 3, aic: null, actionsMinutes: 0 }),
		record({ pr: null, kind: 'agentic-workflow', aic: 100 }),
	], data);
	const [repo] = f.repos;
	assert.deepEqual([repo.weeks, repo.costPerPr, repo.prsPerWeek, repo.otherPerWeek], [2, 2, 1, 0.5]);
	assert.equal(f.spent, 5);
	// 15 days left in December.
	assert.ok(Math.abs(f.projected - (5 + (15 / 7) * 2.5)) < 1e-9);
	assert.equal(f.lowConfidence, true);
});
