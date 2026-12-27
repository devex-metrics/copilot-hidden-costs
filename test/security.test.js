import assert from 'node:assert/strict';
import test from 'node:test';
import { securityScanCounts, securityScansLabel } from '../.github/skills/copilot-cost-discovery/lib/rollup.mjs';
import { securityScans } from '../.github/skills/copilot-cost-discovery/lib/security.mjs';

const session = (setup, model = 'sweagent-capi:claude-opus-5.5[ReasoningEffort=high]') => ({ model, event_identifiers: ['other:1', `gh.turboscan.v1:${JSON.stringify(setup)}`] });
const both = { run_security_detector: true, xpia_reviewer_enabled: true, xpia_reviewer_model: 'claude-opus-5.5[ReasoningEffort=medium]' };
const PULL = { scan: 'pull-request', model: 'claude-opus-5.5', effort: 'high' };
const APPS = { scan: 'ai-applications', model: 'claude-opus-5.5', effort: 'medium' };

test('securityScans reads both scans of one session, each with its own model', () => {
	assert.deepEqual(securityScans(session(both)), [PULL, APPS]);
	assert.deepEqual(securityScans(session({ run_security_detector: true })), [PULL], 'a session from before the second scan existed');
	assert.deepEqual(securityScans(session({ ...both, run_security_detector: false })), [APPS]);
});

test('securityScans does not guess when the data is missing or different', () => {
	const odd = text => ({ event_identifiers: [`gh.turboscan.v1:${text}`] });
	for (const s of [{}, null, { event_identifiers: 'x' }, { event_identifiers: [null, 'other:1'] }, odd('{broken'), odd('null'), odd('3'), session({}), session({ run_security_detector: 'true', xpia_reviewer_enabled: 1 })]) {
		assert.equal(securityScans(s), null);
	}
	assert.deepEqual(securityScans(session({ ...both, xpia_reviewer_model: undefined }, null)), [{ ...PULL, model: null, effort: null }, { ...APPS, model: null, effort: null }]);
});

test('scans are counted per scan and model, and named as in the settings of GitHub', () => {
	const records = [{ scans: [PULL, APPS] }, { scans: [{ ...PULL, model: 'other', effort: null }] }, { scans: [PULL] }, { scans: null }, {}];
	assert.deepEqual(securityScanCounts(records).map(s => [s.scan, s.model, s.runs]), [['pull-request', 'claude-opus-5.5', 2], ['pull-request', 'other', 1], ['ai-applications', 'claude-opus-5.5', 1]]);
	assert.equal(securityScansLabel(records), 'AI Scan for pull requests ×2: claude-opus-5.5 (high); AI Scan for pull requests: other; Scan for AI applications: claude-opus-5.5 (medium)');
	assert.equal(securityScansLabel([{ scans: [{ ...APPS, model: null }] }]), 'Scan for AI applications: model not recorded');
	assert.equal(securityScansLabel([{}]), '');
});
