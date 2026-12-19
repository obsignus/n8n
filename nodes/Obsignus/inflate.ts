// Raw DEFLATE decompression (RFC 1951), for the entries of a ZIP archive. n8n Cloud gives
// community nodes no zlib, so the proof bundle of Obsignus, a ZIP archive whose entries are
// deflated, is opened with this decoder. It follows the reference decoder of zlib, puff.c.

/** Compressed data that cannot be decoded, or that does not have the size announced. */
class InflateError extends Error {}

// Base lengths and extra bits of the length symbols 257 to 285 (RFC 1951, 3.2.5).
const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
	163, 195, 227, 258,
];
const LENGTH_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
// Base distances and extra bits of the distance symbols 0 to 29.
const DISTANCE_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
	3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA = [
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
// The order in which the lengths of the code length code come (3.2.7).
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A canonical Huffman code: how many codes of each length, and the symbols in code order. */
interface Code {
	counts: Uint16Array;
	symbols: Uint16Array;
}

function buildCode(lengths: ArrayLike<number>, start: number, n: number): Code {
	const counts = new Uint16Array(16);
	for (let i = 0; i < n; i++) counts[lengths[start + i]]++;
	counts[0] = 0;
	let left = 1;
	for (let length = 1; length < 16; length++) {
		left = left * 2 - counts[length];
		if (left < 0) throw new InflateError('The compressed data is damaged.');
	}
	const offsets = new Uint16Array(16);
	for (let length = 1; length < 15; length++)
		offsets[length + 1] = offsets[length] + counts[length];
	const symbols = new Uint16Array(n);
	for (let i = 0; i < n; i++) {
		const length = lengths[start + i];
		if (length !== 0) symbols[offsets[length]++] = i;
	}
	return { counts, symbols };
}

const FIXED = (() => {
	const lengths = new Uint8Array(288 + 30);
	lengths.fill(8, 0, 144);
	lengths.fill(9, 144, 256);
	lengths.fill(7, 256, 280);
	lengths.fill(8, 280, 288);
	lengths.fill(5, 288);
	return { literals: buildCode(lengths, 0, 288), distances: buildCode(lengths, 288, 30) };
})();

/**
 * Decompresses raw DEFLATE data that must give exactly `size` bytes: the size the ZIP
 * archive announces. Decoding stops past that size, so a crafted archive cannot fill memory.
 * Null when the data is damaged, or does not give that size.
 */
export function inflateRaw(input: Uint8Array, size: number): Buffer | null {
	try {
		return inflate(input, size);
	} catch {
		// An InflateError: decoding works on bytes alone, nothing else can fail.
		return null;
	}
}

function inflate(input: Uint8Array, size: number): Buffer {
	const output = Buffer.alloc(size);
	let written = 0;
	let position = 0;
	let bitBuffer = 0;
	let bitCount = 0;

	const damaged = () => new InflateError('The compressed data is damaged.');

	const bits = (need: number): number => {
		let value = bitBuffer;
		while (bitCount < need) {
			if (position >= input.length) throw damaged();
			value |= input[position++] << bitCount;
			bitCount += 8;
		}
		bitBuffer = value >>> need;
		bitCount -= need;
		return value & ((1 << need) - 1);
	};

	const decode = (code: Code): number => {
		let value = 0;
		let first = 0;
		let index = 0;
		for (let length = 1; length < 16; length++) {
			value |= bits(1);
			const count = code.counts[length];
			if (value - count < first) return code.symbols[index + (value - first)];
			index += count;
			first = (first + count) * 2;
			value *= 2;
		}
		throw damaged();
	};

	const tooLarge = () => new InflateError('The compressed data is larger than announced.');

	const copyBlock = (): void => {
		// A stored block starts on a byte boundary: the bits left in the buffer are dropped.
		bitBuffer = 0;
		bitCount = 0;
		if (position + 4 > input.length) throw damaged();
		const length = input[position] | (input[position + 1] << 8);
		const complement = input[position + 2] | (input[position + 3] << 8);
		position += 4;
		if (length !== (~complement & 0xffff)) throw damaged();
		if (position + length > input.length) throw damaged();
		if (written + length > size) throw tooLarge();
		output.set(input.subarray(position, position + length), written);
		position += length;
		written += length;
	};

	const decodeBlock = (literals: Code, distances: Code): void => {
		for (;;) {
			let symbol = decode(literals);
			if (symbol < 256) {
				if (written >= size) throw tooLarge();
				output[written++] = symbol;
			} else if (symbol === 256) {
				return;
			} else {
				symbol -= 257;
				if (symbol >= 29) throw damaged();
				const length = LENGTH_BASE[symbol] + bits(LENGTH_EXTRA[symbol]);
				const distanceSymbol = decode(distances);
				if (distanceSymbol >= 30) throw damaged();
				const distance = DISTANCE_BASE[distanceSymbol] + bits(DISTANCE_EXTRA[distanceSymbol]);
				if (distance > written) throw damaged();
				if (written + length > size) throw tooLarge();
				// Byte by byte: the copy may overlap the bytes it writes.
				for (let i = 0; i < length; i++, written++) output[written] = output[written - distance];
			}
		}
	};

	const dynamicCodes = (): { literals: Code; distances: Code } => {
		const literalCount = bits(5) + 257;
		const distanceCount = bits(5) + 1;
		const lengthCount = bits(4) + 4;
		if (literalCount > 286 || distanceCount > 30) throw damaged();
		const lengths = new Uint8Array(320);
		for (let i = 0; i < lengthCount; i++) lengths[CODE_LENGTH_ORDER[i]] = bits(3);
		const lengthCode = buildCode(lengths, 0, 19);
		lengths.fill(0);
		for (let i = 0; i < literalCount + distanceCount;) {
			const symbol = decode(lengthCode);
			if (symbol < 16) {
				lengths[i++] = symbol;
				continue;
			}
			let repeat: number;
			let value = 0;
			if (symbol === 16) {
				if (i === 0) throw damaged();
				value = lengths[i - 1];
				repeat = 3 + bits(2);
			} else if (symbol === 17) {
				repeat = 3 + bits(3);
			} else {
				repeat = 11 + bits(7);
			}
			if (i + repeat > literalCount + distanceCount) throw damaged();
			while (repeat-- > 0) lengths[i++] = value;
		}
		// A block without an end-of-block code could never end.
		if (lengths[256] === 0) throw damaged();
		return {
			literals: buildCode(lengths, 0, literalCount),
			distances: buildCode(lengths, literalCount, distanceCount),
		};
	};

	let last = 0;
	while (last === 0) {
		last = bits(1);
		const type = bits(2);
		if (type === 0) copyBlock();
		else if (type === 1) decodeBlock(FIXED.literals, FIXED.distances);
		else if (type === 2) {
			const { literals, distances } = dynamicCodes();
			decodeBlock(literals, distances);
		} else throw damaged();
	}
	if (written !== size) throw damaged();
	return output;
}
