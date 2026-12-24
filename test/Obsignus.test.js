'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { NodeApiError, NodeOperationError } = require('n8n-workflow');

const { Obsignus } = require('../dist/nodes/Obsignus/Obsignus.node.js');
const { ObsignusApi } = require('../dist/credentials/ObsignusApi.credentials.js');
const { fileNameFromDisposition } = require('../dist/nodes/Obsignus/transport.js');
const { version, name: packageName } = require('../package.json');
const {
	BASE,
	ID,
	NODE,
	PDF,
	QUOTA,
	REPORT,
	TIME,
	TOKEN,
	TSR,
	api,
	makeBundle,
	makeEnvelope,
	makeZip,
	networkFailure,
	response,
	route,
	run,
} = require('./helpers');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const unzip = (binary) => Buffer.from(binary.data, 'base64');
const TIMESTAMP = { resource: 'file', operation: 'timestamp', binaryPropertyName: 'data' };
const VERIFY = { resource: 'file', operation: 'verify', binaryPropertyName: 'data' };

test('Time-Stamp sends only the hash and the name of the file, and returns the proof bundle', async () => {
	const { promise, calls } = run({ items: [{ 'devis.pdf': PDF }], parameters: TIMESTAMP });
	const [item] = await promise;

	assert.deepEqual(calls.map(route), [`POST ${BASE}/timestamp`]);
	const [call] = calls;
	assert.equal(call.credentialType, 'obsignusApi');
	assert.equal(call.options.headers['User-Agent'], `n8n-nodes-obsignus/${version}`);
	assert.equal(call.options.timeout, 300000);
	assert.equal(call.options.encoding, 'arraybuffer');
	assert.equal(call.options.returnFullResponse, true);
	assert.equal(call.options.ignoreHttpStatusErrors, true);
	assert.deepEqual(call.form, { fields: { sha256: sha256(PDF), filename: 'devis.pdf' }, files: [] });

	assert.deepEqual(item.json, {
		timestamp_id: ID,
		time: TIME,
		level: 'RFC3161',
		format: 'tsr',
		test: false,
		sent: 'hash',
		file_name: 'devis.pdf',
		sha256: sha256(PDF),
		contents: ['devis.pdf.tsr', 'timestamp.tsr', 'certificates.pem', 'SHA256SUMS', 'attestation.txt', 'journal.json'],
		quota: { mode: 'live', remaining: 41, limit: 41, used: 0, reset: '2027-12-18T10:00:00Z' },
	});
	assert.equal(item.binary.data.fileName, `obsignus-${ID}.zip`);
	assert.equal(item.binary.data.mimeType, 'application/zip');
	assert.equal(unzip(item.binary.data).readUInt32LE(0), 0x04034b50);
	assert.deepEqual(item.pairedItem, { item: 0 });
});

test('Time-Stamp reads a file kept outside memory as a stream, whatever its size', async () => {
	const big = Buffer.alloc(3 * 1024 * 1024 + 5, 'x');
	const { promise, calls, reads } = run({ items: [{ 'video.mp4': big }], parameters: TIMESTAMP, stored: true });
	const [item] = await promise;

	assert.deepEqual(reads, ['stream filesystem-v2:0-data']);
	assert.equal(calls[0].form.fields.sha256, sha256(big));
	assert.equal(item.json.sha256, sha256(big));
	assert.equal(item.json.file_name, 'video.mp4');
});

test('Time-Stamp keeps the other binary fields, and puts the bundle where asked', async () => {
	const { promise } = run({
		items: [{ 'devis.pdf': PDF, 'logo.png': 'PNG' }],
		parameters: { ...TIMESTAMP, options: { outputBinaryPropertyName: 'proof' } },
	});
	const [item] = await promise;

	assert.deepEqual(Object.keys(item.binary), ['data', 'data_1', 'proof']);
	assert.equal(item.binary.data.fileName, 'devis.pdf');
	assert.equal(item.binary.data_1.fileName, 'logo.png');
	assert.equal(item.binary.proof.fileName, `obsignus-${ID}.zip`);
});

