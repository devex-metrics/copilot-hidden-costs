#!/usr/bin/env node
/**
 * Adds the cost of Copilot code reviews to the published report, from your own machine.
 *
 * Only the token of a signed-in user can read that cost, so the workflow cannot do it without storing
 * one. This uses your `gh` login, sends it to GitHub only, and pushes the result to gh-pages.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { mergeRecords, useRepoName } from './discover.mjs';
import { resolveAuth } from './lib/auth.mjs';
import { collectReviews } from './lib/collect.mjs';
import { main as render } from './report.mjs';

const HELP = `Adds Copilot code review costs to the published report, with your gh login.

  node publish-reviews.mjs [options]

  --repo <owner/name>   Repository, repeatable (default: those in the report and in config.json)
  --config <file>       Configuration file (default: config.json)
  --days <n>            Days to look back (default: 90)
  --remote <url>        Repository with the gh-pages branch (default: origin of this clone)
  --dry-run             Write the report to --out and push nothing
  --out <dir>           Folder for --dry-run (default: site)
`;

const PUSH_ATTEMPTS = 4;
const here = path.dirname(fileURLToPath(import.meta.url));

/** Adds the reviews of `results` to the published data. */
export function applyReviews(published, results, now = Date.now()) {
	let data = published;
	for (const { repo } of results) data = useRepoName(data, repo.name);
	const repos = new Map(data.repos.map(r => [r.name, r]));
	for (const { repo } of results) {
		const old = repos.get(repo.name) ?? { retentionDays: null, blindSpots: [], warnings: [], coverageSince: repo.coverageSince };
		repos.set(repo.name, {
			...old,
			name: repo.name,
			private: repo.private,
			coverageSince: old.coverageSince < repo.coverageSince ? old.coverageSince : repo.coverageSince,
			onlyConfigured: false,
			sessionsRead: repo.sessionsRead,
			warnings: [...old.warnings.filter(w => !/agent (session|task)/i.test(w)), ...repo.warnings],
		});
	}
	return {
		...data,
		generatedAt: new Date(now).toISOString(),
		repos: [...repos.values()].sort((a, b) => a.name.localeCompare(b.name)),
		records: mergeRecords(data.records, results.flatMap(r => r.records)),
	};
}

/** Repositories to read: those reported on, except the ones that are only there for one workflow. */
export function reviewRepos(published, configured = []) {
	const names = new Map(published.repos.filter(r => !r.onlyConfigured).map(r => [r.name.toLowerCase(), r.name]));
	for (const name of configured) if (!name.endsWith('/*') && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
	return [...names.values()];
}

/** Runs `change` on the newest gh-pages and pushes; starts over when someone else pushed first. */
export function pushChange({ git, change, attempts = PUSH_ATTEMPTS, log = () => {} }) {
	for (let attempt = 1; ; attempt++) {
		change();
		git('add', '-A');
		git('commit', '-q', '-m', 'Update Copilot code review costs');
		try {
			git('push', '-q', 'origin', 'HEAD:gh-pages');
			return;
		} catch (error) {
			if (attempt >= attempts) throw new Error(`Could not push to gh-pages: ${error.message}`);
			log('gh-pages could not be updated, trying again on its newest version');
			git('fetch', '-q', '--depth', '1', 'origin', 'gh-pages');
			git('reset', '-q', '--hard', 'FETCH_HEAD');
		}
	}
}

const runGit = (args, cwd) => {
	try {
		return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	} catch (error) {
		throw new Error(`git ${args[0]}: ${String(error.stderr || error.message).trim()}`);
	}
};

export async function main(argv, log = message => process.stderr.write(`${message}\n`)) {
	const { values } = parseArgs({
		args: argv,
		options: {
			repo: { type: 'string', multiple: true },
			config: { type: 'string', default: 'config.json' },
			days: { type: 'string', default: '90' },
			remote: { type: 'string' },
			'dry-run': { type: 'boolean' },
			out: { type: 'string', default: 'site' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	if (values.help) { process.stdout.write(HELP); return; }
	const days = Number(values.days);
	if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a positive whole number');
	const since = `${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
	const config = fs.existsSync(values.config) ? JSON.parse(fs.readFileSync(values.config, 'utf8')) : {};

	// Ignores tokens in the environment: this is about the login of the gh CLI.
	const auth = resolveAuth({}, {});
	if (!auth.userClient) throw new Error('The gh CLI uses a token that cannot read review costs. Sign in with `gh auth login` in the browser.');
	const rest = await auth.clientFor();

	const remote = values.remote ?? runGit(['remote', 'get-url', 'origin'], here);
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hidden-costs-'));
	const git = (...args) => runGit(args, work);
	try {
		log(`Reading the published report from ${remote.replace(/\/\/[^@/]*@/, '//')}`);
		runGit(['clone', '-q', '--depth', '1', '--branch', 'gh-pages', '--config', 'core.autocrlf=false', remote, work]);
		const file = path.join(work, 'cost-data.json');
		const read = () => {
			const data = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (data.schemaVersion !== 1) throw new Error(`Unsupported schemaVersion ${data.schemaVersion}`);
			return data;
		};

		let published = read();
		const names = values.repo ?? reviewRepos(published, config.repos);
		const results = [];
		let failures = 0;
		for (const configured of names) {
			try {
				const info = await rest.json(`/repos/${configured}`);
				published = useRepoName(published, info.full_name);
				const known = published.repos.find(r => r.name === info.full_name);
				// Your login sees your private repositories; the published page may not.
				if (info.private && known?.private !== true) { log('A private repository is not in the published report: skipped.'); continue; }
				results.push(await collectReviews({
					rest,
					userClient: auth.userClient,
					info,
					since,
					previous: new Map(published.records.map(r => [r.id, r])),
					lastRead: known?.sessionsRead ?? null,
					log,
				}));
			} catch (error) {
				failures++;
				log(`${configured}: ${error.message}`);
			}
		}
		log(`API calls: ${Object.entries(auth.calls).map(([label, n]) => `${n} with the ${label}`).join(', ')}`);
		if (results.length === 0) throw new Error('No review costs could be read, so nothing was published.');

		const write = out => {
			fs.writeFileSync(file, JSON.stringify(applyReviews(read(), results)));
			render(['--in', file, '--out', out]);
		};
		const reviews = results.flatMap(r => r.records).filter(r => r.kind === 'code-review');
		log(`${reviews.length} code review(s), ${reviews.filter(r => r.aic !== null).length} with cost`);
		if (values['dry-run']) { write(values.out); log('Dry run: nothing was pushed.'); return; }

		const user = await rest.json('/user');
		git('config', 'user.name', user.login);
		git('config', 'user.email', `${user.id}+${user.login}@users.noreply.github.com`);
		pushChange({ git, change: () => write(work), log });
		log('Published to gh-pages.');
		if (failures) throw new Error(`${failures} repository(s) could not be read.`);
	} finally {
		fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch(error => {
		process.stderr.write(`publish-reviews: ${error.message}\n`);
		process.exit(1);
	});
}
