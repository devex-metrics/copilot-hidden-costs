/**
 * Totals, averages, trend and forecast. Used by Node and inlined into the report page, so this
 * file has no imports and touches neither the file system nor the DOM. All dates are UTC.
 */
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** The forecast averages over at most this many recent weeks. */
export const FORECAST_WEEKS = 8;

/** Monday of the week a timestamp falls in, as `YYYY-MM-DD`. */
export function weekStart(iso) {
	const d = new Date(iso);
	d.setUTCHours(0, 0, 0, 0);
	d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
	return d.toISOString().slice(0, 10);
}

export function modelLabel(m) {
	return m.effort ? `${m.model} (${m.effort})` : m.model;
}

export function recordCost(record, data) {
	const repo = data.repos.find(r => r.name === record.repo);
	// Standard GitHub-hosted runners are free for public repositories.
	const rate = repo && repo.private === false ? 0 : data.actionsMinuteUsd[record.runnerOs] ?? data.actionsMinuteUsd.linux;
	const aicUsd = (record.aic ?? 0) * data.creditUsd;
	const actionsUsd = (record.actionsMinutes ?? 0) * rate;
	return { aicUsd, actionsUsd, usd: aicUsd + actionsUsd };
}

export const prKey = record => (record.pr === null ? null : `${record.repo}#${record.pr}`);

/** The run ended before it could call a model, so it has no cost to report. */
export const isIdle = record => record.costSource === 'no-model-call';

/** Pull requests with at least one known cost: the others would drag averages towards zero. */
export const pricedPrs = records => new Set(records.filter(r => r.pr !== null && r.aic !== null && !isIdle(r)).map(prKey)).size;

/** Totals of `records` per key; records whose key is null are left out. */
export function group(records, data, keyOf) {
	const groups = new Map();
	for (const record of records) {
		const key = keyOf(record);
		if (key === null) continue;
		if (!groups.has(key)) {
			groups.set(key, { key, runs: 0, unknown: 0, idle: 0, reviews: 0, aic: 0, actionsMinutes: 0, aicUsd: 0, actionsUsd: 0, usd: 0, maxAic: 0, prs: new Set(), models: new Set() });
		}
		const g = groups.get(key);
		const cost = recordCost(record, data);
		g.runs++;
		if (record.aic === null) g.unknown++;
		if (isIdle(record)) g.idle++;
		if (record.kind === 'code-review') g.reviews++;
		if (record.pr !== null) g.prs.add(prKey(record));
		for (const m of record.models) g.models.add(modelLabel(m));
		g.aic += record.aic ?? 0;
		g.maxAic = Math.max(g.maxAic, record.aic ?? 0);
		g.actionsMinutes += record.actionsMinutes ?? 0;
		g.aicUsd += cost.aicUsd;
		g.actionsUsd += cost.actionsUsd;
		g.usd += cost.usd;
	}
	return [...groups.values()].map(g => {
		const known = g.runs - g.unknown - g.idle;
		return { ...g, prs: g.prs.size, models: [...g.models].sort(), known, avgAic: known ? g.aic / known : null };
	});
}

/** Runs without a reported cost per kind, most first, with the number of runs per reason. */
export function missingCost(records) {
	const kinds = new Map();
	for (const record of records) {
		if (record.aic !== null) continue;
		const entry = kinds.get(record.kind) ?? { kind: record.kind, runs: 0, reasons: new Map() };
		entry.runs++;
		entry.reasons.set(record.reason, (entry.reasons.get(record.reason) ?? 0) + 1);
		kinds.set(record.kind, entry);
	}
	return [...kinds.values()].sort((a, b) => b.runs - a.runs)
		.map(entry => ({ ...entry, reasons: [...entry.reasons].sort((a, b) => b[1] - a[1]) }));
}

/** Review effort levels of Copilot code review, cheapest first. */
export const REVIEW_LEVELS = { lite: 'Lite', balanced: 'Balanced', max: 'Max' };