test('Time-Stamp passes the language of the attestation only when it is chosen', async () => {
	const french = run({ parameters: { ...TIMESTAMP, options: { language: 'fr' } } });
	await french.promise;
	assert.equal(french.calls[0].form.fields.lang, 'fr');

	const account = run({ parameters: TIMESTAMP });
	await account.promise;
	assert.equal(account.calls[0].form.fields.lang, undefined);
});

test('Time-Stamped PDF sends the PDF itself, which comes back time-stamped inside', async () => {
	const { promise, calls } = run({ parameters: { ...TIMESTAMP, timestampedPdf: true, options: { language: 'en' } } });
	const [item] = await promise;

	const { fields, files } = calls[0].form;
	assert.deepEqual(fields, { lang: 'en' });
	assert.equal(files.length, 1);
	assert.equal(files[0].field, 'file');
	assert.equal(files[0].name, 'devis.pdf');
	assert.deepEqual(files[0].content, PDF);
	assert.equal(item.json.sent, 'file');
	assert.equal(item.json.format, 'pdf');
	assert.equal(item.json.level, 'PAdES-DTS-LT');
	assert.ok(item.json.contents.includes('devis-timestamped.pdf'));
	assert.equal(item.json.note, undefined);
});

test('Time-Stamped PDF is refused before any call for a file that is not a PDF, a protected PDF, one over 25 MB or an empty one', async () => {
	const encrypted = Buffer.from('%PDF-1.7\ntrailer << /Root 1 0 R /Encrypt 5 0 R >>\n%%EOF\n');
	const cases = [
		[{ 'devis.docx': 'PK not a pdf' }, false, /devis\.docx is not a PDF/, /Time-Stamped PDF off/],
		[{ 'devis.pdf': encrypted }, false, /protected with a password/, /Time-Stamped PDF off/],
		[{ 'big.pdf': Buffer.alloc(25 * 1024 * 1024 + 1) }, true, /big\.pdf weighs 25\.0 MB, more than the 25 MB/, /a hash has no size limit/],
		[{ 'empty.pdf': '' }, false, /empty\.pdf is empty/, /Nothing was sent/],
	];
	for (const [files, stored, message, description] of cases) {
		const { promise, calls } = run({ items: [files], parameters: { ...TIMESTAMP, timestampedPdf: true }, stored });
		await assert.rejects(promise, (error) => {
			assert.match(error.message, message);
			assert.match(error.description, description);
			assert.match(error.description, /Nothing was sent/);
			return true;
		});
		assert.equal(calls.length, 0);
	}
});

test('an empty file is not time-stamped', async () => {
	const { promise, calls } = run({ items: [{ 'empty.txt': '' }], parameters: TIMESTAMP });
	await assert.rejects(promise, /empty\.txt is empty/);
	assert.equal(calls.length, 0);
});

test('a test key says that its time stamp has no value as proof', async () => {
	const { promise } = run({ parameters: TIMESTAMP, respond: api({ mode: 'test' }) });
	const [item] = await promise;

	assert.equal(item.json.test, true);
	assert.equal(item.json.quota.mode, 'test');
	assert.equal(item.json.note, 'This is a test time stamp, made with a test API key: it has no value as proof.');
});

test('a PDF that Obsignus cannot time-stamp inside comes back in an envelope, and the result says so', async () => {
	const { promise } = run({ parameters: { ...TIMESTAMP, timestampedPdf: true }, respond: api({ format: 'asics' }) });
	const [item] = await promise;

	assert.equal(item.json.format, 'asics');
	assert.match(item.json.note, /could not put the time stamp inside this PDF.*devis\.pdf\.asics/);
});

