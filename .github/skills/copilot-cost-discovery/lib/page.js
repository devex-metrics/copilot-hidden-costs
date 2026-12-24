/* Browser code of the report. Inlined after rollup.mjs, whose functions it uses.
   Names and titles come from repositories, so they only reach the page through textContent. */
/* global REVIEW_LEVELS, average, byModel, effortSequence, forecast, group, isIdle, legendSources, linearTrend, missingCost, modelLabel, pricedPrs, prKey, recordCost, reviewChoices, reviewersLabel, weekStart, weekly */
const data = JSON.parse(document.getElementById('data').textContent);
const now = Date.parse(data.generatedAt);
const DAY_MS = 86_400_000;

/** Fixed order: a source keeps its color whatever the filters show. */
const KINDS = {
	'code-review': ['Copilot code review', 'var(--c1)'],
	'agentic-workflow': ['Agentic workflows (gh-aw)', 'var(--c2)'],
	'custom-workflow': ['Your own AI workflows', 'var(--c3)'],
	'ai-security-scan': ['AI security scan', 'var(--c4)'],
	'security-agent': ['Security review on PRs', 'var(--c5)'],
	'cloud-agent': ['Copilot cloud agent', 'var(--c6)'],
	'other-agent': ['Other agents', 'var(--c7)'],
	'code-quality': ['Code quality', 'var(--c8)'],
};
const kindName = kind => KINDS[kind]?.[0] ?? kind;
/** Repository workflows by their own name; GitHub's built-in ones are all just called "Copilot". */
const sourceName = r => (['agentic-workflow', 'custom-workflow'].includes(r.kind) && r.workflow ? r.workflow : kindName(r.kind));
const REASONS = {
	'no-user-token': 'needs an OAuth user token',
	'not-in-api': 'GitHub reports no cost',
	'no-usage-reported': 'the run did not print its usage',
	'expired': 'logs or artifact expired',
	'read-failed': 'could not be read',
};

const num = (n, digits = 0) => n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const usd = n => `$${num(n, 2)}`;
const day = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthName = key => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function el(tag, props = {}, ...children) {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children.filter(c => c !== null && c !== undefined));
	return node;
}
function svg(tag, attrs = {}, text) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	if (text !== undefined) node.textContent = text;
	return node;
}
const link = (text, href) => /^https:\/\/github\.com\//.test(href ?? '') ? el('a', { href, textContent: text }) : el('span', { textContent: text });
const prLink = (repo, pr, text) => link(text, `https://github.com/${repo}/pull/${pr}`);

// ---------------------------------------------------------------- theme
const browserDark = matchMedia('(prefers-color-scheme: dark)');
const browserTheme = () => (browserDark.matches ? 'dark' : 'light');
const root = document.documentElement;
const themeSwitch = el('button', { className: 'theme', onclick: () => {
	const next = (root.dataset.theme ?? browserTheme()) === 'dark' ? 'light' : 'dark';
	// Back on the browser's own theme there is nothing to override: follow the browser again.
	const own = next === browserTheme();
	if (own) delete root.dataset.theme; else root.dataset.theme = next;
	try {
		if (own) localStorage.removeItem('copilot-hidden-costs-theme'); else localStorage.setItem('copilot-hidden-costs-theme', next);
	} catch { /* storage is blocked: the choice lasts until the page closes */ }
	showTheme();
} }, el('i'), 'Dark theme');
themeSwitch.setAttribute('role', 'switch');
const showTheme = () => themeSwitch.setAttribute('aria-checked', (root.dataset.theme ?? browserTheme()) === 'dark');
browserDark.addEventListener('change', showTheme);
showTheme();
document.getElementById('title-tools').append(themeSwitch);