export const reviewersLabel = review => (review?.reviewers ?? []).map(m => `${m.count}× ${modelLabel(m)}`).join(', ');

/**
 * Copilot code reviews per effort level and set of reviewer models, cheapest level first. `level` is
 * null for reviews without a recorded level. Both shares only cover reviews with a known cost, so that
 * they can be compared; without any, `reviewShare` covers all reviews.
 */
export function reviewChoices(records, data) {
	const reviews = records.filter(r => r.kind === 'code-review');
	const order = Object.keys(REVIEW_LEVELS);
	const priced = reviews.filter(r => r.aic !== null);
	const cost = priced.reduce((sum, r) => sum + r.aic, 0);
	const summary = keyOf => group(reviews, data, keyOf).map(g => {
		const { review } = reviews.find(r => keyOf(r) === g.key);
		return { ...g, level: review?.level ?? null, review: review ?? null, reviewShare: priced.length ? g.known / priced.length : g.runs / reviews.length, costShare: g.known && cost ? g.aic / cost : null };
	}).sort((a, b) => (order.indexOf(a.level) + 4) % 4 - (order.indexOf(b.level) + 4) % 4 || b.known - a.known || b.runs - a.runs);
	return {
		reviews: reviews.length,
		priced: priced.length,
		recorded: reviews.filter(r => r.review).length,
		adaptive: reviews.filter(r => r.review?.adaptive).length,
		levels: summary(r => r.review?.level ?? ''),
		setups: summary(r => JSON.stringify([r.review?.level, reviewersLabel(r.review), r.review?.combinedBy])),
	};
}

/** Levels of one pull request's reviews in order, such as `Max ×3, Balanced`; empty when none is recorded. */
export function effortSequence(records) {
	const reviews = records.filter(r => r.kind === 'code-review').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	if (!reviews.some(r => r.review)) return '';
	const steps = [];
	for (const { review } of reviews) {
		const name = REVIEW_LEVELS[review?.level] ?? 'not recorded';
		if (steps.at(-1)?.name === name) steps.at(-1).count++; else steps.push({ name, count: 1 });
	}
	return steps.map(s => (s.count > 1 ? `${s.name} ×${s.count}` : s.name)).join(', ');
}

/** AI Credits per model; a run that used several models is split over them. */
export function byModel(records, data) {
	const groups = new Map();
	for (const record of records) {
		if (record.aic === null) continue;
		for (const m of record.models) {
			const key = modelLabel(m);
			const g = groups.get(key) ?? { key, runs: 0, aic: 0, usd: 0 };
			g.runs++;
			g.aic += m.aic ?? 0;
			g.usd += (m.aic ?? 0) * data.creditUsd;
			groups.set(key, g);
		}
	}
	return [...groups.values()].sort((a, b) => b.usd - a.usd);
}

/**
 * Every week from `from` to `to`, empty ones included. `partial` marks weeks the data does not
 * cover fully; those are left out of averages and trends.
 */
export function weekly(records, data, from, to) {
	const byWeek = Map.groupBy ? Map.groupBy(records, r => weekStart(r.createdAt)) : records.reduce((map, r) => {
		const key = weekStart(r.createdAt);
		return map.set(key, [...(map.get(key) ?? []), r]);
	}, new Map());
	const weeks = [];
	for (let t = Date.parse(weekStart(from)); t <= Date.parse(to); t += WEEK) {
		const start = new Date(t).toISOString().slice(0, 10);
		const list = byWeek.get(start) ?? [];
		const kinds = {};
		let usd = 0;
		let prUsd = 0;
		for (const record of list) {
			const cost = recordCost(record, data).usd;
			usd += cost;
			if (record.pr !== null) prUsd += cost;
			kinds[record.kind] = (kinds[record.kind] ?? 0) + cost;
		}
		const prs = pricedPrs(list);
		weeks.push({ start, usd, kinds, prs, perPr: prs ? prUsd / prs : null, partial: t < Date.parse(from) || t + WEEK > Date.parse(to) });
	}
	return weeks;
}