test('a bundle the node cannot read is still returned as it came', async () => {
	const { promise } = run({
		parameters: TIMESTAMP,
		respond: () =>
			response(200, Buffer.from('not a zip'), { 'x-seal-id': ID, 'x-seal-format': 'tsr', 'x-seal-level': 'RFC3161' }),
	});
	const [item] = await promise;

	assert.equal(unzip(item.binary.data).toString(), 'not a zip');
	assert.equal(item.binary.data.fileName, `obsignus-${ID}.zip`);
	assert.equal(item.json.timestamp_id, ID);
	assert.equal(item.json.time, null);
	assert.equal(item.json.contents, undefined);
	assert.equal(item.json.quota, undefined);
});

test('names the bundle after Content-Disposition only when it is a plain file name', async () => {
	const named = async (headers) => {
		const { promise } = run({ parameters: TIMESTAMP, respond: () => response(200, Buffer.from('zip'), headers) });
		return (await promise)[0].binary.data.fileName;
	};
	assert.equal(await named({ 'content-disposition': 'attachment; filename="obsignus-ts_1.zip"' }), 'obsignus-ts_1.zip');
	assert.equal(await named({ 'content-disposition': 'attachment; filename="../evil.zip"', 'x-seal-id': 'ts_2' }), 'obsignus-ts_2.zip');
	assert.equal(await named({ 'x-seal-id': '../x' }), 'obsignus-timestamp.zip');
});

test('waits for Retry-After on a rate limit, then sends a new form', async () => {
	const Obsignus = api();
	const started = Date.now();
	const { promise, calls } = run({
		parameters: TIMESTAMP,
		respond: (options, n) =>
			n === 1 ? response(429, Buffer.from(JSON.stringify({ error: 'rate_limited' })), { 'retry-after': '1' }) : Obsignus(options),
	});
	const [item] = await promise;

	assert.equal(calls.length, 2);
	assert.ok(Date.now() - started >= 1000, 'the retry waited for Retry-After');
	assert.notEqual(calls[0].options.body, calls[1].options.body);
	assert.deepEqual(calls[1].form, calls[0].form);
	assert.equal(item.json.timestamp_id, ID);
});

test('a time-stamping failure is not sent again', async () => {
	const { promise, calls } = run({
		parameters: TIMESTAMP,
		respond: () => response(503, Buffer.from(JSON.stringify({ error: 'timestamp_unavailable' }))),
	});
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'The time-stamping service is temporarily unavailable');
		assert.equal(error.description, 'Nothing was counted. Try again in a few minutes.');
		assert.equal(error.httpCode, '503');
		return true;
	});
	assert.equal(calls.length, 1);
});

test('stops at a used-up balance: the other items fail without a call', async () => {
	const { promise, calls } = run({
		items: [{ 'a.pdf': PDF }, { 'b.pdf': PDF }, { 'c.pdf': PDF }],
		continueOnFail: true,
		parameters: TIMESTAMP,
		respond: () =>
			response(402, Buffer.from(JSON.stringify({ error: 'no_seals_left', pricing_url: 'https://obsignus.com/pricing/?k=1' }))),
	});
	const output = await promise;

	assert.equal(calls.length, 1);
	assert.equal(output.length, 3);
	output.forEach((item, i) => {
		assert.equal(item.json.error, 'The Obsignus account of this API key has no time stamp left');
		assert.deepEqual(item.pairedItem, { item: i });
	});
});

test('names the pricing page of Obsignus only', async () => {
	const description = async (pricingUrl) => {
		const { promise } = run({
			parameters: TIMESTAMP,
			respond: () => response(402, { error: 'no_seals_left', pricing_url: pricingUrl }),
		});
		return promise.then(
			() => assert.fail('no error'),
			(error) => error.description,
		);
	};
	assert.equal(await description('https://obsignus.com/fr/tarifs/'), 'Buy a pack to continue: https://obsignus.com/fr/tarifs/');
	assert.equal(await description('https://evil.example/pay'), 'Buy a pack to continue: https://obsignus.com/pricing/');
});

test('the daily limit of a test key says when it resets', async () => {
	const { promise } = run({
		parameters: TIMESTAMP,
		respond: () => response(429, { error: 'test_daily_limit', limit: 50, reset_at: '2026-12-20T00:00:00Z' }),
	});
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'This test key has made all its test time stamps for today');
		assert.equal(
			error.description,
			'A test key makes 50 test time stamps a day. It can time-stamp again after midnight UTC (2026-12-20T00:00:00Z).',
		);
		return true;
	});
});

