/**
 * Access configuration: a personal access token, a GitHub App, or both.
 *
 * The App is used for repository data (pull requests, workflow runs, logs, artifacts). Copilot
 * agent sessions and tasks only accept user tokens, so per-review cost needs a PAT next to an App.
 */
import { createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createClient, HttpError, REST } from './github.mjs';

const b64url = value => Buffer.from(value).toString('base64url');

export function appJwt(appId, privateKey, now = Math.floor(Date.now() / 1000)) {
	const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
	const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
	const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey, 'base64url');
	return `${header}.${payload}.${signature}`;
}

function ghCliToken() {
	try {
		return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return '';
	}
}

/** App installation tokens (`ghs_`) cannot read Copilot agent sessions. */
export const isUserToken = token => Boolean(token) && !token.startsWith('ghs_');

export function resolveAuth(args, env = process.env, { ghFallback = ghCliToken } = {}) {
	const appId = args['app-id'] || env.COPILOT_COST_APP_ID;
	const keyFile = args['app-private-key-file'];
	const privateKey = keyFile ? fs.readFileSync(keyFile, 'utf8') : env.COPILOT_COST_APP_PRIVATE_KEY;
	if (Boolean(appId) !== Boolean(privateKey)) {
		throw new Error('A GitHub App needs both an app id and a private key.');
	}
	let token = args.token || env.COPILOT_COST_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || '';
	if (!token && !appId) token = ghFallback();
	if (!token && !appId) {
		throw new Error('No credentials: pass --token / COPILOT_COST_TOKEN, or a GitHub App, or run `gh auth login`.');
	}

	const userToken = isUserToken(token) ? token : '';
	const userClient = userToken ? createClient(async () => userToken) : null;

	if (!appId) {
		const client = createClient(async () => token);
		return { mode: 'token', clientFor: async () => client, userClient, listInstallationRepos: null };
	}

	const appClient = createClient(async () => appJwt(appId, privateKey));
	const tokens = new Map();

	async function installationToken(installationId) {
		const cached = tokens.get(installationId);
		if (cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
		const res = await fetch(`${REST}/app/installations/${installationId}/access_tokens`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${appJwt(appId, privateKey)}`,
				Accept: 'application/vnd.github+json',
				'User-Agent': 'copilot-hidden-costs',
			},
		});
		if (!res.ok) throw new HttpError(`Creating an installation token: HTTP ${res.status}`, res.status);
		const body = await res.json();
		tokens.set(installationId, { token: body.token, expires: Date.parse(body.expires_at) });
		return body.token;
	}

	const clients = new Map();
	const installationClient = id => {
		if (!clients.has(id)) clients.set(id, createClient(() => installationToken(id)));
		return clients.get(id);
	};

	return {
		mode: userToken ? 'app+token' : 'app',
		userClient,
		async clientFor(repo) {
			try {
				return installationClient((await appClient.json(`/repos/${repo}/installation`)).id);
			} catch (error) {
				// Not installed there: a token next to the App can still read public repositories.
				if (error.status !== 404 || !token) throw error;
				return createClient(async () => token);
			}
		},
		async listInstallationRepos(owner) {
			const installations = await appClient.all('/app/installations');
			const match = installations.find(i => i.account?.login?.toLowerCase() === owner.toLowerCase());
			if (!match) throw new Error(`The GitHub App is not installed on ${owner}.`);
			return installationClient(match.id).all('/installation/repositories', 'repositories');
		},
	};
}
