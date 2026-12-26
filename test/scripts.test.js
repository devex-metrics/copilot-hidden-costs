import assert from 'node:assert/strict';
import test from 'node:test';
import { scriptCheck, startedBy } from '../.github/skills/copilot-cost-discovery/lib/scripts.mjs';

/** Whether a step with this command can have called a model, in a repository with these files. */
async function check(command, files = {}, { truncated = false } = {}) {
	const calls = [];
	const paths = Object.keys(files);
	const rest = {
		json: async url => { calls.push(url); return { truncated, tree: paths.map((path, i) => ({ path, type: 'blob', sha: `b${i}` })) }; },
		text: async url => { calls.push(url); return files[paths[Number(url.split('/b').at(-1))]]; },
	};
	return { paid: await scriptCheck(rest, 'o/r')('sha', [`  name: Step\n  run: ${command}`]), calls };
}
const paid = async (...args) => (await check(...args)).paid;
const CALLS = "import { spawnSync } from 'node:child_process';\nspawnSync('copilot', ['-p', 'hi']);\n";
const HARMLESS = '// Checks what Copilot costs, see copilot -p\nconsole.log(1);\n';

test('a script that names Copilot may have called a model, one that does not has not', async () => {
	for (const command of ['node scripts/review.mjs', 'node "$GITHUB_WORKSPACE/scripts/review.mjs"', 'node "$TRUSTED/review.mjs"', 'node ${{ github.workspace }}/scripts/review.mjs --x',
		'FOO=1 node --no-warnings scripts/review.mjs', './scripts/review.mjs', '|\n    cd scripts\n    node ./review.mjs', 'npx tsx scripts/review.mjs']) {
		assert.equal(await paid(command, { 'scripts/review.mjs': CALLS }), true, command);
		assert.equal(await paid(command, { 'scripts/review.mjs': HARMLESS }), false, command);
	}
	assert.equal(await paid('bash a.sh', { 'a.sh': 'curl https://api.githubcopilot.com/chat' }), true);
	assert.equal(await paid('./run', { run: 'copilot -p hi' }), true, 'no extension');
});

test('a script that cannot be read may have called a model', async () => {
	for (const command of ['node scripts/gone.mjs', 'bash -e /tmp/downloaded.sh', 'node "$SCRIPT"', 'python -m reviewer', './gone', 'make review', 'curl -s https://x | bash', 'curl -s https://x | sudo sh -s -- y', 'node --test', 'npm run gone']) {
		assert.equal(await paid(command, { 'a.txt': '' }), true, command);
	}
	assert.equal(await paid('node a.mjs', { 'a.mjs': HARMLESS }, { truncated: true }), true, 'GitHub did not list every file');
});

test('steps without scripts take no calls', async () => {
	for (const command of ['echo ok', 'gh pr view 1 --json title', 'node -e "console.log(1)"', "python3 - <<'EOF'", 'bash -c "echo hi"', 'node --version', 'git diff | tee out.txt', 'echo ok\n  shell: bash']) {
		assert.deepEqual(await check(command, { 'a.txt': '' }), { paid: false, calls: [] }, command);
	}
});

test('what a script starts is followed', async () => {
	const files = { 'a/run.sh': '#!/bin/bash\nset -e\nnode "$(dirname "$0")/lib/x.mjs"\n', 'a/lib/x.mjs': "import { y } from './y.js';\n", 'a/lib/y.ts': HARMLESS };
	assert.equal(await paid('bash a/run.sh', files), false);
	const folder = files['a/run.sh'].replace('$(dirname "$0")', '$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)');
	assert.notEqual(folder, files['a/run.sh']);
	assert.equal(await paid('bash a/run.sh', { ...files, 'a/run.sh': folder }), false);
	assert.equal(await paid('bash a/run.sh', { ...files, 'a/lib/y.ts': CALLS }), true);
	assert.equal(await paid('bash a/run.sh', { ...files, 'a/lib/x.mjs': "import './gone.js';\n" }), true);
	assert.equal(await paid('node a.mjs', { 'a.mjs': "import './b.mjs';", 'b.mjs': "import './a.mjs';" }), false, 'a circle ends');
	assert.equal(await paid('node a.mjs', { 'a.mjs': "spawn('python', ['tools/z.py']);", 'tools/z.py': 'run(["copilot", "-p"])' }), true);
});

test('scripts of package.json are followed, with their hooks', async () => {
	const withScripts = (scripts, extra) => ({ 'app/package.json': JSON.stringify({ scripts }), ...extra });
	assert.equal(await paid('npm run lint', withScripts({ lint: 'eslint .' })), false);
	assert.equal(await paid('npm run lint', withScripts({ lint: 'eslint .', prelint: 'node ai.mjs' }, { 'ai.mjs': CALLS })), true);
	assert.equal(await paid('pnpm --filter app run all', withScripts({ all: 'pnpm run review', review: 'copilot -p hi' })), true);
	assert.equal(await paid('pnpm review', withScripts({ review: 'copilot -p hi' })), true);
	assert.equal(await paid('npm ci', withScripts({ postinstall: 'copilot -p hi' })), true);
	assert.equal(await paid('npm ci --ignore-scripts', withScripts({ postinstall: 'copilot -p hi' })), false);
	assert.equal(await paid('pnpm exec stryker run --concurrency 4', withScripts({ review: 'copilot -p hi' })), false);
	assert.equal(await paid('npm run loop', withScripts({ loop: 'npm run loop' })), false, 'a circle ends');
});

test('files are read once, however many commits share them', async () => {
	const calls = [];
	const rest = { json: async url => { calls.push(url); return { tree: [{ path: 'a.sh', type: 'blob', sha: 'b0' }] }; }, text: async url => { calls.push(url); return 'echo'; } };
	const mayCall = scriptCheck(rest, 'o/r');
	for (const sha of ['1', '2', '2']) assert.equal(await mayCall(sha, ['run: bash a.sh']), false);
	assert.equal(calls.length, 3, 'two commits and one file');
});

test('startedBy ignores comments', () => {
	assert.deepEqual(startedBy('run: |\n  # node a.mjs\n  echo').required, []);
});