test('fails the node with a clear message when the API key is rejected', async () => {
	const { promise } = run({ parameters: TIMESTAMP, respond: () => response(401, { error: 'invalid_api_key' }) });
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'Invalid Obsignus API key');
		assert.match(error.description, /API tab of your Obsignus dashboard, https:\/\/obsignus\.com\/dashboard\//);
		assert.equal(error.httpCode, '401');
		return true;
	});
});

test('an unknown code is told with the message of the API', async () => {
	const { promise } = run({
		parameters: TIMESTAMP,
		respond: () => response(400, { error: 'something_new', message: 'Something new went wrong.' }),
	});
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'Obsignus refused the request (something_new)');
		assert.equal(error.description, 'Something new went wrong.');
		return true;
	});
});

test('stops at the first network failure, and says whether anything was sent', async () => {
	const { promise, calls } = run({
		items: [{ 'a.pdf': PDF }, { 'b.pdf': PDF }],
		continueOnFail: true,
		parameters: TIMESTAMP,
		respond: () => {
			throw networkFailure('ECONNREFUSED');
		},
	});
	const output = await promise;

	assert.equal(calls.length, 1);
	assert.deepEqual(
		output.map((item) => item.json.error),
		['Could not reach Obsignus', 'Could not reach Obsignus'],
	);
});

test('a time stamp without an answer is not sent again: the quota tells whether it was counted', async () => {
	const timestamp = run({ parameters: TIMESTAMP, respond: () => Promise.reject(networkFailure('ECONNABORTED')) });
	await assert.rejects(timestamp.promise, (error) => {
		assert.equal(error.message, 'Obsignus did not answer in time');
		assert.match(error.description, /may have been made and counted: get the quota/);
		assert.doesNotMatch(`${error.message} ${error.description}`, /Retry on Fail/);
		return true;
	});
	assert.equal(timestamp.calls.length, 1);

	const quota = run({
		parameters: { resource: 'account', operation: 'getQuota' },
		respond: () => Promise.reject(networkFailure('ECONNRESET')),
	});
	await assert.rejects(quota.promise, (error) => {
		assert.equal(error.message, 'The connection to Obsignus was lost');
		assert.equal(error.description, 'Try again in a moment.');
		return true;
	});
});

// n8n 2.40 wraps every error of httpRequestWithAuthentication in a NodeApiError, its own
// errors included: a missing credential must not pass for a lost connection.
test('leaves a cancelled run and a missing credential to n8n', async () => {
	const failures = [
		new NodeApiError(
			NODE,
			Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' }),
		),
		new NodeApiError(
			NODE,
			new NodeOperationError(
				NODE,
				'Node "Obsignus" does not have any credentials of type "obsignusApi" set',
			),
		),
		new NodeOperationError(NODE, 'Node "Obsignus" does not have any credentials set'),
	];
	for (const failure of failures) {
		const { promise, calls } = run({
			parameters: TIMESTAMP,
			respond: () => {
				throw failure;
			},
		});
		await assert.rejects(promise, (error) => {
			assert.equal(error, failure);
			return true;
		});
		assert.equal(calls.length, 1);
	}
});

test('reports a missing input file as an item error, without calling the API', async () => {
	const { promise, calls } = run({
		continueOnFail: true,
		parameters: { ...TIMESTAMP, binaryPropertyName: 'attachment' },
	});
	const [item] = await promise;

	assert.equal(calls.length, 0);
	assert.match(item.json.error, /attachment/);
});