/**
 * Sources to list in the chart legend, in the fixed `order`: `records` is not filtered on source,
 * so the ones left out by the filter stay listed. `selected` is a Set, empty for all sources. Its
 * sources are always there, even when they cost nothing, so the filter can be undone from the legend.
 */
export function legendSources(records, data, order, selected) {
	const paid = new Set(records.filter(r => recordCost(r, data).usd > 0).map(r => r.kind));
	return order.filter(kind => paid.has(kind) || selected.has(kind))
		.map(kind => ({ kind, pressed: selected.has(kind), shown: selected.size === 0 || selected.has(kind) }));
}

export const average = values => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

/** Least-squares line through equally spaced values; null below four points. */
export function linearTrend(values) {
	const n = values.length;
	if (n < 4) return null;
	const mx = (n - 1) / 2;
	const my = average(values);
	let sxy = 0;
	let sxx = 0;
	values.forEach((v, i) => { sxy += (i - mx) * (v - my); sxx += (i - mx) ** 2; });
	const slope = sxy / sxx;
	return { slope, start: my - slope * mx, end: my + slope * mx };
}

/**
 * Expected month total per repository:
 *   spent so far + weeks left x (average cost per PR x PRs per week + other cost per week)
 * "Other" is AI spend without a pull request, such as scheduled agentic workflows. Averages use
 * the last FORECAST_WEEKS weeks, or less when the repository's data starts later.
 */
export function forecast(records, data) {
	const now = Date.parse(data.generatedAt);
	const today = new Date(now);
	const monthStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
	const monthEnd = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1);
	const weeksLeft = (monthEnd - now) / WEEK;
	const repos = [];
	for (const repo of new Set(records.map(r => r.repo))) {
		const own = records.filter(r => r.repo === repo);
		const first = Math.min(...own.map(r => Date.parse(r.createdAt)));
		const from = Math.max(now - FORECAST_WEEKS * WEEK, first);
		const weeks = Math.max((now - from) / WEEK, 1);
		const recent = own.filter(r => Date.parse(r.createdAt) >= from);
		const sum = list => list.reduce((total, r) => total + recordCost(r, data).usd, 0);
		const withPr = recent.filter(r => r.pr !== null);
		const prs = pricedPrs(withPr);
		const costPerPr = prs ? sum(withPr) / prs : 0;
		const prsPerWeek = prs / weeks;
		const otherPerWeek = sum(recent.filter(r => r.pr === null)) / weeks;
		const spent = sum(own.filter(r => Date.parse(r.createdAt) >= monthStart));
		const remaining = weeksLeft * (costPerPr * prsPerWeek + otherPerWeek);
		repos.push({ repo, spent, costPerPr, prsPerWeek, otherPerWeek, weeks, remaining, projected: spent + remaining, lowConfidence: weeks < 3 });
	}
	repos.sort((a, b) => b.projected - a.projected);
	const total = key => repos.reduce((sum, r) => sum + r[key], 0);
	return {
		month: today.toISOString().slice(0, 7),
		weeksLeft,
		spent: total('spent'),
		projected: total('projected'),
		lowConfidence: repos.some(r => r.lowConfidence),
		repos,
	};
}

/** Machine-readable summary, written next to the raw data. */
export function rollups(data) {
	const { records } = data;
	const byCost = list => list.sort((a, b) => b.usd - a.usd);
	const byKey = list => list.sort((a, b) => b.key.localeCompare(a.key));
	return {
		generatedAt: data.generatedAt,
		total: group(records, data, () => 'all')[0] ?? null,
		months: byKey(group(records, data, r => r.createdAt.slice(0, 7))),
		weeks: byKey(group(records, data, r => weekStart(r.createdAt))),
		repos: byCost(group(records, data, r => r.repo)),
		kinds: byCost(group(records, data, r => r.kind)),
		models: byModel(records, data),
		reviewLevels: reviewChoices(records, data).levels.map(({ review, ...level }) => level),
		pulls: byCost(group(records, data, prKey)),
		forecast: forecast(records, data),
	};
}
