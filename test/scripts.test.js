import assert from 'node:assert/strict';
import test from 'node:test';
import { childCommands, isUnclear } from '../.github/skills/copilot-cost-discovery/lib/launches.mjs';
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

test('a script that another script starts is followed, with or without a folder in its name', async () => {
	const launchers = {
		'a.mjs': ["execFileSync('node', ['review.mjs'])", "spawn('node', ['--no-warnings', 'review.mjs'], { cwd: dir, stdio: 'inherit' })", 'execSync("node review.mjs")', 'exec(`node ${dir}/review.mjs --x`)',
			"spawnSync(process.execPath, [path.join(__dirname, 'tools', 'review.mjs')])", "spawnSync('node', [__dirname + '/review.mjs'])", "child_process.fork('review.mjs')", "new Worker('review.mjs')",
			"spawn('sh', ['-c', 'cd x && node review.mjs'])", 'await $`node review.mjs`', "execFileSync('node', [fileURLToPath(new URL('./review.mjs', import.meta.url))])", "await exec.exec('node', ['review.mjs'])"],
		'a.py': ["subprocess.run(['node', 'review.mjs'], check=True)", 'subprocess.run(["node", "review.mjs"], cwd="x", env={"A": "b"})', "os.system('node review.mjs')", "Popen(['node', os.path.join(HERE, 'review.mjs')])"],
		'a.rb': ["system('node', 'review.mjs')", "system 'node review.mjs'", 'out = `node review.mjs`'],
		'a.pl': ["system('node review.mjs');"],
	};
	for (const [file, lines] of Object.entries(launchers)) {
		const start = { mjs: 'node', py: 'python', rb: 'ruby', pl: 'perl' }[file.split('.')[1]];
		for (const line of lines) {
			assert.equal(await paid(`${start} ${file}`, { [file]: line, 'tools/review.mjs': CALLS }), true, line);
			assert.equal(await paid(`${start} ${file}`, { [file]: line, 'tools/review.mjs': HARMLESS }), false, line);
			assert.equal(await paid(`${start} ${file}`, { [file]: line }), true, `${line}, not in the repository`);
		}
	}
});

test('a command that is only known at runtime may call a model', async () => {
	for (const line of ['spawnSync(command, args)', "spawn('node', args)", 'execSync(line)', "spawnSync('npm', ['run', 'gone'])", "execFileSync('bash', ['scripts/gone.sh'])"]) {
		assert.equal(await paid('node a.mjs', { 'a.mjs': line }), true, line);
	}
});

test('file names that are only mentioned do not make a script suspect', async () => {
	for (const line of ["spawnSync('git', ['diff', '--', 'gone.js'], { encoding: 'utf8' })", "execFileSync('tsc', ['--outFile', 'out/gone.js'])", "execSync('git status --short')", "fs.writeFileSync('gone.js', '')", '/^(.*)\\.js$/.exec(name)',
		"spawnSync('gh', ['pr', 'view', number])", "console.log('run node')", 'function spawn(command) {}', "spawnSync('node', ['-e', 'console.log(1)'])", "const file = 'review.mjs';"]) {
		assert.equal(await paid('node a.mjs', { 'a.mjs': line }), false, line);
	}
});

test('local modules of Python and Ruby are followed', async () => {
	assert.equal(await paid('python x/a.py', { 'x/a.py': 'import os, review\n', 'x/review.py': "run(['copilot'])" }), true);
	assert.equal(await paid('python x/a.py', { 'x/a.py': 'from .lib.review import go\n', 'x/lib/review.py': "run(['copilot'])" }), true);
	assert.equal(await paid('python x/a.py', { 'x/a.py': 'import os, json\nfrom pathlib import Path\n' }), false);
	assert.equal(await paid('ruby a.rb', { 'a.rb': "require_relative 'review'\n", 'review.rb': "system('copilot')" }), true);
	assert.equal(await paid('ruby a.rb', { 'a.rb': "require_relative 'gone'\n" }), true);
});

test('childCommands copes with code that ends in the middle of a call', () => {
	for (const code of ["spawn('node", 'spawn(', "spawn('node', [path.join('a'", 'spawn({ a: "', 'run(x', 'spawn("a", b = {', 'spawn("a"))', 'spawn("a" +', 'spawn(...', "spawn('a'].b(", 'spawn(a ? ', '$`a']) assert.ok(Array.isArray(childCommands(code, 'a.mjs')), code);
});

