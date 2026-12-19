'use strict';

// The DEFLATE decoder of the node against zlib, which n8n Cloud does not let a community
// node load, and the ZIP reader around it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { constants, deflateRawSync } = require('node:zlib');

const { inflateRaw } = require('../dist/nodes/Obsignus/inflate.js');
const { entries, isTimestampToken, openBundle, openEnvelope, read } = require('../dist/nodes/Obsignus/zip.js');
const { PDF, TOKEN, TSR, makeBundle, makeEnvelope, makeZip } = require('./helpers');

// Text with repeats near and far, as in a PDF: long matches, overlapping copies, literals.
function textLike(size) {
	const words = ['obj', 'endobj', 'stream', '/Type', '/Page', '/Font', '<<', '>>', 'R', '0', '12', 'BT', 'ET', 'Tj'];
	const parts = [];
	let length = 0;
	for (let i = 0; length < size; i++) {
		const part = i % 97 === 0 ? randomBytes(64).toString('latin1') : `${words[(i * 7) % words.length]} ${i % 1000} `;
		parts.push(part);
		length += part.length;
	}
	return Buffer.from(parts.join(''), 'latin1').subarray(0, size);
}

const SAMPLES = [
	['empty', Buffer.alloc(0)],
	['one byte', Buffer.from('a')],
	['a run of one byte', Buffer.alloc(100000, 0x41)],
	['random bytes', randomBytes(200000)],
	['text', textLike(300000)],
	['a PDF', PDF],
];
const SETTINGS = [
	['default', {}],
	['stored', { level: 0 }],
	['fastest', { level: 1 }],
	['best', { level: 9 }],
	['fixed codes', { strategy: constants.Z_FIXED }],
	['Huffman only', { strategy: constants.Z_HUFFMAN_ONLY }],
	['runs only', { strategy: constants.Z_RLE }],
	['small window', { windowBits: 9, memLevel: 1 }],
];

test('decodes what zlib encodes, at every level and strategy', () => {
	for (const [sample, data] of SAMPLES) {
		for (const [setting, options] of SETTINGS) {
			const decoded = inflateRaw(deflateRawSync(data, options), data.length);
			assert.ok(decoded, `${sample}, ${setting}`);
			assert.ok(decoded.equals(data), `${sample}, ${setting}`);
		}
	}
});

test('refuses damaged data, and data that does not have the size announced', () => {
	const data = textLike(50000);
	const compressed = deflateRawSync(data);
	assert.equal(inflateRaw(compressed, data.length - 1), null, 'larger than announced');
	assert.equal(inflateRaw(compressed, data.length + 1), null, 'smaller than announced');
	assert.equal(inflateRaw(compressed.subarray(0, compressed.length >> 1), data.length), null, 'cut short');
	assert.equal(inflateRaw(Buffer.from([0x07]), 10), null, 'reserved block type');
	// Flipped bits may still decode, but never to the same bytes at the same size.
	for (let i = 0; i < 200; i++) {
		const damaged = Buffer.from(compressed);
		damaged[(i * 7919) % damaged.length] ^= 1 << i % 8;
		const decoded = inflateRaw(damaged, data.length);
		assert.ok(decoded === null || decoded.length === data.length);
	}
});

test('a bomb cannot make the decoder write past the size announced', () => {
	const bomb = deflateRawSync(Buffer.alloc(50 * 1024 * 1024));
	assert.ok(bomb.length < 100 * 1024);
	assert.equal(inflateRaw(bomb, 1024), null);
});

// A time-stamped PDF of 25 MB is the largest object of a proof bundle.
test('decodes 25 MB within a few seconds', () => {
	const data = Buffer.concat([textLike(20 * 1024 * 1024), randomBytes(5 * 1024 * 1024)]);
	const compressed = deflateRawSync(data);
	const started = process.hrtime.bigint();
	const decoded = inflateRaw(compressed, data.length);
	const seconds = Number(process.hrtime.bigint() - started) / 1e9;
	assert.ok(decoded.equals(data));
	assert.ok(seconds < 5, `${seconds.toFixed(2)} s`);
});

test('reads the entries of a ZIP archive, stored or deflated', () => {
	for (const deflate of [true, false]) {
		const zip = makeZip({ 'a.txt': 'alpha', 'dir/b.bin': randomBytes(1000) }, { deflate });
		const list = entries(zip);
		assert.deepEqual(
			list.map((entry) => [entry.name, entry.method]),
			[
				['a.txt', deflate ? 8 : 0],
				['dir/b.bin', deflate ? 8 : 0],
			],
		);
		assert.equal(read(zip, list[0]).toString(), 'alpha');
	}
});

test('opens a proof bundle and an envelope, and tells a time-stamp proof by its first bytes', () => {
	const bundle = openBundle(makeBundle({ object: 'a.txt.tsr', content: TSR, document: 'a.txt', format: 'tsr' }));
	assert.equal(bundle.object.name, 'a.txt.tsr');
	assert.deepEqual(bundle.object.bytes, TSR);
	assert.deepEqual(bundle.token, TSR);
	assert.equal(bundle.journal.document.name, 'a.txt');

	const envelope = openEnvelope(makeEnvelope('b.odt', 'odt'));
	assert.equal(envelope.file.name, 'b.odt');
	assert.equal(envelope.file.bytes.toString(), 'odt');
	assert.deepEqual(envelope.token, TOKEN);

	assert.equal(openBundle(makeZip({ 'a.jpg': 'JPEG' })), null);
	assert.equal(openEnvelope(makeZip({ 'a.jpg': 'JPEG' })), null);
	assert.equal(isTimestampToken(TSR), true);
	assert.equal(isTimestampToken(TOKEN), true);
	assert.equal(isTimestampToken(PDF), false);
	assert.equal(isTimestampToken(Buffer.from('3003020100', 'hex')), false);
});
