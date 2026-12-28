import assert from 'node:assert/strict';
import test from 'node:test';
import { axisCut, byModel, compareRepos, countStep, filtersFromQuery, findings, forecast, group, legendSources, linearTrend, missingCost, overTime, periodStart, pricedPrs, queryFromFilters, recordCost, repoLabels, reviewTimeline, silentWorkflows, TIMELINE_ORDERS, weekStart } from '../.github/skills/copilot-cost-discovery/lib/rollup.mjs';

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

test('silentWorkflows lists workflows without any cost for the chosen filters', () => {
	const repos = [{ name: 'o/a', blindSpots: [{ workflow: 'W', path: 'w.yml', runs: 3 }] }, { name: 'o/b', blindSpots: [] }];
	const found = [{ repo: 'o/a', workflow: 'W', runs: 3 }];
	assert.deepEqual(silentWorkflows(repos), found);
	assert.deepEqual(silentWorkflows(repos, { repo: 'o/a', sources: new Set(['custom-workflow']) }), found);
	assert.deepEqual(silentWorkflows(repos, { repo: 'o/b' }), []);
	assert.deepEqual(silentWorkflows(repos, { sources: new Set(['code-review']) }), []);
	assert.deepEqual(silentWorkflows(repos, { model: 'm' }), []);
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

test('overTime fills empty periods and marks incomplete ones', () => {
	const weeks = overTime([record()], data, 'week', '2026-11-25T00:00:00Z', data.generatedAt);
	assert.deepEqual(weeks.map(w => [w.start, w.usd, w.partial]), [
		['2026-11-23', 0, true], ['2026-11-30', 0, false], ['2026-12-07', 1, false], ['2026-12-14', 0, true],
	]);
});

test('overTime shows the last 6 months, 12 weeks or 14 days', () => {
	const old = record({ createdAt: '2025-01-01T00:00:00Z' });
	const shown = by => overTime([record(), old], data, by, old.createdAt, '2026-12-17T12:00:00Z');
	const ends = by => { const list = shown(by); return [list.length, list[0].start, list.at(-1).start, list.reduce((sum, p) => sum + p.usd, 0), list.filter(p => p.partial).length]; };
	assert.deepEqual(ends('month'), [6, '2026-07-01', '2026-12-01', 1, 1]);
	assert.deepEqual(ends('week'), [12, '2026-09-28', '2026-12-14', 1, 1]);
	assert.deepEqual(ends('day'), [14, '2026-12-04', '2026-12-17', 1, 1]);
});

test('overTime counts every pull request once per period, also without a known cost', () => {
	const list = [record(), record(), record({ pr: 2, aic: null }), record({ pr: 1, repo: 'o/priv' }), record({ pr: null })];
	const month = overTime(list, data, 'month', '2026-12-01T00:00:00Z', data.generatedAt).at(-1);
	assert.deepEqual([month.pulls, month.prs], [3, 2]);
});

test('periodStart crosses months and years', () => {
	assert.equal(periodStart('2026-01-31T23:00:00Z', 'month', -2), '2025-11-01');
	assert.equal(periodStart('2027-01-01T00:00:00Z', 'week', 1), '2027-01-04');
	assert.equal(periodStart('2026-03-01T10:00:00Z', 'day', -1), '2026-02-28');
});

test('countStep keeps whole numbers within the grid lines', () => {
	assert.deepEqual([[0, 4], [3, 4], [5, 4], [13, 3], [90, 4], [101, 2]].map(([max, lines]) => countStep(max, lines)), [1, 1, 2, 5, 50, 100]);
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

const reviews = (count, over) => Array.from({ length: count }, (_, i) => record({ createdAt: `2026-12-10T10:${String(i).padStart(2, '0')}:00Z`, review: { level: 'balanced' }, ...over }));
const sentences = list => Object.fromEntries(findings(list, data).map(f => [f.id, f.parts.join('')]));

test('findings are sentences about reviews with a known cost', () => {
	const list = [...reviews(9), ...reviews(3, { pr: 2, aic: 900, review: { level: 'max' } }), ...reviews(20, { pr: 3, aic: null })];
	assert.deepEqual(sentences(list), {
		max: '75% of the review cost came from 25% of the reviews: the ones at effort level Max.',
		pull: 'One pull request was reviewed 3 times for $27.00.',
		spread: 'The most expensive review cost $9.00. Half of the reviews cost $1.00 or less.',
	});
	assert.deepEqual(findings(list, data).find(f => f.id === 'pull').pull, { repo: 'o/pub', pr: 2 });
});

test('findings are left out when there is too little data or nothing stands out', () => {
	assert.deepEqual(findings([], data), []);
	assert.deepEqual(findings([record({ aic: null })], data), []);
	assert.deepEqual(sentences(reviews(2, { aic: 5000, review: { level: 'max' } })), {});
	// All the same level and price: only the number of rounds is worth telling.
	assert.deepEqual(Object.keys(sentences(reviews(12, { review: { level: 'max' } }))), ['pull']);
});

test('no total is given for a pull request with a review of unknown cost', () => {
	assert.equal(sentences([...reviews(5), record({ aic: null })]).pull, undefined);
});

test('findings fall back to other runs without reviews', () => {
	const runs = [...reviews(10, { kind: 'agentic-workflow', pr: null }), record({ kind: 'agentic-workflow', pr: null, aic: 1000 })];
	assert.deepEqual(sentences(runs), { spread: 'The most expensive run cost $10.00. Half of the runs cost $1.00 or less.' });
});

test('reviewTimeline keeps reviews in order and unknown costs unknown', () => {
	const list = reviewTimeline([
		record({ createdAt: '2026-12-11T00:00:00Z', aic: null }), record({ createdAt: '2026-12-10T00:00:00Z' }),
		record({ pr: 2, aic: null, createdAt: '2026-12-12T00:00:00Z' }), record({ pr: 3, kind: 'agentic-workflow' }), record({ pr: null }),
	], data);
	assert.deepEqual(list.map(p => [p.pr, p.reviews.map(r => r.aic), p.known, p.usd]), [[1, [100, null], 1, 1], [2, [null], 0, null]]);
	assert.deepEqual([...list].sort(TIMELINE_ORDERS.cost).map(p => p.pr), [1, 2]);
	assert.deepEqual([...list].sort(TIMELINE_ORDERS.newest).map(p => p.pr), [2, 1]);
});

test('the axis is only cut for one value far above the rest', () => {
	assert.equal(axisCut([10, 900, 20, 5]), 30);
	assert.equal(axisCut([10, 50, 20, 5]), null);
	assert.equal(axisCut([900, 850, 5]), null);
	assert.equal(axisCut([900, 0, 5]), null, 'two weeks with a cost need no cut');
	assert.equal(axisCut([]), null);
});

test('filters survive a round trip through the URL and unknown values are ignored', () => {
	const allowed = { period: ['month', 'all', '30'], repo: ['', 'o/a&b'], model: ['', 'm+1'], source: ['code-review', 'cloud-agent'] };
	const none = { period: 'month', repo: '', model: '', source: [] };
	const chosen = { period: '30', repo: 'o/a&b', model: 'm+1', source: ['cloud-agent', 'code-review'] };
	const query = queryFromFilters('?ref=x', chosen);
	assert.equal(query, '?ref=x&period=30&repo=o/a%26b&source=cloud-agent,code-review&model=m%2B1');
	assert.deepEqual(filtersFromQuery(query, allowed), chosen);
	assert.equal(queryFromFilters(query, none), '?ref=x');
	assert.deepEqual(filtersFromQuery('?period=__proto__&repo=%3Cimg%3E&model=x&source=evil,cloud-agent,cloud-agent&%ZZ', allowed), { ...none, source: ['cloud-agent'] });
});

test('without a period in the address it is the current month, and all data has to be asked for', () => {
	const allowed = { period: ['month', 'all', 'last'], repo: [], model: [], source: [] };
	const period = query => filtersFromQuery(query, allowed).period;
	const address = (query, value) => queryFromFilters(query, { period: value, repo: '', model: '', source: [] });
	assert.deepEqual(['', '?period=', '?period=nonsense', '?period=month', '?period=all', '?period=last'].map(period), ['month', 'month', 'month', 'month', 'all', 'last']);
	assert.equal(address('', 'all'), '?period=all');
	assert.equal(address('?period=all', 'all'), '?period=all');
	assert.equal(address('?period=all&ref=x', 'month'), '?ref=x');
});

test('compareRepos only counts reviews with a known cost, highest average first', () => {
	const cheap = over => record({ repo: 'o/priv', review: { level: 'lite' }, ...over });
	const list = compareRepos([
		cheap(), cheap({ aic: 300, review: { level: 'max' } }), cheap({ pr: 2, aic: null }), cheap({ kind: 'agentic-workflow', aic: 9000 }),
		record({ aic: 900, review: null }), record({ repo: 'o/unknown', aic: null }),
	], data);
	assert.deepEqual(list, [
		{ repo: 'o/pub', known: 1, usd: 9, average: 9, prs: 1, perPr: 9, reviewsPerPr: 1, levels: [{ level: null, known: 1, share: 1, costShare: 1, average: 9 }] },
		{ repo: 'o/priv', known: 2, usd: 4, average: 2, prs: 1, perPr: 4, reviewsPerPr: 2, levels: [{ level: 'lite', known: 1, share: 0.5, costShare: 0.25, average: 1 }, { level: 'max', known: 1, share: 0.5, costShare: 0.75, average: 3 }] },
	]);
	const [noPr] = compareRepos([record({ pr: null })], data);
	assert.deepEqual([noPr.average, noPr.perPr, noPr.reviewsPerPr], [1, null, null]);
});

test('repoLabels keeps the owner when two owners use the same name', () => {
	assert.deepEqual([...repoLabels(['a/x', 'b/X', 'a/y', 'a/y']).values()], ['a/x', 'b/X', 'y']);
});

test('the finding about repositories needs enough reviews in each and a clear difference', () => {
	const other = (count, aic) => reviews(count, { repo: 'o/priv', aic });
	assert.equal(sentences([...reviews(10), ...other(10, 240)]).repos, 'On average, a review in priv cost 2.4 times as much as one in pub.');
	assert.equal(sentences([...reviews(10), ...other(9, 240)]).repos, undefined);
	assert.equal(sentences([...reviews(10), ...other(10, 120)]).repos, undefined);
});

test('minutes on different operating systems each have their own price', () => {
	const data = { repos: [{ name: 'o/priv', private: true }, { name: 'o/pub', private: false }], creditUsd: 0.01, actionsMinuteUsd: { linux: 1, windows: 10, macos: 100 } };
	const mixed = { actionsMinutes: 6, minutesByOs: { linux: 3, windows: 2, macos: 1 }, runnerOs: 'macos', aic: 0 };
	assert.equal(recordCost(record({ repo: 'o/priv', ...mixed }), data).actionsUsd, 123);
	assert.equal(recordCost(record({ repo: 'o/pub', ...mixed }), data).actionsUsd, 0);
	assert.equal(recordCost(record({ repo: 'o/priv', actionsMinutes: 6, runnerOs: 'windows' }), data).actionsUsd, 60, 'stored before the split');
});
