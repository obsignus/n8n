import { createHash } from 'node:crypto';

import type {
	IBinaryData,
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { properties } from './descriptions';
import {
	apiError,
	fileNameFromDisposition,
	header,
	jsonBody,
	obsignusRequest,
	stopsTheRun,
	type FullResponse,
} from './transport';
import {
	entries,
	isEncryptedPdf,
	isPdf,
	isTimestampToken,
	isZip,
	openBundle,
	openEnvelope,
	read,
	ZipError,
	type Bundle,
	type Envelope,
} from './zip';

type NodeError = NodeApiError | NodeOperationError;

// The largest file the API accepts, to time-stamp inside or to verify.
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// A proof bundle weighs what its time-stamped PDF weighs, with its proof. Beyond this, a
// file is no proof of Obsignus, or it is a bundle kept with a large file: it is not read
// into memory.
const MAX_PROOF_BYTES = 2 * MAX_FILE_BYTES + 1024 * 1024;

const TEST_NOTE = 'This is a test time stamp, made with a test API key: it has no value as proof.';

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

interface Options {
	language?: string;
	outputBinaryPropertyName?: string;
}

/** A refusal of the node itself, before anything is sent. */
function refuse(
	this: IExecuteFunctions,
	itemIndex: number,
	message: string,
	description?: string,
): NodeOperationError {
	return new NodeOperationError(this.getNode(), message, { itemIndex, description });
}

const nameOf = (binary: IBinaryData, propertyName: string): string =>
	binary.fileName ??
	(binary.fileExtension ? `${propertyName}.${binary.fileExtension}` : propertyName);

/** The size of a binary, without reading it when n8n keeps it outside memory. */
async function sizeOf(
	this: IExecuteFunctions,
	itemIndex: number,
	propertyName: string,
	binary: IBinaryData,
): Promise<number> {
	if (binary.id) return (await this.helpers.getBinaryMetadata(binary.id)).fileSize;
	return (await this.helpers.getBinaryDataBuffer(itemIndex, propertyName)).length;
}

/** The SHA-256 hash of a binary, read as a stream: a hash has no size limit. */
async function sha256Of(
	this: IExecuteFunctions,
	itemIndex: number,
	propertyName: string,
	binary: IBinaryData,
): Promise<{ sha256: string; size: number }> {
	const hash = createHash('sha256');
	let size = 0;
	if (binary.id) {
		for await (const chunk of await this.helpers.getBinaryStream(binary.id)) {
			hash.update(chunk as Buffer);
			size += (chunk as Buffer).length;
		}
	} else {
		const buffer = await this.helpers.getBinaryDataBuffer(itemIndex, propertyName);
		hash.update(buffer);
		size = buffer.length;
	}
	return { sha256: hash.digest('hex'), size };
}

const sha256Bytes = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The name the API gives the bundle in Content-Disposition, kept when it is a plain file name.
function bundleName(response: FullResponse, id: string | undefined): string {
	const given = fileNameFromDisposition(header(response, 'content-disposition'));
	if (given && /^[\w.-]+\.zip$/.test(given)) return given;
	return id && /^[\w-]+$/.test(id) ? `obsignus-${id}.zip` : 'obsignus-timestamp.zip';
}

// The X-Quota headers: what the key may still time-stamp, and when that changes.
function quotaOf(response: FullResponse): IDataObject | undefined {
	const remaining = header(response, 'x-quota-remaining');
	if (remaining === undefined) return undefined;
	const count = (name: string): number | null => {
		const value = header(response, name);
		return value !== undefined && value !== '' && Number.isFinite(Number(value))
			? Number(value)
			: null;
	};
	return {
		mode: header(response, 'x-obsignus-mode') ?? null,
		remaining: count('x-quota-remaining'),
		limit: count('x-quota-limit'),
		used: count('x-quota-used'),
		reset: header(response, 'x-quota-reset') || null,
	};
}

// What the bundle says of itself: its entries and its journal. A bundle the node cannot
// read is still the proof: it is returned as it came, and the headers tell the rest.
function describeBundle(bundle: Buffer): { contents?: string[]; journal: IDataObject } {
	try {
		const list = entries(bundle);
		const journalEntry = list.find((entry) => entry.name === 'journal.json');
		const journal: unknown = journalEntry
			? JSON.parse(read(bundle, journalEntry).toString('utf8'))
			: {};
		return {
			contents: list.map((entry) => entry.name),
			journal:
				journal !== null && typeof journal === 'object' && !Array.isArray(journal)
					? (journal as IDataObject)
					: {},
		};
	} catch {
		return { journal: {} };
	}
}

async function timestamp(this: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData> {
	const propertyName = this.getNodeParameter('binaryPropertyName', itemIndex) as string;
	const sendPdf = this.getNodeParameter('timestampedPdf', itemIndex, false) as boolean;
	const options = this.getNodeParameter('options', itemIndex, {}) as Options;
	const binary = this.helpers.assertBinaryData(itemIndex, propertyName);
	const name = nameOf(binary, propertyName);
	const insteadByHash =
		'Time-stamp it by its hash instead, with Time-Stamped PDF off. Nothing was sent.';

	let sha256: string;
	let makeForm: () => FormData;
	if (sendPdf) {
		const size = await sizeOf.call(this, itemIndex, propertyName, binary);
		if (size > MAX_FILE_BYTES) {
			throw refuse.call(
				this,
				itemIndex,
				`${name} weighs ${megabytes(size)}, more than the 25 MB Obsignus accepts for a PDF to time-stamp inside`,
				'Time-stamp it by its hash instead, with Time-Stamped PDF off: a hash has no size limit. Nothing was sent.',
			);
		}
		const pdf = await this.helpers.getBinaryDataBuffer(itemIndex, propertyName);
		if (pdf.length === 0) {
			throw refuse.call(
				this,
				itemIndex,
				`${name} is empty`,
				'There is nothing to time-stamp. Nothing was sent.',
			);
		}
		if (!isPdf(pdf)) {
			throw refuse.call(
				this,
				itemIndex,
				`${name} is not a PDF`,
				`Only a PDF comes back with the time stamp inside it. ${insteadByHash}`,
			);
		}
		if (isEncryptedPdf(pdf)) {
			throw refuse.call(
				this,
				itemIndex,
				`${name} is protected with a password`,
				`Obsignus cannot put the time stamp inside it. ${insteadByHash}`,
			);
		}
		sha256 = sha256Bytes(pdf);
		makeForm = () => {
			const form = new FormData();
			form.append(
				'file',
				new Blob([pdf], { type: 'application/pdf' }),
				binary.fileName ?? 'document.pdf',
			);
			if (options.language) form.append('lang', options.language);
			return form;
		};
	} else {
		const hashed = await sha256Of.call(this, itemIndex, propertyName, binary);
		if (hashed.size === 0) {
			throw refuse.call(
				this,
				itemIndex,
				`${name} is empty`,
				'There is nothing to time-stamp. Nothing was sent.',
			);
		}
		sha256 = hashed.sha256;
		makeForm = () => {
			const form = new FormData();
			form.append('sha256', sha256);
			// Without a name, the bundle calls the file "document".
			if (binary.fileName) form.append('filename', binary.fileName);
			if (options.language) form.append('lang', options.language);
			return form;
		};
	}

	const response = await obsignusRequest.call(
		this,
		{ method: 'POST', url: '/timestamp', encoding: 'arraybuffer' },
		{ itemIndex, makeForm, spends: true },
	);
	if (response.statusCode !== 200) throw apiError.call(this, response, itemIndex);

	const bundle = Buffer.from(response.body as ArrayBuffer);
	const id = header(response, 'x-seal-id') ?? undefined;
	const { contents, journal } = describeBundle(bundle);
	const events = Array.isArray(journal.events) ? (journal.events as IDataObject[]) : [];
	const stamped = events.find((event) => event?.event === 'timestamped');
	const format =
		header(response, 'x-seal-format') ?? (journal.format as string | undefined) ?? null;
	const test = (header(response, 'x-obsignus-mode') ?? journal.mode) === 'test';
	const notes: string[] = [];
	if (sendPdf && format === 'asics') {
		notes.push(
			'Obsignus could not put the time stamp inside this PDF (a PDF certified against any change, or one it ' +
				`cannot read): the bundle holds ${binary.fileName ?? 'document.pdf'}.asics, an envelope that keeps the ` +
				'PDF unchanged with its time-stamp token.',
		);
	}
	if (test) notes.push(TEST_NOTE);
	const quota = quotaOf(response);

	const output = await this.helpers.prepareBinaryData(
		bundle,
		bundleName(response, id),
		'application/zip',
	);
	const items = this.getInputData();
	return {
		json: {
			timestamp_id: id ?? (journal.seal_id as string | undefined) ?? null,
			time: (stamped?.at as string | undefined) ?? null,
			level: header(response, 'x-seal-level') ?? (journal.level as string | undefined) ?? null,
			format,
			test,
			sent: sendPdf ? 'file' : 'hash',
			file_name: name,
			sha256,
			...(contents ? { contents } : {}),
			...(quota ? { quota } : {}),
			...(notes.length ? { note: notes.join(' ') } : {}),
		},
		binary: {
			...items[itemIndex].binary,
			[options.outputBinaryPropertyName || 'data']: output,
		},
		pairedItem: { item: itemIndex },
	};
}

// What the node found in the input of Verify, and what it sends for it.
const kindOf = (bytes: Buffer): 'zip' | 'pdf' | 'token' | 'other' => {
	if (isZip(bytes)) return 'zip';
	if (isPdf(bytes)) return 'pdf';
	if (isTimestampToken(bytes)) return 'token';
	return 'other';
};

async function verify(this: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData> {
	const propertyName = this.getNodeParameter('binaryPropertyName', itemIndex) as string;
	const documentField = (
		this.getNodeParameter('documentBinaryPropertyName', itemIndex, '') as string
	).trim();
	const binary = this.helpers.assertBinaryData(itemIndex, propertyName);
	const name = nameOf(binary, propertyName);
	const size = await sizeOf.call(this, itemIndex, propertyName, binary);
	if (size > MAX_PROOF_BYTES) {
		throw refuse.call(
			this,
			itemIndex,
			`${name} weighs ${megabytes(size)}, more than a proof bundle, a time-stamped PDF, an .asics envelope or a .tsr proof of Obsignus`,
			'If it is a proof bundle that also holds a large file, unzip it, then give its .tsr proof in Input Binary Field and that file in Document Binary Field.',
		);
	}
	const bytes = await this.helpers.getBinaryDataBuffer(itemIndex, propertyName);

	// The file the proof time-stamps, from Document Binary Field: only its hash is sent.
	const documentHash = async (): Promise<{ document: string; sha256: string }> => {
		const document = this.helpers.assertBinaryData(itemIndex, documentField);
		const { sha256 } = await sha256Of.call(this, itemIndex, documentField, document);
		return { document: nameOf(document, documentField), sha256 };
	};

	const send = async (
		makeForm: () => FormData,
		checked: IDataObject,
	): Promise<INodeExecutionData> => {
		const response = await obsignusRequest.call(
			this,
			{ method: 'POST', url: '/verify' },
			{ itemIndex, makeForm },
		);
		if (response.statusCode !== 200) throw apiError.call(this, response, itemIndex);
		return { json: { ...jsonBody(response), checked }, pairedItem: { item: itemIndex } };
	};
	// A time-stamped PDF, sent itself: its time stamp is inside it.
	const sendPdf = async (pdf: Buffer, pdfName: string, checked: IDataObject) => {
		if (pdf.length > MAX_FILE_BYTES) {
			throw refuse.call(
				this,
				itemIndex,
				`${pdfName} weighs ${megabytes(pdf.length)}, more than the 25 MB Obsignus verifies`,
			);
		}
		const note = documentField
			? {
					note: `${pdfName} carries its time stamp inside it and is verified on its own: Document Binary Field was not used.`,
				}
			: {};
		return send(
			() => {
				const form = new FormData();
				form.append('file', new Blob([pdf], { type: 'application/pdf' }), pdfName);
				return form;
			},
			{ document: pdfName, ...checked, sent: 'file', ...note },
		);
	};
	// A time-stamp token, with the hash of the file it covers: the file itself is not sent.
	const sendHash = async (token: Buffer, tokenName: string, sha256: string, checked: IDataObject) =>
		send(
			() => {
				const form = new FormData();
				form.append('signature', new Blob([token]), tokenName);
				form.append('sha256', sha256);
				return form;
			},
			{ ...checked, sent: 'hash' },
		);

	const kind = kindOf(bytes);
	if (kind === 'pdf') return sendPdf(bytes, name, { input: name, kind: 'pdf' });
	if (kind === 'token') {
		if (!documentField) {
			throw refuse.call(
				this,
				itemIndex,
				`${name} is a time-stamp proof`,
				'Set Document Binary Field to the binary field that holds the file it time-stamps. Only the hash of that file is sent.',
			);
		}
		const { document, sha256 } = await documentHash();
		return sendHash(bytes, name, sha256, { input: name, kind: 'token', document });
	}
	if (kind !== 'zip') {
		throw refuse.call(
			this,
			itemIndex,
			`${name} is not a proof bundle, a time-stamped PDF, an .asics envelope or a .tsr proof`,
			'To check a file, give its proof in Input Binary Field and the file in Document Binary Field.',
		);
	}

	let bundle: Bundle | null;
	let envelope: Envelope | null = null;
	try {
		bundle = openBundle(bytes);
		if (!bundle) envelope = openEnvelope(bytes);
	} catch (error) {
		if (!(error instanceof ZipError))
			throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
		throw refuse.call(
			this,
			itemIndex,
			`${name} cannot be opened`,
			`${error.message} Give it as it was received.`,
		);
	}

	if (envelope) {
		const checked = { input: name, kind: 'envelope' };
		const tokenName = `${envelope.file.name}.tst`;
		if (documentField) {
			const { document, sha256 } = await documentHash();
			return sendHash(envelope.token, tokenName, sha256, { ...checked, document });
		}
		return sendHash(envelope.token, tokenName, sha256Bytes(envelope.file.bytes), {
			...checked,
			document: `${envelope.file.name}, in the envelope`,
		});
	}
	if (!bundle) {
		throw refuse.call(
			this,
			itemIndex,
			`${name} is a ZIP archive, but not an Obsignus proof bundle or an .asics envelope`,
		);
	}

	// A proof bundle: what it holds decides what is checked.
	const checked = { input: name, kind: 'bundle' };
	const { object, token, journal } = bundle;
	const documentInfo = journal.document as IDataObject | undefined;
	const original =
		typeof documentInfo?.name === 'string' && documentInfo.name
			? (documentInfo.name.replace(/\\/g, '/').split('/').pop() as string)
			: undefined;
	const objectKind = kindOf(object.bytes);
	if (objectKind === 'pdf') {
		return sendPdf(object.bytes, object.name, {
			...checked,
			document: `${object.name}, in the bundle`,
		});
	}
	if (objectKind === 'zip') {
		let inner: Envelope | null = null;
		try {
			inner = openEnvelope(object.bytes);
		} catch (error) {
			if (!(error instanceof ZipError))
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
		}
		if (!inner) {
			throw refuse.call(
				this,
				itemIndex,
				`The envelope ${object.name} in ${name} cannot be read, or holds no time-stamp token`,
			);
		}
		const tokenName = `${inner.file.name}.tsr`;
		if (documentField) {
			const { document, sha256 } = await documentHash();
			return sendHash(token, tokenName, sha256, { ...checked, document });
		}
		return sendHash(token, tokenName, sha256Bytes(inner.file.bytes), {
			...checked,
			document: `${inner.file.name}, in the envelope ${object.name}`,
		});
	}
	if (objectKind === 'token') {
		// The file kept with its proof: its hash is computed here, as for any other file.
		if (!documentField && bundle.file) {
			let kept: Buffer;
			try {
				kept = read(bytes, bundle.file.entry);
			} catch (error) {
				if (!(error instanceof ZipError))
					throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
				throw refuse.call(
					this,
					itemIndex,
					'The file in this proof bundle cannot be read',
					`${error.message} Set Document Binary Field to the binary field that holds ${bundle.file.name}. Only its SHA-256 hash is sent.`,
				);
			}
			return sendHash(object.bytes, object.name, sha256Bytes(kept), {
				...checked,
				document: `${bundle.file.name}, in the bundle`,
			});
		}
		if (!documentField) {
			const fileName = original ?? object.name.replace(/\.tsr$/i, '');
			throw refuse.call(
				this,
				itemIndex,
				`This proof bundle time-stamps ${fileName} by its hash`,
				`Set Document Binary Field to the binary field that holds ${fileName}. Only its SHA-256 hash is sent.`,
			);
		}
		const { document, sha256 } = await documentHash();
		return sendHash(object.bytes, object.name, sha256, { ...checked, document });
	}
	throw refuse.call(
		this,
		itemIndex,
		`${name} holds ${object.name}, which is not a time-stamp proof this node can check`,
	);
}

export class Obsignus implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Obsignus',
		name: 'obsignus',
		icon: { light: 'file:obsignus.svg', dark: 'file:obsignus.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Give files a qualified electronic time stamp under the EU eIDAS regulation, sending only their hash, and verify time stamps',
		defaults: {
			name: 'Obsignus',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'obsignusApi',
				required: true,
			},
		],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		const continueOnFail = this.continueOnFail();
		const returnData: INodeExecutionData[] = [];

		let run: (this: IExecuteFunctions, itemIndex: number) => Promise<INodeExecutionData>;
		if (resource === 'file' && operation === 'timestamp') run = timestamp;
		else if (resource === 'file' && operation === 'verify') run = verify;
		else if (resource === 'account' && operation === 'getQuota') {
			run = async function (this: IExecuteFunctions, itemIndex: number) {
				const response = await obsignusRequest.call(
					this,
					{ method: 'GET', url: '/quota' },
					{ itemIndex },
				);
				if (response.statusCode !== 200) throw apiError.call(this, response, itemIndex);
				return { json: jsonBody(response), pairedItem: { item: itemIndex } };
			};
		} else {
			throw new NodeOperationError(
				this.getNode(),
				`The operation "${operation}" is not supported for the resource "${resource}"`,
			);
		}

		// Set once no other request of the run can succeed: the key is rejected, its time
		// stamps are used up, or Obsignus cannot be reached.
		let stopError: NodeError | undefined;
		for (let i = 0; i < items.length; i++) {
			try {
				if (stopError) throw stopError;
				returnData.push(await run.call(this, i));
			} catch (error) {
				const nodeError: NodeError =
					error instanceof NodeApiError || error instanceof NodeOperationError
						? error
						: new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
				if (stopsTheRun(error)) stopError = nodeError;
				if (!continueOnFail) throw nodeError;
				returnData.push({ json: { error: nodeError.message }, pairedItem: { item: i } });
			}
		}

		return [returnData];
	}
}
