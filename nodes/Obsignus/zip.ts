// The files the node opens: the proof bundle of Obsignus, a ZIP archive; the .asics envelope
// (ASiC-S), a ZIP archive that holds a file and its time-stamp token; the time-stamp proof
// (.tsr) and the PDF, recognised by their first bytes.
import { inflateRaw } from './inflate';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
// A proof bundle has six entries, an envelope three: far fewer than this.
const MAX_ENTRIES = 64;
// Uncompressed size of an entry the node reads: a time-stamped PDF of 25 MB, with the
// validation data added to it, fits.
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;

/** A ZIP archive that cannot be read: damaged, encrypted, or not made as these are. */
export class ZipError extends Error {}

export interface Entry {
	name: string;
	encrypted: boolean;
	method: number;
	compressedSize: number;
	size: number;
	local: number;
}

export const isZip = (bytes: Buffer): boolean =>
	bytes.length >= 4 && bytes.readUInt32LE(0) === LOCAL;

// The header of a PDF may come after up to 1,024 bytes (ISO 32000, 7.5.2).
export const isPdf = (bytes: Buffer): boolean => bytes.subarray(0, 1024).includes('%PDF-');

// A PDF that is encrypted names its encryption dictionary in its trailer, or in the
// dictionary of its cross-reference stream: neither is compressed.
export const isEncryptedPdf = (bytes: Buffer): boolean =>
	/\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(bytes.toString('latin1'));

const SIGNED_DATA_OID = Buffer.from('06092a864886f70d010702', 'hex');

// The start and the length of the content of the DER element at `i`; null when it is cut short.
function derHeader(der: Buffer, i: number): [number, number | null] | null {
	if (i + 2 > der.length) return null;
	let length = der[i + 1];
	let start = i + 2;
	if (length === 0x80) return [start, null];
	if (length > 0x80) {
		const count = length & 0x7f;
		if (count > 4 || start + count > der.length) return null;
		length = 0;
		for (let k = 0; k < count; k++) length = length * 256 + der[start++];
	}
	return [start, length];
}

const signedDataAt = (der: Buffer, i: number): boolean =>
	der.subarray(i, i + SIGNED_DATA_OID.length).equals(SIGNED_DATA_OID);

/**
 * A time-stamp proof: an RFC 3161 response (.tsr), a status then the token, or the token
 * alone (.tst), a CMS SignedData. Only the first bytes are read; Obsignus reads the rest.
 */
export function isTimestampToken(der: Buffer): boolean {
	if (der[0] !== 0x30) return false;
	const outer = derHeader(der, 0);
	if (!outer) return false;
	const i = outer[0];
	if (signedDataAt(der, i)) return true;
	if (der[i] !== 0x30) return false;
	const status = derHeader(der, i);
	if (!status || status[1] === null) return false;
	const j = status[0] + status[1];
	if (der[j] !== 0x30) return false;
	const token = derHeader(der, j);
	return token !== null && signedDataAt(der, token[0]);
}

// Archives made by the Finder of macOS hold UTF-8 names without the flag that says so.
function entryName(bytes: Buffer, utf8: boolean): string {
	const name = bytes.toString('utf8');
	return utf8 || !name.includes('\ufffd') ? name : bytes.toString('latin1');
}

/** The entries of the central directory of a ZIP archive: name, method, sizes and position. */
export function entries(zip: Buffer): Entry[] {
	// The end of the central directory is in the last 22 bytes, after a comment of up to 65,535.
	let eocd = -1;
	for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
		if (zip.readUInt32LE(i) === EOCD) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new ZipError('The archive has no central directory.');
	const count = zip.readUInt16LE(eocd + 10);
	const size = zip.readUInt32LE(eocd + 12);
	const offset = zip.readUInt32LE(eocd + 16);
	if (count > MAX_ENTRIES) throw new ZipError('The archive has too many entries.');
	if (offset + size > eocd) throw new ZipError('The central directory is out of the archive.');
	const list: Entry[] = [];
	for (let p = offset, n = 0; n < count; n++) {
		if (p + 46 > eocd || zip.readUInt32LE(p) !== CENTRAL) {
			throw new ZipError('The central directory is damaged.');
		}
		const flags = zip.readUInt16LE(p + 8);
		const nameLength = zip.readUInt16LE(p + 28);
		list.push({
			name: entryName(zip.subarray(p + 46, p + 46 + nameLength), (flags & 0x800) !== 0),
			encrypted: (flags & 1) === 1,
			method: zip.readUInt16LE(p + 10),
			compressedSize: zip.readUInt32LE(p + 20),
			size: zip.readUInt32LE(p + 24),
			local: zip.readUInt32LE(p + 42),
		});
		p += 46 + nameLength + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
	}
	return list;
}