test('Verify checks a bundle of a hash with the hash of the file, never the file', async () => {
	const document = Buffer.from('the contract, as signed');
	const bundle = makeBundle({ object: 'contract.txt.tsr', content: TSR, document: 'contract.txt', format: 'tsr' });
	const { promise, calls } = run({
		items: [{ 'obsignus-ts_1.zip': bundle, 'document:contract.txt': document }],
		parameters: { ...VERIFY, documentBinaryPropertyName: 'document' },
	});
	const [item] = await promise;

	assert.deepEqual(calls.map(route), [`POST ${BASE}/verify`]);
	const { fields, files } = calls[0].form;
	assert.deepEqual(fields, { sha256: sha256(document) });
	assert.equal(files.length, 1);
	assert.equal(files[0].field, 'signature');
	assert.equal(files[0].name, 'contract.txt.tsr');
	assert.deepEqual(files[0].content, TSR);
	assert.deepEqual(item.json, {
		...REPORT,
		checked: { input: 'obsignus-ts_1.zip', kind: 'bundle', document: 'contract.txt', sent: 'hash' },
	});
	assert.deepEqual(item.pairedItem, { item: 0 });
});

// A bundle of a hash that also holds its file, as a person who keeps both together makes it.
const CONTRACT = Buffer.from('the contract, as signed');
const bundleWith = (kept, more) =>
	makeBundle({ object: 'contract.txt.tsr', content: TSR, document: 'contract.txt', format: 'tsr', kept, ...more });
// The API as it judges a hash: intact for the file time-stamped, not for another one.
const judge = async (options) =>
	response(200, options.body.get('sha256') === sha256(CONTRACT) ? REPORT : { ...REPORT, verdict: 'invalid', reason: 'digest_mismatch' });

test('Verify checks a bundle that also holds its file as it is, with the hash of that file', async () => {
	const { promise, calls } = run({ items: [{ 'contract.zip': bundleWith({ 'contract.txt': CONTRACT }) }], parameters: VERIFY, respond: judge });
	const [item] = await promise;

	// The file itself is never sent: its hash and the token only.
	const { fields, files } = calls[0].form;
	assert.deepEqual(fields, { sha256: sha256(CONTRACT) });
	assert.deepEqual(files.map((file) => [file.field, file.name]), [['signature', 'contract.txt.tsr']]);
	assert.deepEqual(files[0].content, TSR);
	assert.deepEqual(item.json, {
		...REPORT,
		checked: { input: 'contract.zip', kind: 'bundle', document: 'contract.txt, in the bundle', sent: 'hash' },
	});
});

test('Verify puts Document Binary Field before the file in the bundle', async () => {
	const other = Buffer.from('another copy');
	const { promise, calls } = run({
		items: [{ 'contract.zip': bundleWith({ 'contract.txt': CONTRACT }), 'document:contract.txt': other }],
		parameters: { ...VERIFY, documentBinaryPropertyName: 'document' },
		respond: judge,
	});
	const [item] = await promise;
	assert.deepEqual(calls[0].form.fields, { sha256: sha256(other) });
	assert.equal(item.json.checked.document, 'contract.txt');
	assert.equal(item.json.verdict, 'invalid');
});

test('Verify tells a file changed in the bundle', async () => {
	const { promise } = run({ items: [{ 'contract.zip': bundleWith({ 'contract.txt': 'changed' }) }], parameters: VERIFY, respond: judge });
	const [{ json }] = await promise;
	assert.deepEqual([json.verdict, json.reason, json.checked.document], ['invalid', 'digest_mismatch', 'contract.txt, in the bundle']);
});

test('Verify recognises a bundle zipped again with its file, whatever wrote the names', async () => {
	// The proof is named by Obsignus, which composes the accents, closes up the blanks and
	// cuts a long name to 120 characters, its extension kept.
	const original = 'devis  e\u0301te\u0301.pdf';
	const long = `${'a'.repeat(130)}.pdf`;
	const cases = [
		[original, { object: 'devis \u00e9t\u00e9.pdf.tsr', folder: 'site/' }],
		[original, { object: 'devis \u00e9t\u00e9.pdf.tsr', folder: 'site/', utf8Flag: false }],
		[long, { object: `${'a'.repeat(116)}.pdf.tsr` }],
	];
	for (const [name, more] of cases) {
		const { promise } = run({ items: [{ 'kept.zip': bundleWith({ [name]: CONTRACT }, more) }], parameters: VERIFY, respond: judge });
		const [{ json }] = await promise;
		assert.deepEqual([json.verdict, json.checked.document], ['intact', `${name}, in the bundle`]);
	}
});

