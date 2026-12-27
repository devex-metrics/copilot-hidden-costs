/**
 * Which AI security scans GitHub did in one agent session on a pull request, and with which model. One session
 * does both "AI Scan for pull requests" and "Scan for AI applications". GitHub stores its setup with the session, as
 * JSON inside a string. The format is not documented, so anything unexpected is "not recorded" (null).
 */
import { parseModel } from './usage.mjs';

const PREFIX = 'gh.turboscan.v1:';

/** `[{ scan, model, effort }]`, or null when GitHub did not record a scan. `model` is null when only that is missing. */
export function securityScans(session) {
	const identifiers = Array.isArray(session?.event_identifiers) ? session.event_identifiers : [];
	const raw = identifiers.find(id => typeof id === 'string' && id.startsWith(PREFIX));
	let setup = null;
	try {
		setup = raw ? JSON.parse(raw.slice(PREFIX.length)) : null;
	} catch {
		return null;
	}
	const scan = (name, model) => {
		const known = typeof model === 'string' && model ? parseModel(model) : { model: 'unknown' };
		return known.model === 'unknown' ? { scan: name, model: null, effort: null } : { scan: name, model: known.model, effort: known.effort };
	};
	const scans = [
		...(setup?.run_security_detector === true ? [scan('pull-request', session.model)] : []),
		// GitHub's name for it: cross-prompt injection attacks.
		...(setup?.xpia_reviewer_enabled === true ? [scan('ai-applications', setup.xpia_reviewer_model)] : []),
	];
	return scans.length ? scans : null;
}