test('the command is read from named arguments, lists, paths and aliases', () => {
	const commands = {
		'a.py': {
			"subprocess.run(args=['python', 'review.py'], check=True)": 'python review.py',
			"subprocess.run(check=True, cwd='x', args=('python', 'review.py'))": 'python review.py',
			"asyncio.create_subprocess_shell(cmd='node a.mjs')": 'node a.mjs',
			"os.system(command='node a.mjs')": 'node a.mjs',
			"subprocess.run([sys.executable, str(Path(__file__).resolve().parent / 'review.py')])": 'python $X/review.py',
			"subprocess.run(['node'] + ['a.mjs'])": 'node a.mjs',
			"subprocess.run('node '\n  'a.mjs', shell=True)": 'node a.mjs',
			"subprocess.run('git diff'.split())": 'git diff',
			"subprocess.run(f'node {folder}/a.mjs', shell=True)": 'node $X/a.mjs',
			"subprocess.run('git show %s' % sha, shell=True)": 'git show $X',
			"import subprocess as sp\nsp.run(['node', 'a.mjs'])": 'node a.mjs',
			"from subprocess import run\nrun(['node', 'a.mjs'])": 'node a.mjs',
			"from subprocess import (\n  check_output as out,\n)\nout(['node', 'a.mjs'])": 'node a.mjs',
		},
		'a.mjs': {
			"spawnSync('git', ['diff', ...files], { cwd: a('node', 'b.mjs') })": 'git diff $X',
			"exec('git status', (error, out) => { log('x'); })": 'git status $X',
			"spawn('git', ['log'] as string[])": 'git log',
			"spawn('git', ['log'].concat(args))": 'git log $X',
			"execSync(['git', 'log'].join(' '))": 'git log',
			"import { spawnSync as start } from 'node:child_process';\nstart('node', ['b.mjs'])": 'node b.mjs',
			"const { execFile: start } = require('child_process');\nstart('node', ['b.mjs'])": 'node b.mjs',
			"const start = promisify(execFile);\nawait start('node', ['b.mjs'])": 'node b.mjs',
			"import * as child from 'node:child_process';\nchild.spawnSync('node', ['b.mjs'])": 'node b.mjs',
			"export function main({ start = spawnSync } = {}) {\n  start('node', ['b.mjs']);\n}": 'node b.mjs',
		},
		'a.rb': { "system 'node a.mjs' or exit 1": 'node a.mjs', 'system "node #{dir}/a.mjs"': 'node $X/a.mjs', "system(*%w[node a.mjs])": null, 'x = %x(node a.mjs)': 'node a.mjs' },
		'a.pl': { 'system("node $dir/a.mjs");': 'node $X/a.mjs', "system('node ' . 'a.mjs');": 'node a.mjs', 'my $x = qx{node a.mjs};': 'node a.mjs' },
	};
	for (const [file, lines] of Object.entries(commands)) {
		for (const [code, command] of Object.entries(lines)) {
			const [first] = childCommands(code, file);
			if (command === null) assert.ok(isUnclear(first), code); else assert.equal(first, command, code);
		}
	}
});

test('a call whose program is not clear leaves the cost unknown', async () => {
	const lines = {
		'a.py': ['subprocess.run(get_args())', 'subprocess.run(args=get_args())', 'subprocess.run(args=command)', 'subprocess.run(**options)', "subprocess.run(build('git', 'diff'))", 'subprocess.run([tool, "x"])', "subprocess.run(f'{tool} x', shell=True)",
			"subprocess.run('{} x'.format(tool), shell=True)", "subprocess.run(' '.join(command), shell=True)", "subprocess.run(['bash', '-c', script])", "subprocess.run([sys.executable, '-c', code])", "import subprocess\nstart(subprocess)"],
		'a.mjs': ['execSync(commandForRun())', "execSync(build('git', 'diff'))", "spawnSync(isWindows ? 'npx.cmd' : 'npx', ['tsc'])", "spawnSync('npx', ['--yes', tool])", "spawn('sh', ['-c', line])", "spawn('sh', ['-c', `cd x && ${tool} y`])", "spawnSync('node', ['-e', code])", 'execSync(`${tool} x`)', 'execSync(`cd x && ${tool} y`)',
			"spawn(tools[0], ['x'])", "spawn('git'.replace('git', tool))", 'spawn({ cmd })', "spawnSync('env', ['A=1', tool])", "spawnSync('node', [first ? 'a.mjs' : 'b.mjs'])", "import cp from 'node:child_process';\nstart(cp);"],
		'a.rb': ['system command', 'system(command)', 'system "#{tool} x"', '`#{tool} x`'],
		'a.pl': ['system($command);', 'system "$tool x";'],
	};
	for (const [file, all] of Object.entries(lines)) {
		const start = { mjs: 'node', py: 'python', rb: 'ruby', pl: 'perl' }[file.split('.')[1]];
		for (const line of all) assert.equal(await paid(`${start} ${file}`, { [file]: line }), true, line);
	}
});