test('Verify refuses a bundle with two files that are not a file and its proof', async () => {
	for (const kept of [{ 'invoice.txt': CONTRACT }, { 'contract.txt': CONTRACT, 'notes.txt': 'x' }]) {
		const { promise, calls } = run({ items: [{ 'kept.zip': bundleWith(kept) }], parameters: VERIFY });
		await assert.rejects(promise, /kept\.zip is a ZIP archive, but not an Obsignus proof bundle or an \.asics envelope/);
		assert.equal(calls.length, 0);
	}
});

test('Verify asks for the file of the bundle when it cannot be read there', async () => {
	const bundle = bundleWith({ 'contract.txt': CONTRACT });
	// The file is the first entry: its method becomes one that no one reads here (LZMA).
	bundle.writeUInt16LE(14, bundle.indexOf(Buffer.from('504b0102', 'hex')) + 10);
	const { promise, calls } = run({ items: [{ 'kept.zip': bundle }], parameters: VERIFY });
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'The file in this proof bundle cannot be read');
		assert.equal(
			error.description,
			'contract.txt uses a compression method this node does not read. Set Document Binary Field to the binary field that holds contract.txt. Only its SHA-256 hash is sent.',
		);
		return true;
	});
	assert.equal(calls.length, 0);
});

test('Verify asks for the file of a bundle of a hash, by its name', async () => {
	const bundle = makeBundle({ object: 'contract.txt.tsr', content: TSR, document: 'contract.txt', format: 'tsr' });
	const { promise, calls } = run({ items: [{ 'obsignus-ts_1.zip': bundle }], parameters: VERIFY });
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'This proof bundle time-stamps contract.txt by its hash');
		assert.equal(
			error.description,
			'Set Document Binary Field to the binary field that holds contract.txt. Only its SHA-256 hash is sent.',
		);
		return true;
	});
	assert.equal(calls.length, 0);
});

test('Verify sends the time-stamped PDF of a bundle, and leaves Document Binary Field aside', async () => {
	const timestamped = Buffer.concat([PDF, Buffer.from('% time-stamped\n')]);
	const bundle = makeBundle({ object: 'devis-timestamped.pdf', content: timestamped, document: 'devis.pdf', format: 'pdf' });
	const { promise, calls } = run({
		items: [{ 'obsignus-ts_1.zip': bundle, 'document:devis.pdf': PDF }],
		parameters: { ...VERIFY, documentBinaryPropertyName: 'document' },
	});
	const [item] = await promise;

	const { fields, files } = calls[0].form;
	assert.deepEqual(fields, {});
	assert.equal(files[0].field, 'file');
	assert.equal(files[0].name, 'devis-timestamped.pdf');
	assert.deepEqual(files[0].content, timestamped);
	assert.deepEqual(item.json.checked, {
		input: 'obsignus-ts_1.zip',
		kind: 'bundle',
		document: 'devis-timestamped.pdf, in the bundle',
		sent: 'file',
		note: 'devis-timestamped.pdf carries its time stamp inside it and is verified on its own: Document Binary Field was not used.',
	});
});

