/**
 * SHA-256 without `node:crypto`, for code that runs in Node, in workerd and in a browser alike.
 *
 * - `sha256Hex` is synchronous and pure (FIPS 180-4). The digests that name things synchronously today (being ids,
 *   Meaningful Object refs, binding digests, the graph-plan digest) keep their signatures and their bytes with it.
 * - `sha256HexAsync` is WebCrypto (`crypto.subtle.digest`), the native path in a Worker. Both answer the same hex for
 *   the same input; `test/sha256.test.ts` checks them against each other and against `node:crypto`.
 *
 * A string is hashed as its UTF-8 bytes (`TextEncoder`), which is what `createHash().update(string)` hashes: a lone
 * surrogate becomes U+FFFD in both.
 */

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);

const encoder = new TextEncoder();

function bytesOf(data: string | Uint8Array): Uint8Array {
	return typeof data === "string" ? encoder.encode(data) : data;
}

function rotr(x: number, n: number): number {
	return (x >>> n) | (x << (32 - n));
}

/** FIPS 180-4 SHA-256 over whole bytes. */
export function sha256Bytes(data: string | Uint8Array): Uint8Array {
	const message = bytesOf(data);
	const total = Math.ceil((message.length + 9) / 64) * 64;
	const padded = new Uint8Array(total);
	padded.set(message);
	padded[message.length] = 0x80;
	const view = new DataView(padded.buffer);
	const bits = message.length * 8;
	view.setUint32(total - 8, Math.floor(bits / 0x100000000));
	view.setUint32(total - 4, bits >>> 0);
	const H = new Uint32Array([
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	]);
	const W = new Uint32Array(64);
	for (let offset = 0; offset < total; offset += 64) {
		for (let t = 0; t < 16; t++) W[t] = view.getUint32(offset + t * 4);
		for (let t = 16; t < 64; t++) {
			const x = W[t - 15];
			const y = W[t - 2];
			W[t] =
				W[t - 16] + (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) + W[t - 7] + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10));
		}
		let a = H[0];
		let b = H[1];
		let c = H[2];
		let d = H[3];
		let e = H[4];
		let f = H[5];
		let g = H[6];
		let h = H[7];
		for (let t = 0; t < 64; t++) {
			const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[t] + W[t]) | 0;
			const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
			h = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		H[0] += a;
		H[1] += b;
		H[2] += c;
		H[3] += d;
		H[4] += e;
		H[5] += f;
		H[6] += g;
		H[7] += h;
	}
	const out = new Uint8Array(32);
	const outView = new DataView(out.buffer);
	for (let i = 0; i < 8; i++) outView.setUint32(i * 4, H[i]);
	return out;
}

export function toHex(bytes: Uint8Array): string {
	let hex = "";
	for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

/** SHA-256 hex of a string's UTF-8 bytes (or of bytes): the same answer as `createHash("sha256")…digest("hex")`. */
export function sha256Hex(data: string | Uint8Array): string {
	return toHex(sha256Bytes(data));
}

/** The same digest through WebCrypto, the native path where `crypto.subtle` exists (workerd, browsers, Node ≥ 19). */
export async function sha256HexAsync(data: string | Uint8Array): Promise<string> {
	const subtle = (globalThis as { crypto?: { subtle?: SubtleDigest } }).crypto?.subtle;
	if (!subtle) return sha256Hex(data);
	return toHex(new Uint8Array(await subtle.digest("SHA-256", bytesOf(data))));
}

interface SubtleDigest {
	digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>;
}