/** The content of an entry, stored or deflated. */
export function read(zip: Buffer, entry: Entry): Buffer {
	if (entry.encrypted) throw new ZipError(`${entry.name} is encrypted.`);
	if (entry.size > MAX_ENTRY_BYTES) throw new ZipError(`${entry.name} is too large.`);
	const p = entry.local;
	if (p + 30 > zip.length || zip.readUInt32LE(p) !== LOCAL) {
		throw new ZipError(`${entry.name} is damaged.`);
	}
	const start = p + 30 + zip.readUInt16LE(p + 26) + zip.readUInt16LE(p + 28);
	const data = zip.subarray(start, start + entry.compressedSize);
	if (data.length !== entry.compressedSize) throw new ZipError(`${entry.name} is cut short.`);
	if (entry.method === 0) {
		if (data.length !== entry.size) throw new ZipError(`${entry.name} is damaged.`);
		return data;
	}
	if (entry.method !== 8) {
		throw new ZipError(`${entry.name} uses a compression method this node does not read.`);
	}
	const inflated = inflateRaw(data, entry.size);
	if (!inflated) throw new ZipError(`${entry.name} is damaged.`);
	return inflated;
}

const baseName = (name: string): string => name.replace(/\\/g, '/').split('/').pop() ?? name;
const ignored = (entry: Entry): boolean =>
	entry.name.endsWith('/') ||
	entry.name.startsWith('__MACOSX/') ||
	baseName(entry.name) === '.DS_Store';

// The files every proof bundle holds, besides the object time-stamped.
const BUNDLE_FILES = [
	'timestamp.tsr',
	'certificates.pem',
	'SHA256SUMS',
	'attestation.txt',
	'journal.json',
];

// The longest name Obsignus gives a file.
const MAX_NAME = 120;

// The name of a file as Obsignus writes it on its proof: accents composed, no invisible
// character, blanks closed up, and cut to 120 characters with its extension kept.
function plainName(name: string): string {
	const plain = name.normalize('NFC').replace(/\p{C}/gu, '').replace(/\s+/g, ' ').trim();
	const parts = plain.length > MAX_NAME ? /^(.+?)(\.[^.]{0,16})?$/.exec(plain) : null;
	if (!parts) return plain;
	const [, stem, extension = ''] = parts;
	return stem.slice(0, MAX_NAME - extension.length).trimEnd() + extension;
}

// A file kept with its proof: of two entries, `<name>` and `<name>.tsr`. Null otherwise.
function fileAndProof(objects: Entry[]): { file: Entry; proof: Entry } | null {
	if (objects.length !== 2) return null;
	const proves = (proof: Entry, file: Entry): boolean => {
		const name = baseName(proof.name);
		return name.endsWith('.tsr') && plainName(name.slice(0, -4)) === plainName(baseName(file.name));
	};
	const [first, second] = objects;
	if (proves(second, first)) return { file: first, proof: second };
	if (proves(first, second)) return { file: second, proof: first };
	return null;
}

export interface Bundle {
	journal: Record<string, unknown>;
	object: { name: string; bytes: Buffer };
	file: { name: string; entry: Entry } | null;
	token: Buffer;
}

/**
 * An Obsignus proof bundle: its journal, the object it holds (the .tsr proof of a hash, the
 * time-stamped PDF or the .asics envelope) and its time-stamp token. `file` is the file that
 * the proof time-stamps, when it was kept in the bundle: its name and its entry, to read
 * only when it is needed; null otherwise. Null when the archive is not a bundle.
 */
export function openBundle(zip: Buffer): Bundle | null {
	const known = new Map<string, Entry>();
	const objects: Entry[] = [];
	for (const entry of entries(zip)) {
		if (ignored(entry)) continue;
		if (BUNDLE_FILES.includes(baseName(entry.name))) known.set(baseName(entry.name), entry);
		else objects.push(entry);
	}
	const tokenEntry = known.get('timestamp.tsr');
	const journalEntry = known.get('journal.json');
	const kept = fileAndProof(objects);
	const object = kept ? kept.proof : objects[0];
	if (
		!tokenEntry ||
		!journalEntry ||
		!known.has('attestation.txt') ||
		(!kept && objects.length !== 1)
	) {
		return null;
	}
	const text = read(zip, journalEntry).toString('utf8');
	let journal: unknown = null;
	try {
		journal = JSON.parse(text);
	} catch {
		// Not JSON: refused below.
	}
	if (journal === null || typeof journal !== 'object' || Array.isArray(journal)) {
		throw new ZipError('journal.json cannot be read.');
	}
	return {
		journal: journal as Record<string, unknown>,
		object: { name: baseName(object.name), bytes: read(zip, object) },
		file: kept && { name: baseName(kept.file.name), entry: kept.file },
		token: read(zip, tokenEntry),
	};
}

const ASIC_S = 'application/vnd.etsi.asic-s+zip';

export interface Envelope {
	file: { name: string; bytes: Buffer };
	token: Buffer;
}

/**
 * An ASiC-S envelope with a time-stamp token: the file it holds and the token. Null when
 * the archive is not one, or holds a signature instead of a time-stamp token.
 */
export function openEnvelope(zip: Buffer): Envelope | null {
	const list = entries(zip);
	const mimetype = list.find((entry) => entry.name === 'mimetype');
	const token = list.find((entry) => entry.name === 'META-INF/timestamp.tst');
	const data = list.filter(
		(entry) =>
			entry.name !== 'mimetype' && !entry.name.startsWith('META-INF/') && !entry.name.endsWith('/'),
	);
	if (!mimetype || !token || data.length !== 1) return null;
	if (read(zip, mimetype).toString('latin1').trim() !== ASIC_S) return null;
	return {
		file: { name: baseName(data[0].name), bytes: read(zip, data[0]) },
		token: read(zip, token),
	};
}