test('Verify checks a bundle of an envelope with the hash of the file inside, or of Document Binary Field', async () => {
	const inside = Buffer.from('a spreadsheet');
	const bundle = makeBundle({
		object: 'budget.xlsx.asics',
		content: makeEnvelope('budget.xlsx', inside),
		document: 'budget.xlsx',
		format: 'asics',
	});

	const alone = run({ items: [{ 'obsignus-ts_1.zip': bundle }], parameters: VERIFY });
	const [item] = await alone.promise;
	assert.deepEqual(alone.calls[0].form.fields, { sha256: sha256(inside) });
	assert.equal(alone.calls[0].form.files[0].name, 'budget.xlsx.tsr');
	assert.deepEqual(alone.calls[0].form.files[0].content, TSR);
	assert.equal(item.json.checked.document, 'budget.xlsx, in the envelope budget.xlsx.asics');

	const other = Buffer.from('another copy');
	const withDocument = run({
		items: [{ 'obsignus-ts_1.zip': bundle, 'copy:budget.xlsx': other }],
		parameters: { ...VERIFY, documentBinaryPropertyName: ' copy ' },
	});
	const [checked] = await withDocument.promise;
	assert.deepEqual(withDocument.calls[0].form.fields, { sha256: sha256(other) });
	assert.equal(checked.json.checked.document, 'budget.xlsx');
});

test('Verify sends a time-stamped PDF alone, and a .tsr proof with the hash of its file', async () => {
	const pdf = run({ items: [{ 'devis-timestamped.pdf': PDF }], parameters: VERIFY });
	const [checkedPdf] = await pdf.promise;
	assert.equal(pdf.calls[0].form.files[0].field, 'file');
	assert.deepEqual(checkedPdf.json.checked, { document: 'devis-timestamped.pdf', input: 'devis-timestamped.pdf', kind: 'pdf', sent: 'file' });

	const document = Buffer.from('minutes of the meeting');
	const tsr = run({
		items: [{ 'minutes.txt.tsr': TSR, 'document:minutes.txt': document }],
		parameters: { ...VERIFY, documentBinaryPropertyName: 'document' },
		stored: true,
	});
	const [checkedTsr] = await tsr.promise;
	assert.deepEqual(tsr.calls[0].form.fields, { sha256: sha256(document) });
	assert.equal(tsr.calls[0].form.files[0].name, 'minutes.txt.tsr');
	assert.deepEqual(checkedTsr.json.checked, { input: 'minutes.txt.tsr', kind: 'token', document: 'minutes.txt', sent: 'hash' });

	const alone = run({ items: [{ 'minutes.txt.tsr': TSR }], parameters: VERIFY });
	await assert.rejects(alone.promise, /minutes\.txt\.tsr is a time-stamp proof/);
	assert.equal(alone.calls.length, 0);
});

test('Verify checks an .asics envelope alone by the hash of the file it holds', async () => {
	const inside = Buffer.from('a contract');
	const { promise, calls } = run({ items: [{ 'contract.odt.asics': makeEnvelope('contract.odt', inside) }], parameters: VERIFY });
	const [item] = await promise;

	assert.deepEqual(calls[0].form.fields, { sha256: sha256(inside) });
	assert.equal(calls[0].form.files[0].field, 'signature');
	assert.equal(calls[0].form.files[0].name, 'contract.odt.tst');
	assert.deepEqual(calls[0].form.files[0].content, TOKEN);
	assert.deepEqual(item.json.checked, {
		input: 'contract.odt.asics',
		kind: 'envelope',
		document: 'contract.odt, in the envelope',
		sent: 'hash',
	});
});

test('Verify refuses what is no proof, before any call', async () => {
	const damaged = makeBundle({ object: 'a.tsr', content: TSR, document: 'a', format: 'tsr' });
	damaged.fill(0, damaged.length - 22);
	const cases = [
		[{ 'notes.txt': 'plain text' }, /notes\.txt is not a proof bundle, a time-stamped PDF, an \.asics envelope or a \.tsr proof/],
		[{ 'photos.zip': makeZip({ 'a.jpg': 'JPEG', 'b.jpg': 'JPEG' }) }, /photos\.zip is a ZIP archive, but not an Obsignus proof bundle/],
		[{ 'broken.zip': damaged }, /broken\.zip cannot be opened/],
		[{ 'huge.bin': Buffer.alloc(51 * 1024 * 1024 + 1) }, /huge\.bin weighs 51\.0 MB/],
	];
	for (const [files, message] of cases) {
		const { promise, calls } = run({ items: [files], parameters: VERIFY, stored: true });
		await assert.rejects(promise, message);
		assert.equal(calls.length, 0);
	}
});

