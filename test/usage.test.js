import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { parseModel, parseUsageArtifact, parseUsageLog, sessionCredits, unzip } from '../.github/skills/copilot-cost-discovery/lib/usage.mjs';

test('parseModel splits model and reasoning effort', () => {
	assert.deepEqual(parseModel('sweagent-capi:gpt-6.1-sol[ReasoningEffort=xhigh]'), { model: 'gpt-6.1-sol', effort: 'xhigh' });
	assert.deepEqual(parseModel('claude-sonnet-5'), { model: 'claude-sonnet-5', effort: null });
	assert.equal(parseModel(undefined).model, 'unknown');
});

test('sessionCredits converts nano credits and keeps missing usage unknown', () => {
	assert.equal(sessionCredits({ usage: { type: 'ai_credits', amount: 505759188900 } }), 505.759189);
	assert.equal(sessionCredits({ usage: null }), null);
	assert.equal(sessionCredits({ usage: { type: 'premium_requests', amount: 3 } }), null);
});

const call = (model, aic) => JSON.stringify({ model, ai_credits_this_response: aic, input_tokens: 1, output_tokens: 2 });

test('parseUsageArtifact sums agent and detection calls', () => {
	const models = parseUsageArtifact(new Map([
		['agent/token_usage.jsonl', Buffer.from(`${call('a', 1.5)}\n${call('a', 2)}\nnot json\n`)],
		['detection/token_usage.jsonl', Buffer.from(call('b', 4))],
		['agent_usage.json', Buffer.from('{"ai_credits":99,"primary_model":"a"}')],
	]));
	assert.deepEqual(models.map(m => [m.model, m.aic]), [['b', 4], ['a', 3.5]]);
});

test('parseUsageArtifact falls back to the summary, and is null without either', () => {
	assert.equal(parseUsageArtifact(new Map([['agent_usage.json', Buffer.from('{"ai_credits":7,"primary_model":"a"}')]]))[0].aic, 7);
	assert.equal(parseUsageArtifact(new Map()), null);
});

test('parseUsageLog reads the usage block', () => {
	const line = (name, aic) => `2026-12-18T12:58:24Z   ${name}: 10 input, 2 output, 3 cache-read, 4 cache-write, ${aic} AI credits`;
	const usage = parseUsageLog(['x Copilot usage:', line('total', '12.5'), line('claude-opus-5.5:high', '12.5'), 'Done'].join('\n'));
	assert.equal(usage.aic, 12.5);
	assert.deepEqual(usage.models.map(m => [m.model, m.effort]), [['claude-opus-5.5', 'high']]);
	const scan = parseUsageLog(['Copilot usage:', line('total', '3'), line('deduplicate', '1'), line('llm-scan:pqc-opus-5.5-high', '2')].join('\n'));
	assert.deepEqual(scan.models.map(m => [m.model, m.effort]), [['opus-5.5', 'high'], ['other scan steps', null]]);
	assert.equal(parseUsageLog('nothing here'), null);
});

test('unzip reads deflated entries', () => {
	const name = Buffer.from('agent/a.txt');
	const body = zlib.deflateRawSync(Buffer.from('hello'));
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(name.length, 26);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(body.length, 20);
	central.writeUInt16LE(name.length, 28);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(30 + name.length + body.length, 16);
	assert.equal(unzip(Buffer.concat([local, name, body, central, name, end])).get('agent/a.txt').toString(), 'hello');
	assert.throws(() => unzip(Buffer.from('nope')));
});

/** A zip with these files, deflated unless `stored`. */
function zipOf(contents, stored = false) {
	const parts = [];
	const directory = [];
	let offset = 0;
	contents.forEach((content, i) => {
		const name = Buffer.from(`f${i}`);
		const body = stored ? content : zlib.deflateRawSync(content);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(name.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(stored ? 0 : 8, 10);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		parts.push(local, name, body);
		directory.push(central, name);
		offset += local.length + name.length + body.length;
	});
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(contents.length, 10);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, ...directory, end]);
}

test('unzip limits the size of all files together', () => {
	const file = size => Buffer.alloc(size, 'a');
	for (const stored of [false, true]) {
		assert.equal(unzip(zipOf([file(40), file(60)], stored), 100).size, 2, 'exactly the limit');
		assert.equal(unzip(zipOf([file(100), file(0)], stored), 100).size, 2, 'an empty file still fits');
		for (const sizes of [[40, 61], [100, 1], [101], [40, 40, 40]]) {
			assert.throws(() => unzip(zipOf(sizes.map(file), stored), 100), /larger than 100 bytes/, `${sizes}, stored: ${stored}`);
		}
	}
});

test('unzip gives zlib only the room that is left, so a file is never unpacked past the limit', t => {
	const inflate = t.mock.method(zlib, 'inflateRawSync');
	const zip = zipOf([Buffer.alloc(40), Buffer.alloc(30), Buffer.alloc(1000)]);
	assert.throws(() => unzip(zip, 100), /larger than 100 bytes/);
	assert.deepEqual(inflate.mock.calls.map(call => call.arguments[1].maxOutputLength), [100, 60, 30]);
});
