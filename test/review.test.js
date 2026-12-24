import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewChoice } from '../.github/skills/copilot-cost-discovery/lib/review.mjs';
import { effortSequence, reviewChoices, reviewersLabel } from '../.github/skills/copilot-cost-discovery/lib/rollup.mjs';

const session = info => ({ event_identifiers: ['other:1', `gh.ccra.v1:${JSON.stringify(info)}`] });
const setup = {
	model: 'gpt-6.1-sol[ReasoningEffort=xhigh]',
	ensemble_config: JSON.stringify([
		{ role: 'general', count: 4 },
		{ role: 'general', model: 'claude-opus-5.5[ReasoningEffort=xhigh]', count: 2 },
		{ role: 'dream_reviewer', model: 'gpt-6-luna[ReasoningEffort=xhigh]' },
	]),
	agentic_aggregation: { model_name: 'gpt-6-astra[ReasoningEffort=medium]' },
};
const routed = {
	agent_metadata: { review_effort_level: 'high' },
	review_effort_level: 'auto',
	effort_router_model: 'gpt-6-luna',
	effort_router_copilot_usage: JSON.stringify({ ccra_router_snapshot: { before: { model: 'other' }, effective: setup } }),
};

test('reviewChoice reads the level, the router and every reviewer model', () => {
	const choice = reviewChoice(session(routed));
	assert.deepEqual([choice.level, choice.adaptive, choice.router], ['max', true, 'gpt-6-luna']);
	assert.deepEqual(choice.combinedBy, { model: 'gpt-6-astra', effort: 'medium' });
	assert.equal(reviewersLabel(choice), '4× gpt-6.1-sol (xhigh), 2× claude-opus-5.5 (xhigh), 1× gpt-6-luna (xhigh)');
});

test('reviewChoice keeps a fixed level apart from Adaptive', () => {
	assert.deepEqual(reviewChoice(session({ review_effort_level: 'medium' })), { level: 'balanced', adaptive: false, router: null, reviewers: [], combinedBy: null });
});

test('reviewChoice does not guess when the data is missing or different', () => {
	for (const s of [{}, null, { event_identifiers: 'x' }, { event_identifiers: ['gh.ccra.v1:{broken'] }, { event_identifiers: ['gh.ccra.v1:null'] }, session({ review_effort_level: 'auto' }), session({ review_effort_level: 'new-level' })]) {
		assert.equal(reviewChoice(s), null);
	}
	const odd = reviewChoice(session({ ...routed, effort_router_copilot_usage: '{"ccra_router_snapshot":{"effective":{"ensemble_config":"[{}]"}}}' }));
	assert.deepEqual([odd.level, odd.reviewers, odd.combinedBy], ['max', [], null]);
});

const data = { creditUsd: 0.01, actionsMinuteUsd: { linux: 0.006 }, repos: [{ name: 'o/r', private: false }] };
const review = (level, aic, minute, over) => ({
	repo: 'o/r', kind: 'code-review', pr: 1, createdAt: `2026-12-10T10:${minute}:00Z`, aic, models: [], actionsMinutes: 0, runnerOs: 'linux',
	review: level && { level, adaptive: true, reviewers: [{ model: level, effort: 'high', count: 1 }], combinedBy: null }, ...over,
});

test('reviewChoices compares shares over the reviews with a known cost', () => {
	const choices = reviewChoices([review('max', 900, 10), review('lite', 25, 11), review('balanced', 75, 12), review('lite', null, 13), review(null, null, 15), review('max', 1, 14, { kind: 'other-agent' })], data);
	assert.deepEqual([choices.reviews, choices.priced, choices.recorded, choices.adaptive], [5, 3, 4, 4]);
	assert.deepEqual(choices.levels.map(l => [l.level, l.reviewShare, l.costShare]), [['lite', 1 / 3, 0.025], ['balanced', 1 / 3, 0.075], ['max', 1 / 3, 0.9], [null, 0, null]]);
	assert.deepEqual(reviewChoices([review('max', null, 10)], data).levels.map(l => [l.reviewShare, l.costShare]), [[1, null]]);
});

test('reviewChoices lists different reviewer models of one level apart', () => {
	const other = review('max', 10, 11);
	other.review = { ...other.review, reviewers: [{ model: 'new', effort: null, count: 2 }] };
	const { levels, setups } = reviewChoices([review('max', 1, 10), other], data);
	assert.deepEqual([levels.length, setups.map(s => reviewersLabel(s.review))], [1, ['1× max (high)', '2× new']]);
});

test('effortSequence follows the order of the reviews', () => {
	assert.equal(effortSequence([review('balanced', 1, 13), review('max', 1, 10), review('max', 1, 11), review(null, null, 14)]), 'Max ×2, Balanced, not recorded');
	assert.equal(effortSequence([review(null, 1, 10)]), '');
});