test('a bundle stored without compression opens too', async () => {
	const document = Buffer.from('stored');
	const bundle = makeBundle({ object: 'a.txt.tsr', content: TSR, document: 'a.txt', format: 'tsr', deflate: false });
	const { promise, calls } = run({
		items: [{ 'obsignus-ts_1.zip': bundle, 'document:a.txt': document }],
		parameters: { ...VERIFY, documentBinaryPropertyName: 'document' },
	});
	await promise;
	assert.deepEqual(calls[0].form.fields, { sha256: sha256(document) });
});

test('Verify words the refusals of the API', async () => {
	const { promise } = run({
		items: [{ 'minutes.txt.tsr': TSR, 'document:minutes.txt': 'x' }],
		parameters: { ...VERIFY, documentBinaryPropertyName: 'document' },
		respond: () => response(400, { error: 'signature_unreadable', message: 'The signature cannot be read.' }),
	});
	await assert.rejects(promise, (error) => {
		assert.equal(error.message, 'The time-stamp proof cannot be read');
		assert.equal(error.description, 'Give the .tsr file as it was received.');
		return true;
	});
});

test('Get Quota returns the balance as the API gives it', async () => {
	const { promise, calls } = run({ items: [{}], parameters: { resource: 'account', operation: 'getQuota' } });
	const [item] = await promise;

	assert.deepEqual(calls.map(route), [`GET ${BASE}/quota`]);
	assert.equal(calls[0].options.body, undefined);
	assert.deepEqual(item.json, QUOTA);
	assert.deepEqual(item.pairedItem, { item: 0 });
});

test('reads the file name from Content-Disposition', () => {
	assert.equal(
		fileNameFromDisposition(`attachment; filename="r_sum_.zip"; filename*=UTF-8''r%C3%A9sum%C3%A9.zip`),
		'résumé.zip',
	);
	assert.equal(fileNameFromDisposition('attachment; filename="plain.zip"'), 'plain.zip');
	assert.equal(fileNameFromDisposition(undefined), undefined);
});

// n8n's reviewers require the full identifier, `<package name>.<node name>`.
test('names the node by its full identifier in the codex file', () => {
	const codex = require('../dist/nodes/Obsignus/Obsignus.node.json');
	assert.equal(codex.node, `${packageName}.${new Obsignus().description.name}`);
	assert.equal(codex.node, NODE.type);
});

test('the node can serve as a tool of an AI agent, and the credential is tested without spending', () => {
	const { description } = new Obsignus();
	assert.equal(description.usableAsTool, true);
	assert.deepEqual(description.credentials, [{ name: 'obsignusApi', required: true }]);
	const credential = new ObsignusApi();
	assert.equal(credential.name, 'obsignusApi');
	assert.deepEqual(credential.test.request, { baseURL: BASE, url: '/quota', method: 'GET' });
	assert.equal(credential.authenticate.properties.headers.Authorization, '=Bearer {{$credentials.apiKey}}');
	assert.equal(credential.properties[0].typeOptions.password, true);
});

test('every operation has an action, and each parameter shows on the operations that read it', () => {
	const { properties } = new Obsignus().description;
	const operations = properties.filter((property) => property.name === 'operation');
	const actions = operations.flatMap((property) => property.options.map((option) => [option.value, option.action]));
	assert.deepEqual(actions, [
		['timestamp', 'Give a file a time stamp'],
		['verify', 'Verify the time stamp of a file'],
		['getQuota', 'Get the quota of the API key'],
	]);
	const shownOn = (name) =>
		properties
			.filter((property) => property.name === name)
			.flatMap((property) => property.displayOptions.show.operation);
	assert.deepEqual(shownOn('binaryPropertyName'), ['timestamp', 'verify']);
	assert.deepEqual(shownOn('timestampedPdf'), ['timestamp']);
	assert.deepEqual(shownOn('documentBinaryPropertyName'), ['verify']);
	assert.deepEqual(shownOn('options'), ['timestamp']);
});
