import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decodePng, encodePng, PREVIEW, previewDots, previewImage } from '../.github/skills/copilot-cost-discovery/lib/preview.mjs';
import { main, pageAddress, pagesUrl, renderHtml } from '../.github/skills/copilot-cost-discovery/report.mjs';

const review = over => ({ repo: 'o/secret-name', kind: 'code-review', pr: 7, prTitle: 'Secret title', createdAt: '2026-12-10T10:00:00Z', aic: 100, models: [], actionsMinutes: 1, runnerOs: 'linux', review: { level: 'max' }, ...over });
const data = over => ({
	schemaVersion: 1, generatedAt: '2026-12-17T00:00:00Z', since: '2026-12-01T00:00:00Z', creditUsd: 0.01, actionsMinuteUsd: { linux: 0 },
	repos: [{ name: 'o/secret-name', private: false, coverageSince: '2026-12-01', blindSpots: [], warnings: [] }], records: [], ...over,
});
const meta = html => Object.fromEntries([...html.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]*)">/g)].map(m => [m[1], m[2]]));

test('the link preview tells what is in this report, without names from repositories', () => {
	const tags = meta(renderHtml(data({ pageUrl: 'https://me.github.io/costs/', records: Array.from({ length: 4 }, () => review()) })));
	assert.match(tags['og:description'], /^One pull request was reviewed 4 times for \$4\.00\./);
	assert.equal(tags.description, tags['og:description']);
	assert.equal(tags['og:image'], 'https://me.github.io/costs/preview.png');
	assert.equal(tags['twitter:card'], 'summary_large_image');
	assert.ok(!/secret/i.test(Object.values(tags).join()));
	const two = ['o/secret-name', 'o/secret-too'].flatMap((repo, i) => Array.from({ length: 10 }, () => review({ repo, aic: 100 + 300 * i })));
	assert.ok(!/secret/i.test(Object.values(meta(renderHtml(data({ records: two })))).join()), 'also not from the comparison of repositories');
});

test('without a known address there is no image, and no address of someone else', () => {
	const html = renderHtml(data());
	assert.equal(meta(html)['og:image'], undefined);
	assert.equal(meta(html)['twitter:card'], 'summary');
	assert.equal(meta(html)['og:url'], undefined);
});

test('pagesUrl is only known in GitHub Actions on github.com', () => {
	const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'Me/costs' };
	assert.equal(pagesUrl(env), 'https://me.github.io/costs/');
	assert.equal(pagesUrl({ ...env, GITHUB_REPOSITORY: 'Me/me.github.io' }), 'https://me.github.io/');
	assert.equal(pagesUrl({ ...env, GITHUB_SERVER_URL: 'https://ghe.example' }), null);
	assert.equal(pagesUrl({ GITHUB_REPOSITORY: 'Me/costs' }), null);
});

test('pageAddress only accepts https and drops the file and query', () => {
	assert.equal(pageAddress('https://costs.example/a/index.html?x=1#y'), 'https://costs.example/a/');
	assert.equal(pageAddress('https://costs.example/a'), 'https://costs.example/a/');
	for (const bad of ['http://costs.example/', 'javascript:alert(1)', 'https://u:p@costs.example/', 'costs', null, undefined, 5]) assert.equal(pageAddress(bad), null);
});

test('the policy blocks other base addresses and forms', () => {
	assert.match(renderHtml(data()), /Content-Security-Policy" content="default-src 'none';[^"]*base-uri 'none'; form-action 'none'"/);
});

test('the preview only draws pull requests of which every review has a known cost', () => {
	const dots = previewDots(data({ records: [review(), review({ aic: 400, review: null }), review({ pr: 8 }), review({ pr: 8, aic: null })] }));
	assert.equal(dots.length, 2);
	assert.ok(dots[1].radius > 1.9 * dots[0].radius, 'the area follows the cost');
	assert.notDeepEqual(dots[0].color, dots[1].color, 'a review without a level has its own color');
	assert.deepEqual(previewDots(data()), []);
});

test('the preview is a PNG of the promised size', () => {
	const empty = decodePng(previewImage(data()));
	const drawn = decodePng(previewImage(data({ records: [review()] })));
	assert.deepEqual([empty.width, empty.height], [PREVIEW.width, PREVIEW.height]);
	assert.ok(!empty.pixels.equals(drawn.pixels));
});

test('encodePng and decodePng are each other\'s opposite', () => {
	const image = { width: 3, height: 2, pixels: Buffer.from(Array.from({ length: 18 }, (_, i) => i * 14)) };
	assert.deepEqual(decodePng(encodePng(image)), image);
	assert.throws(() => decodePng(Buffer.from('not a png, but long enough')));
});

test('the address is kept in the data, so a later run elsewhere still has it', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-'));
	try {
		const file = path.join(dir, 'in.json');
		fs.writeFileSync(file, JSON.stringify(data()));
		main(['--in', file, '--out', dir, '--url', 'https://costs.example']);
		assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'cost-data.json'), 'utf8')).pageUrl, 'https://costs.example/');
		assert.ok(fs.existsSync(path.join(dir, 'preview.png')));
		assert.throws(() => main(['--in', file, '--out', dir, '--url', 'http://costs.example']), /https/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('the notes say since when code reviews have a cost, and that other sources are not affected', () => {
	const html = renderHtml(data());
	const note = html.match(/<li><b>Code review costs start.*<\/li>/)[0];
	assert.match(note, /early November 2026/);
	assert.match(note, /href="https:\/\/blog\.github\.com\/changelog\/2026-11-06-[a-z-]+\/"/);
	assert.match(note, /Agentic workflows and your own AI workflows are not affected/);
});

test('the notes say that GitHub gives no cost for AI scans on pull requests', () => {
	const row = renderHtml(data()).match(/<tr><td>AI Scan on pull requests<.*?<\/tr>/)[0];
	assert.match(row, /Scan for AI applications/);
	assert.match(row, /GitHub gives no cost/);
});