// ---------------------------------------------------------------- tooltip
const tip = el('div', { className: 'tip', hidden: true });
document.body.append(tip);
function showTip(x, y, title, rows) {
	tip.replaceChildren(el('strong', { textContent: title }), ...rows.map(([color, label, value]) => {
		const key = el('i');
		key.style.borderColor = color;
		return el('div', {}, key, el('span', { textContent: label }), el('b', { textContent: value }));
	}));
	tip.hidden = false;
	const box = tip.getBoundingClientRect();
	tip.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - box.width - 8))}px`;
	tip.style.top = `${Math.max(8, Math.min(y + 14, innerHeight - box.height - 8))}px`;
}
function hover(node, title, rows) {
	node.setAttribute('tabindex', '0');
	node.setAttribute('role', 'img');
	node.setAttribute('aria-label', `${title}: ${rows.map(r => `${r[1]} ${r[2]}`).join(', ')}`);
	node.addEventListener('pointermove', e => showTip(e.clientX, e.clientY, title, rows));
	node.addEventListener('focus', () => { const b = node.getBoundingClientRect(); showTip(b.left + b.width / 2, b.top, title, rows); });
	for (const type of ['pointerleave', 'blur']) node.addEventListener(type, () => { tip.hidden = true; });
}

// ---------------------------------------------------------------- charts
const M = { top: 20, right: 92, bottom: 26, left: 52 };
function frame(width, height, max) {
	const root = svg('svg', { viewBox: `0 0 ${width} ${height}` });
	const raw = (max || 1) / 4;
	const power = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map(f => f * power).find(s => s >= raw);
	const top = Math.ceil((max || 1) / step) * step;
	const y = v => M.top + (height - M.top - M.bottom) * (1 - v / top);
	for (let v = 0; v <= top + step / 2; v += step) {
		root.append(
			svg('line', { x1: M.left, x2: width - M.right, y1: y(v), y2: y(v), class: v === 0 ? 'base' : 'grid' }),
			svg('text', { x: M.left - 8, y: y(v) + 4, 'text-anchor': 'end' }, `$${num(v, step < 1 ? 2 : 0)}`),
		);
	}
	return { root, y, right: width - M.right };
}

/** Columns per week, stacked by `parts`, with an average line and optional trend line. */
function columns(weeks, { wide, parts, avg, trend, tipRows }) {
	const width = wide ? 1180 : 560;
	const height = wide ? 300 : 240;
	const slot = (width - M.left - M.right) / weeks.length;
	const bar = Math.min(24, slot * 0.6);
	const totals = weeks.map(w => parts(w).reduce((sum, p) => sum + p.value, 0));
	const { root, y, right } = frame(width, height, Math.max(...totals, avg ?? 0));
	const every = Math.ceil(weeks.length / (wide ? 16 : 7));
	if (avg !== null) {
		root.append(svg('line', { x1: M.left, x2: right, y1: y(avg), y2: y(avg), class: 'avg' }), svg('text', { x: right + 6, y: y(avg) + 4 }, `Avg ${usd(avg)}`));
	}
	weeks.forEach((week, i) => {
		const x = M.left + slot * i + (slot - bar) / 2;
		const g = svg('g', week.partial ? { class: 'partial' } : {});
		let base = 0;
		const visible = parts(week).filter(p => p.value > 0);
		visible.forEach((part, index) => {
			const y1 = y(base);
			base += part.value;
			const gap = index > 0 ? 2 : 0;
			const h = Math.max(y1 - y(base) - gap, 0.5);
			const r = index === visible.length - 1 ? Math.min(4, h) : 0;
			const yTop = y1 - gap - h;
			const path = svg('path', { d: `M${x},${yTop + h}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + bar - r}Q${x + bar},${yTop} ${x + bar},${yTop + r}V${yTop + h}Z` });
			path.style.fill = part.color;
			g.append(path);
		});
		root.append(g);
		if (i % every === 0) root.append(svg('text', { x: x + bar / 2, y: height - 8, 'text-anchor': 'middle' }, day(week.start)));
		const hit = svg('rect', { x: M.left + slot * i, y: M.top, width: slot, height: height - M.top - M.bottom, class: 'hit' });
		hover(hit, `Week of ${day(week.start)}${week.partial ? ' (incomplete)' : ''}`, tipRows(week));
		root.append(hit);
	});
	if (trend) {
		const full = weeks.map((w, i) => (w.partial ? -1 : i)).filter(i => i >= 0);
		const cx = i => M.left + slot * (i + 0.5);
		const line = svg('line', { x1: cx(full[0]), x2: cx(full.at(-1)), y1: y(Math.max(trend.start, 0)), y2: y(Math.max(trend.end, 0)), class: 'trend', 'pointer-events': 'none' });
		root.append(line);
	}
	return root;
}

/** Cumulative cost this month, with the forecast as a dashed continuation. */
function monthLine(records, outlook) {
	const start = Date.parse(`${outlook.month}-01T00:00:00Z`);
	const end = Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth() + 1, 1);
	const width = 560;
	const height = 240;
	const { root, y, right } = frame(width, height, outlook.projected);
	const x = t => M.left + (right - M.left) * ((t - start) / (end - start));
	const points = [[start, 0]];
	let total = 0;
	for (let t = start; t < now; t += DAY_MS) {
		const stop = Math.min(t + DAY_MS, now);
		for (const r of records) {
			const at = Date.parse(r.createdAt);
			if (at >= t && at < stop) total += recordCost(r, data).usd;
		}
		points.push([stop, total]);
	}
	const d = points.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t)},${y(v)}`).join('');
	const area = svg('path', { d: `${d}L${x(now)},${y(0)}Z`, 'fill-opacity': 0.1 });
	area.style.fill = 'var(--accent)';
	const line = svg('path', { d, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round' });
	line.style.stroke = 'var(--accent)';
	const ahead = svg('line', { x1: x(now), y1: y(total), x2: x(end), y2: y(outlook.projected), 'stroke-width': 2, 'stroke-dasharray': '3 5' });
	ahead.style.stroke = 'var(--accent)';
	const dot = svg('circle', { cx: x(now), cy: y(total), r: 4, 'stroke-width': 2 });
	dot.style.cssText = 'fill:var(--accent);stroke:var(--surface)';
	root.append(area, line, ahead, dot, svg('text', { x: right + 6, y: y(outlook.projected) + 4 }, `≈ ${usd(outlook.projected)}`));
	for (let d1 = 1; d1 <= 31; d1 += 7) {
		const t = start + (d1 - 1) * DAY_MS;
		if (t < end) root.append(svg('text', { x: x(t), y: height - 8, 'text-anchor': 'middle' }, day(t)));
	}
	points.slice(1).forEach(([, value], i) => {
		const t = start + i * DAY_MS;
		const hit = svg('rect', { x: x(t), y: M.top, width: x(t + DAY_MS) - x(t), height: height - M.top - M.bottom, class: 'hit' });
		hover(hit, day(t), [['var(--accent)', 'Spent so far', usd(value)]]);
		root.append(hit);
	});
	return root;
}

/** Sources are buttons that switch a source on or off in the Source filter; `lines` ([label, color, class]) only explain the chart. */
function legend(sources, lines = []) {
	const swatch = (color, className) => {
		const key = el('i', { className });
		key.style.color = color;
		return key;
	};
	const buttons = sources.map(({ kind, pressed, shown }) => {
		const button = el('button', { title: pressed ? 'Remove this source from the filter' : 'Show this source, next to the others you picked', onclick: () => toggleSource(kind) },
			swatch(KINDS[kind][1], shown ? '' : 'off'), kindName(kind), pressed ? el('span', { textContent: ' ✓', ariaHidden: 'true' }) : null);
		button.dataset.kind = kind;
		button.setAttribute('aria-pressed', pressed);
		return button;
	});
	const group = el('div', { className: 'sources' }, ...buttons);
	group.setAttribute('role', 'group');
	group.setAttribute('aria-label', 'Filter by source');
	return el('div', { className: 'legend' }, group, ...lines.map(([label, color, cls]) => el('span', {}, swatch(color, cls), label)));
}

const legendButton = kind => output.querySelector(`.legend button[data-kind="${kind}"]`);
/** The legend shares `chosen` with the Source filter. Without any source left, all are shown. */
function toggleSource(kind) {
	const top = legendButton(kind).getBoundingClientRect().top;
	if (!chosen.delete(kind)) chosen.add(kind);
	render();
	// render() replaced the button: keep keyboard focus and the scroll position on its successor.
	const button = legendButton(kind);
	(button ?? inputs.kind).focus({ preventScroll: Boolean(button) });
	if (button) scrollBy({ top: button.getBoundingClientRect().top - top, behavior: 'instant' });
}
const card = (title, sub, body, wide) => el('section', { className: wide ? 'card wide' : 'card' }, el('h3', { textContent: title }), el('div', { className: 'sub', textContent: sub }), ...body);

// ---------------------------------------------------------------- review effort
/** One hue from light to dark, because the levels are ordered. */
const LEVEL_COLORS = { lite: 'var(--e1)', balanced: 'var(--e2)', max: 'var(--e3)' };
const levelName = level => REVIEW_LEVELS[level] ?? 'Not recorded';
const percent = v => (v > 0 && v < 0.01 ? '<1%' : `${num(100 * v)}%`);

/** Two bars with the same levels: how often each was chosen, and what that cost. */
function effortBars({ levels, priced }) {
	const rows = [[priced ? 'Share of reviews with a known cost' : 'Share of reviews', g => g.reviewShare, g => `${num(priced ? g.known : g.runs)} reviews`], ['Share of their cost', g => g.costShare, g => (g.known ? usd(g.aicUsd) : 'not reported')]];
	const key = el('div', { className: 'legend' }, ...levels.filter(g => rows.some(([, share]) => share(g) > 0)).map(g => {
		const swatch = el('i');
		swatch.style.color = LEVEL_COLORS[g.level] ?? 'var(--axis)';
		return el('span', {}, swatch, levelName(g.level));
	}));
	return [key, ...rows.filter(([, share]) => levels.some(g => share(g) > 0)).map(([title, share, amount]) => {
		const shown = levels.filter(g => share(g) > 0);
		return el('div', { className: 'effort' },
			el('div', {}, el('b', { textContent: title }), el('span', { className: 'sub', textContent: shown.map(g => `${levelName(g.level)} ${percent(share(g))}`).join(' · ') })),
			el('div', { className: 'bar' }, ...shown.map(g => {
				const part = el('div');
				part.style.cssText = `flex-grow:${share(g)};background:${LEVEL_COLORS[g.level] ?? 'var(--axis)'}`;
				hover(part, `${title}: ${levelName(g.level)}`, [[LEVEL_COLORS[g.level] ?? 'var(--axis)', percent(share(g)), amount(g)]]);
				return part;
			})));
	})];
}

function reviewSection(records, add) {
	const choices = reviewChoices(records, data);
	if (!choices.recorded) return;
	const max = choices.levels.find(g => g.level === 'max');
	const adaptive = choices.adaptive ? `GitHub's Adaptive setting let Copilot pick the level itself for ${num(choices.adaptive)} of the ${num(choices.reviews)} reviews. ` : '';
	const share = max?.known ? `Of the ${num(choices.priced)} reviews with a known cost, Max was ${percent(max.reviewShare)} of the reviews and ${percent(max.costShare)} of the cost.` : '';
	add('What Copilot code review chose', `A higher level puts more and stronger models on the same pull request. ${adaptive}${share}`,
		el('div', { className: 'card' }, ...effortBars(choices)),
		table([
			named('Review effort', g => levelName(g.level), g => Object.keys(REVIEW_LEVELS).indexOf(g.level)),
			named('Reviewer models', g => reviewersLabel(g.review) || 'not recorded', g => reviewersLabel(g.review)),
			named('Combined by', g => (g.review?.combinedBy ? modelLabel(g.review.combinedBy) : ''), g => (g.review?.combinedBy ? modelLabel(g.review.combinedBy) : '')),
			n('Reviews', g => g.runs),
			n('Average per review', g => (g.avgAic === null ? null : g.avgAic * data.creditUsd), usd),
			n('Highest review', g => (g.known ? g.maxAic * data.creditUsd : null), usd),
			cost,
			n('Share of review cost', g => g.costShare, percent),
			n('Without cost data', g => g.unknown || null),
		], choices.setups),
		el('p', { className: 'sub', textContent: 'The models are the setup GitHub recorded for the review: 3× means three reviewers on that model. GitHub reports one cost for the whole review, so it cannot be split over these models.' }));
}

// ---------------------------------------------------------------- tables
/** Columns: { title, value(row), sort(row)?, text? }. A header click sorts by that column. */
function table(cols, rows, limit = 10) {
	let sorted = rows;
	let expanded = false;
	let active = null;
	const body = el('tbody');
	const more = el('button', { className: 'more', hidden: rows.length <= limit });
	const draw = () => {
		body.replaceChildren(...(expanded ? sorted : sorted.slice(0, limit)).map(row =>
			el('tr', {}, ...cols.map(c => el('td', { className: c.text ? '' : 'n' }, c.value(row) ?? '')))));
		more.textContent = expanded ? `Show first ${limit}` : `Show all ${rows.length}`;
	};
	const head = el('tr', {}, ...cols.map(c => {
		const button = el('button', { textContent: c.title });
		const th = el('th', { className: c.text ? '' : 'n' }, button);
		button.onclick = () => {
			const direction = active?.th === th ? -active.direction : c.text ? 1 : -1;
			active?.th.removeAttribute('aria-sort');
			active = { th, direction };
			th.setAttribute('aria-sort', direction > 0 ? 'ascending' : 'descending');
			const key = c.sort ?? (row => String(c.value(row) ?? ''));
			sorted = [...rows].sort((a, b) => {
				const [x, y] = [key(a), key(b)];
				return direction * (typeof x === 'string' ? x.localeCompare(y) : (x ?? -1) - (y ?? -1));
			});
			draw();
		};
		return th;
	}));
	more.onclick = () => { expanded = !expanded; draw(); };
	draw();
	if (rows.length === 0) return el('div', { className: 'card sub', textContent: 'Nothing found for these filters.' });
	return el('div', { className: 'card scroll' }, el('table', {}, el('thead', {}, head), body), more);
}
const n = (title, get, format = num) => ({ title, sort: get, value: row => (get(row) === null || get(row) === undefined ? '' : format(get(row))) });
const credits = v => num(v, 1);
/** A group in which no run reported a cost is unknown, not free. */
const hasCost = g => Boolean(g.known || g.usd || !g.unknown);
const cost = { title: 'Cost', sort: g => (hasCost(g) ? g.usd : -1), value: g => (hasCost(g) ? usd(g.usd) : 'not reported') };
const usage = [
	cost,
	n('AI Credits', g => g.aic, credits),
	n('Actions minutes', g => g.actionsMinutes),
	n('Runs', g => g.runs),
	n('Runs without cost data', g => g.unknown || null),
	n('Pull requests', g => g.prs),
	n('Review rounds', g => g.reviews || null),
];
const named = (title, value = g => g.key, sort = g => g.key) => ({ title, text: true, value, sort });

// ---------------------------------------------------------------- filters
const PERIODS = [
	['all', 'Everything collected', () => true],
	['7', 'Last 7 days', t => t >= now - 7 * DAY_MS],
	['30', 'Last 30 days', t => t >= now - 30 * DAY_MS],
	['90', 'Last 90 days', t => t >= now - 90 * DAY_MS],
	['month', 'This month', (t, iso) => iso.slice(0, 7) === data.generatedAt.slice(0, 7)],
	['last', 'Last month', (t, iso) => iso.slice(0, 7) === new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 1, 1)).toISOString().slice(0, 7)],
];
const inputs = {};
/** The chosen sources, empty for all. The Source list and the chart legend both show and change this. */
const chosen = new Set();
const MANY = 'many';
function filter(id, label, options) {
	inputs[id] = el('select', { onchange: () => render() }, ...options.map(([value, text]) => el('option', { value, textContent: text })));
	return el('label', {}, label, inputs[id]);
}
const present = get => [...new Set(data.records.flatMap(get))].sort();
const bar = el('div', { className: 'filters' },
	filter('period', 'Period', PERIODS),
	filter('repo', 'Repository', [['', 'All repositories'], ...present(r => r.repo).map(r => [r, r])]),
	filter('kind', 'Source', [['', 'All sources'], ...present(r => r.kind).map(k => [k, kindName(k)])]),
	filter('model', 'Model', [['', 'All models'], ...present(r => r.models.map(m => m.model)).map(m => [m, m])]),
	el('button', { textContent: 'Reset', onclick: () => { chosen.clear(); for (const s of Object.values(inputs)) s.selectedIndex = 0; render(); } }),
	el('button', { textContent: 'Download CSV', onclick: () => download() }),
);
// The list picks one source; this entry only shows that the legend picked more.
const manyOption = el('option', { value: MANY, hidden: true });
inputs.kind.append(manyOption);
inputs.kind.onchange = () => {
	chosen.clear();
	if (inputs.kind.value) chosen.add(inputs.kind.value);
	render();
};
/** Records for the chosen repository, sources and model; the period is applied separately. */
const scoped = (kinds = chosen) => data.records.filter(r => (!inputs.repo.value || r.repo === inputs.repo.value)
	&& (kinds.size === 0 || kinds.has(r.kind))
	&& (!inputs.model.value || r.models.some(m => m.model === inputs.model.value)));
