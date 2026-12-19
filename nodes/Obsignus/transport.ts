import type { IDataObject, IExecuteFunctions, IHttpRequestOptions, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

import { version } from '../../package.json';

const BASE_URL = 'https://api.obsignus.com/v1';

const USER_AGENT = `n8n-nodes-obsignus/${version}`;

// A time stamp takes seconds; the rest is the transfer of a PDF of up to 25 MB, both ways.
const REQUEST_TIMEOUT_MS = 300_000;

// The API answers 429 `rate_limited` (10 requests per second per key, in bursts of up to
// 20) with a Retry-After header, before it does anything: such a call is safe to send again.
// Nothing else is retried, a 503 least of all: on a time stamp, it may come after the
// time-stamping authority was called.
const MAX_RETRIES = 3;
const MAX_RETRY_AFTER_SECONDS = 30;

export const DASHBOARD_URL = 'https://obsignus.com/dashboard/';
const PRICING_URL = 'https://obsignus.com/pricing/';
const SUPPORT = 'contact@obsignus.com';

// Once one of these comes back, no other request of the run can succeed.
const STOP_CODES = new Set([
	'missing_api_key',
	'invalid_api_key',
	'no_seals_left',
	'trial_exhausted',
	'trial_expired',
	'test_daily_limit',
]);

export interface FullResponse {
	body: unknown;
	headers: Record<string, string | string[] | undefined>;
	statusCode: number;
}

function isObject(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The JSON body of a response, also when it was requested as binary. */
export function jsonBody(response: FullResponse): IDataObject {
	const { body } = response;
	if (isObject(body) && !Buffer.isBuffer(body) && !(body instanceof ArrayBuffer)) return body;
	if (Buffer.isBuffer(body) || body instanceof ArrayBuffer) {
		try {
			const parsed: unknown = JSON.parse(Buffer.from(body as ArrayBuffer).toString('utf8'));
			if (isObject(parsed)) return parsed;
		} catch {
			// Not JSON: an HTML error page from a proxy, for example.
		}
	}
	return {};
}

export function errorCode(response: FullResponse): string | undefined {
	const code = jsonBody(response).error;
	return typeof code === 'string' ? code : undefined;
}

export function header(response: FullResponse, name: string): string | undefined {
	const value = response.headers[name];
	return Array.isArray(value) ? value[0] : value;
}

function retryAfterMs(response: FullResponse): number {
	const fromBody = jsonBody(response).retry_after;
	const seconds = Number(header(response, 'retry-after') ?? fromBody);
	const wait =
		Number.isFinite(seconds) && seconds >= 0
			? Math.min(seconds, MAX_RETRY_AFTER_SECONDS)
			: MAX_RETRY_AFTER_SECONDS;
	return wait * 1000 + 250;
}

// The pricing page the API names in a refusal, when it is one of Obsignus.
const pricing = (body: IDataObject): string =>
	typeof body.pricing_url === 'string' && /^https:\/\/obsignus\.com\//.test(body.pricing_url)
		? body.pricing_url
		: PRICING_URL;

type Message = [message: string, description?: string];

const BAD_KEY: Message = [
	'Invalid Obsignus API key',
	`Check the API key in the Obsignus credential: it may have been revoked or mistyped. Keys are created in the API tab of your Obsignus dashboard, ${DASHBOARD_URL}`,
];

// One entry per code of the `error` field. The codes a request of this node cannot meet (a
// malformed field, both the file and its hash) keep the message of the API.
const MESSAGES: Record<string, Message | ((body: IDataObject) => Message)> = {
	missing_api_key: BAD_KEY,
	invalid_api_key: BAD_KEY,
	no_seals_left: (body) => [
		'The Obsignus account of this API key has no time stamp left',
		`Buy a pack to continue: ${pricing(body)}`,
	],
	trial_exhausted: (body) => [
		'The free time stamps of this Obsignus account are used up',
		`Buy a pack to continue: ${pricing(body)}`,
	],
	trial_expired: (body) => [
		'The free time stamps of this Obsignus account have expired',
		`Buy a pack to continue: ${pricing(body)}`,
	],
	test_daily_limit: (body) => [
		'This test key has made all its test time stamps for today',
		`A test key makes ${Number.isInteger(body.limit) ? `${String(body.limit)} ` : ''}test time stamps a day. It can time-stamp again after midnight UTC${typeof body.reset_at === 'string' ? ` (${body.reset_at})` : ''}.`,
	],
	rate_limited: [
		'Obsignus rate limit reached',
		'The API accepts 10 requests per second per API key. The node waited and retried several times: another workflow may be using the same key.',
	],
	file_empty: ['The file is empty'],
	file_too_large: ['The file is larger than the 25 MB Obsignus accepts'],
	pdf_unreadable: ['Obsignus cannot read this PDF', 'It may be damaged or incomplete.'],
	pdf_encrypted: [
		'This PDF is protected with a password',
		'The time stamps inside it cannot be read. Verify its .asics envelope instead, or the PDF with its .tsr proof.',
	],
	signature_unreadable: [
		'The time-stamp proof cannot be read',
		'Give the .tsr file as it was received.',
	],
	unsupported_digest_algorithm: [
		'This proof covers a hash other than SHA-256',
		'It cannot be checked with the SHA-256 hash the node computes.',
	],
	container_unreadable: [
		'This file does not open as an .asics envelope',
		'Give the envelope as it was received.',
	],
	container_too_large: ['The file in this envelope is larger than the 25 MB Obsignus verifies'],
	timestamp_unavailable: [
		'The time-stamping service is temporarily unavailable',
		'Nothing was counted. Try again in a few minutes.',
	],
	service_unavailable: [
		'Obsignus is temporarily unavailable',
		'Nothing was counted. Try again in a few minutes.',
	],
	internal_error: [
		'Obsignus had an internal error',
		`Nothing was counted. Try again; if it happens again, write to ${SUPPORT}.`,
	],
	not_found: [
		'This Obsignus operation is not available',
		'Update the Obsignus node, or try again later.',
	],
};

const stopErrors = new WeakSet<NodeApiError>();

/** The error of a response that is not a success, with a message that says what to do. */
export function apiError(
	this: IExecuteFunctions,
	response: FullResponse,
	itemIndex: number,
): NodeApiError {
	const body = jsonBody(response);
	const code = errorCode(response);
	const entry =
		code !== undefined && Object.prototype.hasOwnProperty.call(MESSAGES, code)
			? MESSAGES[code]
			: undefined;
	let message: Message;
	if (entry) {
		message = typeof entry === 'function' ? entry(body) : entry;
	} else if (response.statusCode === 401) {
		message = BAD_KEY;
	} else if (response.statusCode >= 500) {
		message = ['Obsignus is temporarily unavailable', 'Try again in a few minutes.'];
	} else {
		const said =
			typeof body.message === 'string' && body.message.trim()
				? body.message.trim().slice(0, 300)
				: undefined;
		message = [
			code
				? `Obsignus refused the request (${code})`
				: `Obsignus returned HTTP ${response.statusCode}`,
			said,
		];
	}
	const error = new NodeApiError(this.getNode(), body as JsonObject, {
		message: message[0],
		description: message[1],
		httpCode: String(response.statusCode),
		itemIndex,
	});
	if (code && STOP_CODES.has(code)) stopErrors.add(error);
	return error;
}

/** Whether the error means that no other request of the run can succeed. */
export function stopsTheRun(error: unknown): boolean {
	return error instanceof NodeApiError && stopErrors.has(error);
}

// The error and the errors under it, through their `cause`: n8n wraps any error of a
// request in a NodeApiError of its own.
function causes(error: unknown): object[] {
	const chain: object[] = [];
	for (
		let current = error;
		typeof current === 'object' && current !== null && !chain.includes(current);
		current = (current as { cause?: unknown }).cause
	) {
		chain.push(current);
	}
	return chain;
}

// The code of the network error under an error, such as ECONNREFUSED or ETIMEDOUT.
function networkCode(error: unknown): string | undefined {
	for (const current of causes(error)) {
		const { code } = current as { code?: unknown };
		if (typeof code === 'string' && /^E[A-Z_]+$/.test(code)) return code;
	}
	return undefined;
}

// The connection was never made: nothing reached Obsignus.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
const TIMEOUTS = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);

/** The error of a request that got no response at all. It stops the run. */
function networkError(
	this: IExecuteFunctions,
	error: unknown,
	itemIndex: number,
	spends: boolean,
): NodeApiError {
	const code = networkCode(error);
	const timedOut = code !== undefined && TIMEOUTS.has(code);
	let message: Message;
	if (code !== undefined && NOT_SENT.has(code)) {
		message = [
			'Could not reach Obsignus',
			'Check the network connection of n8n and try again. Nothing was sent.',
		];
	} else {
		message = [
			timedOut ? 'Obsignus did not answer in time' : 'The connection to Obsignus was lost',
			spends
				? 'The time stamp may have been made and counted: get the quota of the API key to see before trying again.'
				: 'Try again in a moment.',
		];
	}
	// The code stays out of the error response: n8n would replace the message with its own,
	// which suggests Retry on Fail, and a time stamp sent again is a second time stamp.
	const nodeError = new NodeApiError(
		this.getNode(),
		{ message: message[0], network_error: code ?? null } as JsonObject,
		{ message: message[0], description: message[1], itemIndex },
	);
	stopErrors.add(nodeError);
	return nodeError;
}

export interface RequestOptions {
	/** The input item the request is for. */
	itemIndex: number;
	/** Builds the multipart body of each attempt: a sent body cannot be sent again. */
	makeForm?: () => FormData;
	/** Whether the request may spend a time stamp. */
	spends?: boolean;
}

/** A request to the API, retried on a rate limit. Any HTTP status comes back as a response. */
export async function obsignusRequest(
	this: IExecuteFunctions,
	options: IHttpRequestOptions,
	{ itemIndex, makeForm, spends = false }: RequestOptions,
): Promise<FullResponse> {
	const request: IHttpRequestOptions = {
		...options,
		url: `${BASE_URL}${options.url}`,
		headers: { ...options.headers, 'User-Agent': USER_AGENT },
		timeout: REQUEST_TIMEOUT_MS,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
	};

	for (let attempt = 0; ; attempt++) {
		let response: FullResponse;
		try {
			response = (await this.helpers.httpRequestWithAuthentication.call(this, 'obsignusApi', {
				...request,
				...(makeForm ? { body: makeForm() as unknown as IDataObject } : {}),
			})) as FullResponse;
		} catch (error) {
			// A missing credential, or a run cancelled: n8n words these itself, even once it has
			// wrapped them in a NodeApiError. Wrapping one of its errors again gives it back unchanged.
			if (error instanceof NodeOperationError) throw new NodeOperationError(this.getNode(), error);
			if (stoppedByN8n(error)) throw new NodeApiError(this.getNode(), error as JsonObject);
			throw networkError.call(this, error, itemIndex, spends);
		}
		const retryable = response.statusCode === 429 && errorCode(response) === 'rate_limited';
		if (!retryable || attempt >= MAX_RETRIES) return response;
		await sleep(retryAfterMs(response));
	}
}

// A request that n8n did not send (no credential), or aborted because the run was
// cancelled: n8n words these itself.
function stoppedByN8n(error: unknown): boolean {
	return causes(error).some((current) => {
		const { code, name } = current as { code?: unknown; name?: unknown };
		return (
			current instanceof NodeOperationError ||
			code === 'ERR_CANCELED' ||
			name === 'AbortError' ||
			name === 'CanceledError'
		);
	});
}

/** The file name from a Content-Disposition header, preferring its UTF-8 form. */
export function fileNameFromDisposition(disposition: string | undefined): string | undefined {
	if (!disposition) return undefined;
	const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
	if (encoded) {
		try {
			return decodeURIComponent(encoded[1]);
		} catch {
			// Badly encoded: fall back to the plain ASCII name below.
		}
	}
	return /filename="([^"]*)"/i.exec(disposition)?.[1];
}
