'use strict';

// The files Obsignus returns, built as it builds them, and a double of the n8n context the
// node runs in. Runs against the compiled node: `npm test` builds first.
const { deflateRawSync } = require('node:zlib');

const { NodeApiError } = require('n8n-workflow');

const { Obsignus } = require('../dist/nodes/Obsignus/Obsignus.node.js');

const BASE = 'https://api.obsignus.com/v1';
const TIME = '2026-12-19T10:00:00Z';
const ID = 'ts_0123456789abcdef0123';

const NODE = {
	id: 'test-node',
	name: 'Obsignus',
	type: '@obsignus/n8n-nodes-obsignus.obsignus',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

const QUOTA = {
	mode: 'live',
	plan: 'volume',
	credits: { remaining: 41, expires_at: '2027-12-18T10:00:00Z' },
	test: { daily_limit: 50, used_today: 0, remaining_today: 50, resets_at: '2026-12-20T00:00:00Z' },
};
const QUOTA_HEADERS = {
	'x-quota-limit': '41',
	'x-quota-used': '0',
	'x-quota-remaining': '41',
	'x-quota-reset': '2027-12-18T10:00:00Z',
	'x-obsignus-mode': 'live',
};
const REPORT = {
	signed: false,
	verdict: 'intact',
	proof: 'timestamp',
	format: 'tsr',
	reason: null,
	timestamps: [{ verdict: 'intact', time: TIME, qualified: true, test: false, valid: true }],
};

// A time-stamp response (.tsr) and a token alone (.tst), as their first bytes read: a
// status, then a CMS SignedData. The double of the API never parses them.
const TOKEN = Buffer.from('300d06092a864886f70d010702a000', 'hex');
const TSR = Buffer.from('3014300302010030' + '0d06092a864886f70d010702a000', 'hex');
const PDF = Buffer.from(
	'%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n',
);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
const crc32 = (data) => {
	let c = 0xffffffff;
	for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
};

/**
 * A ZIP archive of the given entries ({ name: content }), stored or deflated. Without
 * `utf8Flag`, its names are in UTF-8 without saying so, as the Finder of macOS writes them.
 */
function makeZip(files, { deflate = true, utf8Flag = true } = {}) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const [name, value] of Object.entries(files)) {
		const content = Buffer.isBuffer(value) ? value : Buffer.from(value);
		const data = deflate ? deflateRawSync(content) : content;
		const nameBytes = Buffer.from(name, 'utf8');
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(utf8Flag ? 0x800 : 0, 6);
		local.writeUInt16LE(deflate ? 8 : 0, 8);
		local.writeUInt32LE(crc32(content), 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(content.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(utf8Flag ? 0x800 : 0, 8);
		central.writeUInt16LE(deflate ? 8 : 0, 10);
		central.writeUInt32LE(crc32(content), 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(content.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, nameBytes, data);
		centrals.push(central, nameBytes);
		offset += 30 + nameBytes.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

/** An .asics envelope (ASiC-S): the mimetype, the file and its token, stored as the standard asks. */
const makeEnvelope = (name, content) =>
	makeZip(
		{
			mimetype: 'application/vnd.etsi.asic-s+zip',
			[name]: content,
			'META-INF/timestamp.tst': TOKEN,
		},
		{ deflate: false },
	);

const LEVELS = { tsr: 'RFC3161', pdf: 'PAdES-DTS-LT', asics: 'ASiC-S-TST' };

/**
 * A proof bundle as Obsignus makes it: the object, the token, the attestation and the journal.
 * `kept` adds files to it, as a person who keeps their file with its proof does; `folder`
 * puts the whole in a folder.
 */
function makeBundle({
	object,
	content,
	document,
	format,
	mode = 'live',
	id = ID,
	deflate = true,
	utf8Flag = true,
	kept = {},
	folder = '',
}) {
	const journal = {
		seal_id: id,
		service: 'Obsignus',
		mode,
		level: LEVELS[format],
		format,
		document: { name: document, size_bytes: null, sha256: '0'.repeat(64) },
		events: [
			{ event: 'received', at: TIME },
			{ event: 'timestamped', at: TIME, authority: 'Test authority', token: 'timestamp.tsr' },
			{ event: 'returned', at: TIME, file: object },
		],
	};
	const files = {
		...kept,
		[object]: content,
		'timestamp.tsr': TSR,
		'certificates.pem': '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n',
		SHA256SUMS: '',
		'attestation.txt': 'Attestation',
		'journal.json': JSON.stringify(journal),
	};
	return makeZip(
		Object.fromEntries(Object.entries(files).map(([name, value]) => [folder + name, value])),
		{ deflate, utf8Flag },
	);
}

const response = (statusCode, body, headers = {}) => ({ statusCode, headers, body });

/** A form sent by the node, read back: its text fields, and its files with their bytes. */
async function readForm(form) {
	const fields = {};
	const files = [];
	for (const [name, value] of form.entries()) {
		if (typeof value === 'string') fields[name] = value;
		else files.push({ field: name, name: value.name, content: Buffer.from(await value.arrayBuffer()) });
	}
	return { fields, files };
}

// What the double of the API returns for a time stamp: a bundle that follows from what was sent.
async function stamped(options, { mode = 'live', format: forced } = {}) {
	const { fields, files } = await readForm(options.body);
	let object;
	let content;
	let format;
	if (fields.sha256) {
		object = `${fields.filename ?? 'document'}.tsr`;
		content = TSR;
		format = 'tsr';
	} else if (forced !== 'asics' && files[0].content.subarray(0, 5).toString() === '%PDF-') {
		object = files[0].name.replace(/\.pdf$/i, '') + '-timestamped.pdf';
		content = Buffer.concat([files[0].content, Buffer.from('% time-stamped\n')]);
		format = 'pdf';
	} else {
		object = `${files[0].name}.asics`;
		content = makeEnvelope(files[0].name, files[0].content);
		format = 'asics';
	}
	const document = fields.filename ?? files[0]?.name ?? 'document';
	return response(200, makeBundle({ object, content, document, format, mode }), {
		'content-type': 'application/zip',
		'content-disposition': `attachment; filename="obsignus-${ID}.zip"`,
		'x-seal-id': ID,
		'x-seal-level': LEVELS[format],
		'x-seal-format': format,
		...QUOTA_HEADERS,
		'x-obsignus-mode': mode,
	});
}

/** The double of the API: every call succeeds. */
function api(settings = {}) {
	return async (options) => {
		if (options.method === 'POST' && options.url === `${BASE}/timestamp`) return stamped(options, settings);
		if (options.method === 'POST' && options.url === `${BASE}/verify`) return response(200, REPORT);
		if (options.method === 'GET' && options.url === `${BASE}/quota`) return response(200, QUOTA, QUOTA_HEADERS);
		return response(404, { error: 'not_found', message: 'This route does not exist.' });
	};
}

/** A network failure, as n8n hands it to the node: wrapped in a NodeApiError. */
function networkFailure(code) {
	const cause = Object.assign(new Error(`connect ${code} 203.0.113.7:443`), { code });
	return new NodeApiError(NODE, cause);
}

/**
 * Runs the node on input items. Each item is { name: content } for its binary fields, the
 * first one named `data` unless the name is given as `field:name`. `stored` keeps the
 * binaries outside memory, as the filesystem mode of n8n does: the node then reads them by
 * id, as a stream.
 */
function run({ items: inputs = [{ 'devis.pdf': PDF }], parameters, continueOnFail = false, respond = api(), stored = false }) {
	const store = new Map();
	const items = inputs.map((files, itemIndex) => ({
		json: { item: itemIndex },
		binary: Object.fromEntries(
			Object.entries(files).map(([key, content], index) => {
				const [field, fileName] = key.includes(':') ? key.split(':') : [index === 0 ? 'data' : `data_${index}`, key];
				const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
				const binary = { fileName, mimeType: 'application/octet-stream', data: '' };
				if (stored) {
					binary.id = `filesystem-v2:${itemIndex}-${field}`;
					store.set(binary.id, bytes);
				} else {
					binary.data = bytes.toString('base64');
				}
				return [field, binary];
			}),
		),
	}));
	const calls = [];
	const reads = [];
	const context = {
		getInputData: () => items,
		getNodeParameter: (name, itemIndex, fallback) => (name in parameters ? parameters[name] : fallback),
		continueOnFail: () => continueOnFail,
		getNode: () => NODE,
		helpers: {
			assertBinaryData: (itemIndex, propertyName) => {
				const binary = items[itemIndex].binary?.[propertyName];
				if (!binary) {
					throw new Error(`This operation expects the node's input data to contain a binary file '${propertyName}', but none was found [item ${itemIndex}]`);
				}
				return binary;
			},
			getBinaryDataBuffer: async (itemIndex, propertyName) => {
				const binary = items[itemIndex].binary[propertyName];
				reads.push(`buffer ${propertyName}`);
				return binary.id ? store.get(binary.id) : Buffer.from(binary.data, 'base64');
			},
			getBinaryMetadata: async (id) => ({ fileSize: store.get(id).length }),
			getBinaryStream: async (id) => {
				reads.push(`stream ${id}`);
				const bytes = store.get(id);
				// In chunks, as a file is read.
				return (async function* () {
					for (let i = 0; i < bytes.length; i += 7) yield bytes.subarray(i, i + 7);
				})();
			},
			prepareBinaryData: async (buffer, fileName, mimeType) => ({
				data: buffer.toString('base64'),
				fileName,
				mimeType,
			}),
			httpRequestWithAuthentication: async (credentialType, options) => {
				// The form as it was when sent: a retry must build a new one.
				calls.push({ credentialType, options, form: options.body instanceof FormData ? await readForm(options.body) : undefined });
				return respond(options, calls.length);
			},
		},
	};
	const promise = new Obsignus().execute.call(context).then(([output]) => output);
	return { promise, calls, reads, items };
}

const route = (call) => `${call.options.method} ${call.options.url}`;

module.exports = {
	BASE,
	ID,
	NODE,
	PDF,
	QUOTA,
	QUOTA_HEADERS,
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
	stamped,
};