test('a clear command with unclear arguments is still free', async () => {
	const lines = {
		'a.py': ["subprocess.run(['git', 'show', get_sha()], check=True, env=make_env('node', 'x.mjs'))", "subprocess.run(args=['gh', 'pr', 'view', number], cwd=folder)", "check_output(['git', *arguments])", "subprocess.run(f'git show {sha}', shell=True)", 'import json\nrun(command)'],
		'a.mjs': ["execSync(`git show ${sha}`)", "spawnSync('git', build('node', 'x.mjs'))", "spawnSync('git', ['commit', '-m', `a; ${text}`])", "class A {\n  exec(command) {\n    return 1;\n  }\n}", '/a/.exec(line)', "import { spawnSync } from 'node:child_process';\nspawnSync('git', ['diff']);"],
		'a.rb': ['system "git show #{sha}"', "puts 'a system of files'"],
	};
	for (const [file, all] of Object.entries(lines)) {
		const start = { mjs: 'node', py: 'python', rb: 'ruby' }[file.split('.')[1]];
		for (const line of all) assert.equal(await paid(`${start} ${file}`, { [file]: line }), false, line);
	}
});

test('modules that Python imports by name are followed', async () => {
	const review = "run(['copilot'])";
	const run = (code, files) => paid('python x/a.py', { 'x/a.py': `${code}\n`, ...files });
	for (const [code, file] of [['from pkg import review', 'x/pkg/review.py'], ['from pkg import other, review as r', 'x/pkg/review.py'], ['from pkg import (\n  other,  # first\n  review,\n)', 'x/pkg/review.py'], ['from pkg import review', 'pkg/review/__init__.py'],
		['from . import review', 'x/review.py'], ['from .. import review', 'review.py'], ['from ..lib import review', 'lib/review.py'], ['from .lib.review import go', 'x/lib/review.py'], ['import pkg.review', 'x/pkg/review.py'], ['import pkg.sub.other', 'x/pkg/__init__.py'], ['from . import go', 'x/__init__.py']]) {
		assert.equal(await run(code, { [file]: review }), true, code);
		if (!code.includes('sub')) assert.equal(await run(code, { [file]: 'x = 1' }), false, `${code}, harmless`);
	}
	assert.equal(await run('from . import gone'), true, 'its own module is missing');
	assert.equal(await run('from ..lib import review', { 'x/lib/review.py': 'x = 1' }), true, 'the dots count');
	assert.equal(await run('from . import name', { 'x/__init__.py': 'name = 1' }), false, 'a name of the package');
	assert.equal(await run('from yaml import load\nimport os.path'), false, 'a package that is not here');
});

test('code that is made to keep the scan busy leaves the cost unknown', { timeout: 60_000 }, () => {
	const many = (text, length = 400_000) => text.repeat(length / text.length);
	const unknown = {
		'a.js': [`spawn(/${many('[]')}\n`, `spawn(${many('(')}`, `spawn(${many('[')}`, many('spawn('), many('spawn({'), `spawn('git', ${many(' ')})`, many("spawn('git');\n", 600_000)],
		'a.py': [`check_output("a"${many('%"a"')})`, `call(${many('**')}`],
	};
	for (const [file, all] of Object.entries(unknown)) {
		for (const code of all) assert.ok(childCommands(code, file).some(isUnclear), code.slice(0, 20));
	}
	for (const code of [many('a'), `function${many(' ')}spawn()`, many('`$('), many('import a, {')]) childCommands(code, 'a.js');
	childCommands(many('from os import (a '), 'a.py');
	assert.equal(childCommands("spawnSync(/a[/]b\\/c/.test(x) ? 'a' : 'b')", 'a.js')[0], '$X', 'a slash in a character class');
	assert.equal(childCommands("spawnSync('git', [/[a-z]+/g, 'x'])", 'a.js')[0], 'git $X x');
});