const inPeriod = records => {
	const test = PERIODS.find(p => p[0] === inputs.period.value)[2];
	return records.filter(r => test(Date.parse(r.createdAt), r.createdAt));
};

function download() {
	const cell = value => {
		const text = String(value ?? '');
		// A leading = + - @ would run as a formula in a spreadsheet.
		return `"${(/^[=+\-@\t]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
	};
	const rows = [['date', 'repository', 'source', 'workflow', 'pull_request', 'title', 'review_effort', 'reviewer_models', 'models', 'ai_credits', 'actions_minutes', 'cost_usd', 'missing_reason', 'url'],
		...inPeriod(scoped()).map(r => [r.createdAt, r.repo, kindName(r.kind), r.workflow, r.pr, r.prTitle, r.review ? levelName(r.review.level) : '', reviewersLabel(r.review), r.models.map(modelLabel).join('; '), r.aic, r.actionsMinutes, recordCost(r, data).usd.toFixed(4), r.reason, r.url])];
	const url = URL.createObjectURL(new Blob([rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
	el('a', { href: url, download: 'copilot-costs.csv' }).click();
	URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------- page
const output = el('div');
document.getElementById('app').append(bar, output);

function tile(label, value, sub, hero) {
	return el('div', { className: hero ? 'card hero' : 'card' }, el('div', { className: 'sub', textContent: label }), el('div', { className: 'value', textContent: value }), el('div', { className: 'sub', textContent: sub }));
}

/** Share of runs that report a cost. Runs that called no model have none to report, so they do not count. */
function costTile(total) {
	const could = total.runs - total.idle;
	return tile('Runs that report a cost', could ? `${num(Math.floor(100 * total.known / could))}%` : 'n/a',
		could ? `${num(total.known)} of ${num(could)} runs.${total.unknown && total.known ? ' Only their AI Credits are in the total, so it is a minimum' : ''}` : 'No run called a model');
}

/** Which runs are not in the total, and why; null when nothing is missing. */
function missingCard(total, records) {
	if (!total.unknown && !total.idle) return null;
	const why = m => `${m.reasons.length > 1 ? 'mostly: ' : ''}${REASONS[m.reasons[0][0]] ?? 'unknown'}`;
	return el('div', { className: 'card missing' },
		el('h3', { textContent: 'AI cost missing from the total' }),
		el('ul', { className: 'sub' },
			...missingCost(records).map(m => el('li', { textContent: `${kindName(m.kind)}: ${num(m.runs)} without a known cost (${why(m)})` })),
			total.idle ? el('li', { textContent: `${num(total.idle)} runs ended before calling a model, so they have no AI cost` }) : null));
}

function render() {
	manyOption.textContent = `${chosen.size} sources`;
	inputs.kind.value = chosen.size > 1 ? MANY : [...chosen][0] ?? '';
	const all = scoped();
	const records = inPeriod(all);
	output.replaceChildren();
	const add = (title, sub, ...nodes) => output.append(el('h2', { textContent: title }), el('p', { className: 'sub', textContent: sub }), ...nodes);
	const sourceItems = legendSources(inPeriod(scoped(new Set())), data, Object.keys(KINDS), chosen);
	if (records.length === 0) {
		output.append(el('div', { className: 'card' }, 'No AI activity found for these filters.', sourceItems.length ? legend(sourceItems) : null));
		return;
	}

	const total = group(records, data, () => 'all')[0];
	const pulls = group(records, data, prKey).sort((a, b) => b.usd - a.usd);
	const outlook = forecast(all, data);
	const reviewed = pulls.filter(p => p.reviews > 0);
	const priced = pricedPrs(records);
	const prCost = pulls.reduce((sum, p) => sum + p.usd, 0);

	output.append(el('div', { className: 'tiles' },
		tile('Total cost', hasCost(total) ? usd(total.usd) : 'not reported', `${usd(total.aicUsd)} AI Credits + ${usd(total.actionsUsd)} Actions minutes`, true),
		tile(`Expected for ${monthName(outlook.month)}`, outlook.projected ? `≈ ${usd(outlook.projected)}` : 'n/a', `${usd(outlook.spent)} so far${outlook.lowConfidence ? '. Rough: under 3 weeks of data' : ''}`),
		tile('Average per pull request', priced ? usd(prCost / priced) : 'n/a', `${num(priced)} of ${num(pulls.length)} pull requests with AI activity have cost data`),
		tile('Copilot review rounds per PR', reviewed.length ? num(total.reviews / reviewed.length, 1) : 'n/a', `${num(total.reviews)} reviews on ${num(reviewed.length)} pull requests`),
		costTile(total),
		missingCard(total, records),
	));

	// Charts
	const covered = data.repos.filter(r => !inputs.repo.value || r.name === inputs.repo.value).map(r => r.coverageSince).sort();
	const first = [covered[0] ?? data.since, records.at(-1).createdAt].sort().at(inputs.period.value === 'all' ? 0 : -1);
	const last = inputs.period.value === 'last' ? records[0].createdAt : data.generatedAt;
	const weeks = weekly(records, data, first, last);
	const full = weeks.filter(w => !w.partial);
	const avg = average(full.map(w => w.usd));
	const trend = linearTrend(full.map(w => w.usd));
	const kinds = Object.keys(KINDS).filter(k => weeks.some(w => w.kinds[k] > 0));
	const peak = full.reduce((a, b) => (b.usd > (a?.usd ?? 0) ? b : a), null);
	const share = peak ? peak.usd / full.reduce((sum, w) => sum + w.usd, 0) : 0;
	const spike = full.length > 1 && share > 0.6 ? ` ${num(100 * share)}% of the cost in those weeks is from the week of ${day(peak.start)}, so read the average, trend and forecast with care.` : '';
	const slope = !trend ? 'A trend line needs four full weeks.'
		: Math.abs(trend.slope) < 0.05 * avg ? 'Trend: roughly flat.'
			: `Trend: ${trend.slope > 0 ? 'up' : 'down'} about ${usd(Math.abs(trend.slope))} per week, over ${full.length} full weeks.`;
	const prAverage = priced ? prCost / priced : null;
	output.append(el('div', { className: 'charts' },
		card('Cost per week', `${slope}${spike} Faded weeks are incomplete and not used for the average or trend. Click sources to show only those, and click one again to remove it.`, [
			legend(sourceItems, [['Average', 'var(--ink-2)', 'line dashed'], ...(trend ? [['Trend', 'var(--ink)', 'line']] : [])]),
			columns(weeks, {
				wide: true, avg, trend,
				parts: w => kinds.map(k => ({ value: w.kinds[k] ?? 0, color: KINDS[k][1] })),
				tipRows: w => [...kinds.filter(k => w.kinds[k] > 0).map(k => [KINDS[k][1], kindName(k), usd(w.kinds[k])]), ['transparent', 'Total', usd(w.usd)]],
			})], true),
		card('Average cost per pull request, by week', 'All AI activity on a pull request, divided by the pull requests with cost data that week. The line is the average over the whole period.', [
			columns(weeks, {
				avg: prAverage, trend: null,
				parts: w => [{ value: w.perPr ?? 0, color: 'var(--accent)' }],
				tipRows: w => [['var(--accent)', 'Per pull request', w.perPr === null ? 'none' : usd(w.perPr)], ['transparent', 'Pull requests', num(w.prs)]],
			})]),
		card(`${monthName(outlook.month)}: spent and expected`, 'The dashed part is the forecast below. The period filter does not apply here.', [monthLine(all, outlook)]),
	));

	reviewSection(records, add);

	add('Forecast to the end of the month', `Spent so far + ${num(outlook.weeksLeft, 1)} weeks left × (average cost per PR × PRs per week + other cost per week). Averages use up to the last 8 weeks and only count PRs with cost data. "Other" is work without a pull request, such as scheduled agentic workflows. It is a straight-line estimate and does not know about holidays, releases or changed settings.`,
		table([
			named('Repository', g => g.repo, g => g.repo),
			n('Spent this month', g => g.spent, usd),
			n('Cost per PR', g => g.costPerPr, usd),
			n('PRs per week', g => g.prsPerWeek, v => num(v, 1)),
			n('Other per week', g => g.otherPerWeek, usd),
			n('Weeks averaged', g => g.weeks, v => num(v, 1)),
			n('Expected month total', g => g.projected, usd),
		], outlook.repos));

	const months = group(records, data, r => r.createdAt.slice(0, 7)).sort((a, b) => b.key.localeCompare(a.key));
	add('Per month', 'Calendar months in UTC.', table([named('Month', g => monthName(g.key)), ...usage], months));
	add('Per week', 'Weeks start on Monday, UTC.', table([named('Week of', g => `${day(g.key)}, ${g.key.slice(0, 4)}`), ...usage],
		group(records, data, r => weekStart(r.createdAt)).sort((a, b) => b.key.localeCompare(a.key)), 6));
	add('Per repository', 'Where the money goes.', table([named('Repository', g => link(g.key, `https://github.com/${g.key}`)), ...usage], group(records, data, r => r.repo).sort((a, b) => b.usd - a.usd)));

	const sources = group(records, data, r => (['agentic-workflow', 'custom-workflow'].includes(r.kind) ? `${r.kind}|${r.repo}|${r.workflow}` : r.kind)).sort((a, b) => b.usd - a.usd);
	add('Compare reviewers and workflows', 'Copilot code review next to agentic workflows and your own AI workflows. Averages only count runs that reported a cost.',
		table([
			named('Source', g => { const [kind, , workflow] = g.key.split('|'); return workflow ?? kindName(kind); }),
			named('Type', g => kindName(g.key.split('|')[0])),
			named('Repository', g => g.key.split('|')[1] ?? 'all', g => g.key.split('|')[1] ?? ''),
			n('Average per run', g => (g.avgAic === null ? null : g.avgAic * data.creditUsd), usd),
			n('Highest run', g => (g.known ? g.maxAic * data.creditUsd : null), usd),
			cost,
			n('Runs', g => g.runs),
			n('Runs without cost data', g => g.unknown || null),
			n('Pull requests', g => g.prs),
			named('Models', g => g.models.join(', '), g => g.models.join(', ')),
		], sources, 12));

	add('Per model', 'AI Credits only. A run that used several models is split over them, except a Copilot code review: GitHub reports its whole cost under one main model, also when other models took part.', table([
		named('Model (reasoning effort)'), n('Cost', g => g.usd, usd), n('AI Credits', g => g.aic, credits), n('Runs', g => g.runs), n('Average per run', g => g.usd / g.runs, usd),
	], byModel(records, data)));

	const efforts = new Map();
	for (const r of records) if (r.pr !== null) efforts.set(prKey(r), [...(efforts.get(prKey(r)) ?? []), r]);
	for (const [key, list] of efforts) efforts.set(key, effortSequence(list));
	const titles = new Map(records.filter(r => r.pr !== null).map(r => [prKey(r), r.prTitle]));
	add('Per pull request', 'Most expensive first. A review round is one Copilot code review.', table([
		named('Pull request', g => { const [repo, pr] = g.key.split('#'); return prLink(repo, pr, `${g.key} ${titles.get(g.key) ?? ''}`); }),
		cost, n('AI Credits', g => g.aic, credits), n('Review rounds', g => g.reviews),
		named('Review effort, in order', g => efforts.get(g.key), g => efforts.get(g.key)), n('All AI runs', g => g.runs),
		n('Runs without cost data', g => g.unknown || null), named('Models', g => g.models.join(', '), g => g.models.join(', ')),
	], pulls));

	add('Every run', 'Newest first.', table([
		{ title: 'Date (UTC)', text: true, value: r => r.createdAt.slice(0, 16).replace('T', ' ') },
		named('Repository', r => r.repo, r => r.repo),
		named('Source', r => link(sourceName(r), r.url), sourceName),
		{ title: 'PR', sort: r => r.pr ?? -1, value: r => (r.pr === null ? '' : prLink(r.repo, r.pr, `#${r.pr}`)) },
		named('Model', r => r.models.map(modelLabel).join(', '), r => r.models.map(modelLabel).join(', ')),
		named('Review effort', r => (r.review ? levelName(r.review.level) : ''), r => (r.review ? levelName(r.review.level) : '')),
		{ title: 'AI Credits', sort: r => r.aic ?? -1, value: r => (r.aic === null ? REASONS[r.reason] ?? 'unknown' : isIdle(r) ? 'no model called' : credits(r.aic)) },
		n('Actions minutes', r => r.actionsMinutes),
		{ title: 'Cost', sort: r => (r.aic === null ? -1 : recordCost(r, data).usd), value: r => (r.aic === null && !recordCost(r, data).usd ? '' : usd(recordCost(r, data).usd)) },
	], records));

	coverage(records, add);
}

/** What the numbers cover, per source and repository, from what the collector actually saw. */
function coverage(records, add) {
	const why = new Map(missingCost(records).map(m => [m.kind, m.reasons]));
	add('What is covered in this data', 'Per source: how many runs reported a cost, and why the rest did not. Runs that ended before calling a model have no cost to report and are left out of the percentage.', table([
		named('Source', g => kindName(g.key)),
		n('Runs', g => g.runs),
		n('Called no model', g => g.idle || null),
		n('With cost data', g => (g.runs > g.idle ? g.known / (g.runs - g.idle) : null), v => `${num(Math.floor(v * 100))}%`),
		named('Why cost is missing', g => [...(why.get(g.key) ?? [])].map(([reason, count]) => `${REASONS[reason] ?? 'unknown'} (${num(count)})`).join('; '), g => g.unknown),
	], group(records, data, r => r.kind).sort((a, b) => b.runs - a.runs)));
	const repos = data.repos.filter(r => !inputs.repo.value || r.name === inputs.repo.value);
	output.append(table([
		named('Repository', r => r.name, r => r.name),
		named('Visibility', r => (r.private === null ? 'unknown' : r.private ? 'private' : 'public'), r => String(r.private)),
		{ title: 'Data since', text: true, value: r => r.coverageSince.slice(0, 10) },
		{ title: 'Logs and artifacts kept', text: true, value: r => (r.retentionDays ? `${r.retentionDays} days` : 'unknown (GitHub default: 90 days)') },
		{ title: 'AI workflows that report no cost', text: true, value: r => r.blindSpots.map(b => `${b.workflow} (${b.runs} runs)`).join(', ') || 'none found' },
	], repos));
}
render();
