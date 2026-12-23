#!/usr/bin/env node
/** Renders the discovery JSON as one self-contained HTML page. See SKILL.md. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { rollups } from './lib/rollup.mjs';

const lib = name => fs.readFileSync(new URL(`./lib/${name}`, import.meta.url), 'utf8');
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** What the report can and cannot show; kept in the page so readers never need the README. */
function explanation(data) {
	const rows = [
		['Copilot code review', 'Exact AI Credits and model per review', 'Copilot agent task API', 'Needs an OAuth user token. A PAT or GitHub App shows the reviews and their Actions minutes, not their cost'],
		['Agentic workflows (gh-aw)', 'Exact AI Credits per model call, agent plus threat detection', '"usage" artifact of the run', 'Until the artifact expires'],
		['Your own AI workflows', 'Exact AI Credits per model', '"Copilot usage:" block in the job log', 'Only workflows that print the block, until the log expires'],
		['AI security scan', 'Exact AI Credits per model', 'Job log', 'Until the log expires'],
		['Security review on PRs, cloud agent, other agents', 'AI Credits when GitHub reports them', 'Copilot agent task API', 'Needs an OAuth user token. Some sessions have no cost in the API'],
		['Code quality', 'Runs and Actions minutes', 'Actions API', 'CodeQL based runs report no AI Credits'],
	];
	return `<details open><summary>What this report can and cannot show</summary>
<h3>Where each number comes from</h3>
<div class="card scroll"><table><thead><tr><th>Source</th><th>What you see</th><th>Read from</th><th>Limits</th></tr></thead>
<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
<ul>
<li><b>Nothing is estimated except the forecast.</b> A run that reports no cost counts as a run without cost data, never as $0. Totals are therefore a minimum.</li>
<li><b>History depends on retention.</b> GitHub deletes logs and artifacts after the repository's retention period, 90 days by default. The first scan cannot look back further than that. Every scan keeps the costs found earlier, so history grows from the first scan on. If scans stop for longer than the retention period, that gap cannot be filled later.</li>
<li><b>Prices are list prices.</b> 1 AI Credit = $${escapeHtml(data.creditUsd)}. Credits included in your Copilot plan are not subtracted, so this is the value of what was used, not your invoice.</li>
<li><b>Actions minutes</b> are rounded up per job and priced for GitHub-hosted runners in private repositories. They are free in public repositories. Included minutes are not subtracted, and self-hosted runners count as zero.</li>
<li><b>Not included:</b> Copilot in the IDE, chat and the CLI on a developer's machine. GitHub does not link that use to a repository.</li>
</ul></details>`;
}

export function renderHtml(data) {
	// `<` is escaped so a pull request title cannot close the script element.
	const json = JSON.stringify(data).replace(/</g, '\\u003c');
	const script = `${lib('rollup.mjs').replace(/^export /gm, '')}\n${lib('page.js')}`;
	const warnings = data.repos.flatMap(r => r.warnings.map(w => `<li><b>${escapeHtml(r.name)}</b>: ${escapeHtml(w)}</li>`));
	const minute = iso => iso.slice(0, 16).replace('T', ' ');
	const time = minute(data.generatedAt);
	const read = data.repos.map(r => r.sessionsRead?.at).filter(Boolean).sort()[0];
	const reviews = read ? ` Review costs read until ${escapeHtml(minute(read))} UTC: newer reviews may show without a cost.` : '';
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<link rel="icon" href="data:,">
<title>Copilot hidden costs</title>
<style>
${lib('page.css')}</style>
</head>
<body>
<main>
<h1>Copilot hidden costs</h1>
<p class="sub">What GitHub Copilot spends on your repositories outside the editor. Updated ${escapeHtml(time)} UTC.${reviews} Raw data: <a href="cost-data.json">records</a>, <a href="rollups.json">totals</a>.</p>
${warnings.length ? `<div class="note"><b>⚠ Some data is missing</b><ul>${warnings.join('')}</ul></div>` : ''}
<div id="app"><noscript>This report needs JavaScript. The raw data is linked above.</noscript></div>
${explanation(data)}
</main>
<script type="application/json" id="data">${json}</script>
<script type="module">
${script}</script>
</body>
</html>
`;
}

export function main(argv) {
	const { values } = parseArgs({ args: argv, options: { in: { type: 'string' }, out: { type: 'string' } } });
	const out = values.out ?? 'site';
	const data = JSON.parse(fs.readFileSync(values.in ?? 'data/cost-data.json', 'utf8'));
	if (data.schemaVersion !== 1) throw new Error(`Unsupported schemaVersion ${data.schemaVersion}`);
	fs.mkdirSync(out, { recursive: true });
	fs.writeFileSync(path.join(out, 'index.html'), renderHtml(data));
	fs.writeFileSync(path.join(out, 'cost-data.json'), `${JSON.stringify(data, null, 1)}\n`);
	fs.writeFileSync(path.join(out, 'rollups.json'), `${JSON.stringify(rollups(data), null, 1)}\n`);
	fs.writeFileSync(path.join(out, '.nojekyll'), '');
	process.stderr.write(`Wrote ${path.join(out, 'index.html')}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2));
}
