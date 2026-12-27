import type { MockedResponse } from '../responder.mock.js';
import type { Response } from 'express';
import { createHash } from 'crypto';
import { Container, IndexCache } from '@versatiles/container';
import type { Reader as VersatilesReader } from '@versatiles/container';
import { defaultHeader, errorHeader } from '../response_headers.mock.js';
import { getMockedResponder } from '../responder.mock.js';
import { ContainerCache } from './cache.js';
import { Versatiles } from './versatiles.js';
import { it, describe, expect, vi } from 'vitest';
import { MockedBucketFile } from '../bucket/bucket.mock.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { brotliCompressSync, constants } from 'zlib';

// fileURLToPath, not .pathname: the latter is percent-encoded, so any path
// component containing a space (or other encoded character) would not resolve.
const filename = fileURLToPath(new URL('../../../testdata/island.versatiles', import.meta.url));

vi.spyOn(console, 'error').mockReturnValue();

describe('VersaTiles', () => {
	describe('serve', () => {
		it('should handle preview request correctly', async () => {
			const html = readFileSync(new URL('../../../static/preview.html', import.meta.url), 'utf8');
			checkResponse('?preview', 200, html, {
				...defaultHeader,
				'content-length': '' + html.length,
				'content-type': 'text/html',
			});
		});

		it('should handle meta.json request correctly', async () => {
			await checkResponse('?meta.json', 200, '{"vector_layers":[{"id":"place_labels"', {
				...defaultHeader,
				'content-type': 'application/json',
			});
		});

		it('should handle tiles.json as alias for meta.json', async () => {
			await checkResponse('?tiles.json', 200, '{"vector_layers":[{"id":"place_labels"', {
				...defaultHeader,
				'content-type': 'application/json',
			});
		});

		it('should handle style.json request correctly', async () => {
			await checkResponse('?style.json', 200, '{"version":8,"name":"versatiles-colorful",', {
				...defaultHeader,
				'content-type': 'application/json',
			});
		});

		it('should handle tile data request correctly', async () => {
			await checkResponse('?13/1870/2252', 200, '9bf3b76efbf8c96e', {
				...defaultHeader,
				'content-encoding': 'br',
				'content-type': 'application/vnd.mapbox-vector-tile',
			});
		});

		// A 204 must carry neither a body nor a content-type. Previously this went
		// through error(), which declared "content-type: text/plain" and passed a
		// message that Node then discarded — so the message never reached the
		// client despite the code appearing to send it.
		it('should answer a missing tile with a bodiless 204', async () => {
			const response: MockedResponse = await runQuery('?13/2870/2252');

			expect(response.writeHead).toHaveBeenCalledTimes(1);

			const [status, headers] = vi.mocked(response.writeHead).mock.calls[0] as [
				number,
				Record<string, string>,
			];

			expect(status).toBe(204);
			expect(headers['content-type']).toBeUndefined();
			expect(headers['content-length']).toBeUndefined();
			expect(headers['content-encoding']).toBeUndefined();

			expect(response.end).toHaveBeenCalledTimes(1);
			expect(response.end).toHaveBeenCalledWith();
		});

		// Without a validator the client has nothing to revalidate with, so the
		// if-none-match check above could never fire; without cache-control a CDN
		// re-asks the origin for every absent tile, of which a sparse container has
		// far more than present ones.
		it('should let a missing tile be cached and revalidated', async () => {
			const response: MockedResponse = await runQuery('?13/2870/2252');

			const [, headers] = vi.mocked(response.writeHead).mock.calls[0] as [
				number,
				Record<string, string>,
			];

			expect(headers).toMatchObject({
				'cache-control': 'max-age=86400',
				etag: expect.stringMatching(/^"/) as unknown as string,
				vary: 'accept-encoding',
			});
		});

		it('should answer 304 when the client already holds a missing tile', async () => {
			const first: MockedResponse = await runQuery('?13/2870/2252');
			const [, headers] = vi.mocked(first.writeHead).mock.calls[0] as [
				number,
				Record<string, string>,
			];

			const second = await runQuery('?13/2870/2252', { 'if-none-match': headers.etag });

			expect(second.writeHead).toHaveBeenCalledWith(304, expect.anything());
		});

		// The coordinate pattern was only anchored at the start, so anything after
		// the coordinates was ignored and "?13/1870/2252<anything>" returned the
		// same tile. Behind a CDN that is an unbounded set of cache keys for one
		// response.
		it('should reject trailing characters after tile coordinates', async () => {
			const message =
				'get parameter must be "?preview", "?meta.json", "?tiles.json", "?style.json", or "?{z}/{x}/{y}"';

			for (const query of [
				'?13/1870/2252junk',
				'?13/1870/2252/99',
				'?13/1870/2252.',
				'?13/1870/2252-',
			]) {
				await checkError(query, 400, message);
			}
		});

		// parseInt discards leading zeros, so "\d+" let unboundedly many spellings
		// address one tile: "?13/1870/2252", "?013/1870/2252", "?0013/..." and so
		// on. Behind a CDN each is its own cache key for identical bytes.
		it('should reject leading zeros in tile coordinates', async () => {
			const message =
				'get parameter must be "?preview", "?meta.json", "?tiles.json", "?style.json", or "?{z}/{x}/{y}"';

			for (const query of [
				'?013/1870/2252',
				'?0013/1870/2252',
				'?13/01870/2252',
				'?13/1870/02252',
				'?00/0/0',
			]) {
				await checkError(query, 400, message);
			}
		});

		it('should still accept a zero coordinate', async () => {
			// "0" is a legitimate coordinate; only redundant zeros are rejected.
			const response = await runQuery('?0/0/0');
			expect(response.writeHead).toHaveBeenCalledWith(204, expect.anything());
		});

		// Everything a container serves is determined by its revision plus what was
		// asked for, so each response carries a validator and can be revalidated
		// without transferring the body again.
		describe('validators', () => {
			const etagOf = async (query: string): Promise<string> => {
				const response = await runQuery(query);
				const [, headers] = vi.mocked(response.writeHead).mock.calls[0] as [
					number,
					Record<string, string>,
				];
				return headers.etag;
			};

			it('sends an etag for every kind of container response', async () => {
				for (const query of ['?13/1870/2252', '?meta.json', '?style.json', '?preview']) {
					expect(await etagOf(query), query).toMatch(/^".+"$/);
				}
			});

			it('gives different tiles different validators', async () => {
				expect(await etagOf('?13/1870/2252')).not.toBe(await etagOf('?8/58/70'));
			});

			it('gives each response kind its own validator', async () => {
				const tags = await Promise.all(['?13/1870/2252', '?meta.json', '?style.json'].map(etagOf));
				expect(new Set(tags).size).toBe(tags.length);
			});

			it('answers 304 when the client already holds the tile', async () => {
				const etag = await etagOf('?13/1870/2252');
				const response = await runQuery('?13/1870/2252', { 'if-none-match': etag });

				// A 304 keeps the validator and caching headers, unlike a bodiless 204.
				expect(response.writeHead).toHaveBeenCalledWith(304, expect.objectContaining({ etag }));
				expect(response.getBuffer().length).toBe(0);
			});

			it('omits body headers from a 304', async () => {
				const etag = await etagOf('?13/1870/2252');
				const response = await runQuery('?13/1870/2252', { 'if-none-match': etag });

				const [, headers] = vi.mocked(response.writeHead).mock.calls[0] as [
					number,
					Record<string, string>,
				];
				expect(headers['content-type']).toBeUndefined();
				expect(headers['content-length']).toBeUndefined();
				expect(headers['content-encoding']).toBeUndefined();
			});

			// The validator is known before the tile is read, so a client that still
			// holds the tile costs no bucket read at all.
			it('does not read the tile when answering 304', async () => {
				const etag = await etagOf('?13/1870/2252');
				const spy = vi.spyOn(Container.prototype, 'getTile');

				await runQuery('?13/1870/2252', { 'if-none-match': etag });

				expect(spy).not.toHaveBeenCalled();
				spy.mockRestore();
			});

			it('serves the body when the validator does not match', async () => {
				const response = await runQuery('?13/1870/2252', { 'if-none-match': '"stale"' });

				expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
				expect(response.getBuffer().length).toBeGreaterThan(0);
			});
		});

		it('should handle wrong requests correctly', async () => {
			await checkError(
				'?bathtub',
				400,
				'get parameter must be "?preview", "?meta.json", "?tiles.json", "?style.json", or "?{z}/{x}/{y}"',
			);
		});

		it('should respond 500 when style.json generation fails on invalid metadata', async () => {
			// Build a container whose metadata is not valid JSON, so sendStyle's
			// JSON.parse throws.
			const spy = vi
				.spyOn(Container.prototype, 'getMetadata')
				.mockResolvedValue('this is not json');
			const mockFile = new MockedBucketFile({ name: 'osm.versatiles', filename });
			const versatiles = await new ContainerCache().getVersatiles(mockFile);
			spy.mockRestore();

			const responder = getMockedResponder({ fastRecompression: true });
			await versatiles.serve('?style.json', 'https://example.org/data/map.versatiles', responder);

			expect(responder.response.writeHead).toHaveBeenCalledWith(500, errorHeader);
			const endMock = vi.mocked(responder.response.end);
			expect(endMock).toHaveBeenCalledTimes(1);
			// Client gets a generic message; internal details are not leaked.
			expect(String(endMock.mock.calls[0][0])).toBe('internal server error');
		});

		async function runQuery(
			query: string,
			extraHeaders: Record<string, string> = {},
		): Promise<MockedResponse> {
			const mockFile = new MockedBucketFile({ name: 'osm.versatiles', filename });

			const versatiles = await new ContainerCache().getVersatiles(mockFile);

			const mockResponder = getMockedResponder({
				fastRecompression: true,
				requestHeaders: { 'accept-encoding': 'gzip, br', ...extraHeaders },
				requestNo: 5,
				verbose: false,
			});

			await versatiles.serve(query, 'https://example.org/data/map.versatiles', mockResponder);

			return mockResponder.response;
		}

		async function checkResponse(
			query: string,
			status: number,
			expectedContent: string,
			headers: unknown,
		): Promise<void> {
			const response: MockedResponse = await runQuery(query);

			expect(response.writeHead).toHaveBeenCalledTimes(1);
			expect(response.writeHead).toHaveBeenCalledWith(status, expect.objectContaining(headers));

			expect(response.end).toHaveBeenCalledTimes(1);
			const buffer = response.getBuffer();
			if (expectedContent.length === 16) {
				const hasher = createHash('sha256');
				hasher.update(buffer);
				expect(hasher.digest('hex').slice(0, 16)).toBe(expectedContent);
			} else {
				expect(buffer.toString()).toContain(expectedContent);
			}
		}

		async function checkError(query: string, status: number, message: string): Promise<void> {
			const response: Response = await runQuery(query);

			expect(response.writeHead).toHaveBeenCalledTimes(1);
			expect(response.writeHead).toHaveBeenCalledWith(status, errorHeader);

			expect(response.end).toHaveBeenCalledTimes(1);
			expect(response.end).toHaveBeenCalledWith(message);
		}
	});

	describe('memory', () => {
		const MB = 1024 * 1024;

		async function requestTile(versatiles: Versatiles, block: number): Promise<void> {
			const responder = getMockedResponder({ requestHeaders: {} });
			await versatiles.serve(`?14/${block * 256}/0`, 'url', responder);
			expect(responder.response.getBuffer().toString()).toBe('tile');
		}

		it('should have one limit for the tile indexes of all containers', async () => {
			// The index of a full block takes 1 MB
			const cache = new IndexCache(3 * MB);
			const a = containerWithFullBlocks(3);
			const b = containerWithFullBlocks(1);
			const versatilesA = await Versatiles.fromReader(a.reader, 'a', cache);
			const versatilesB = await Versatiles.fromReader(b.reader, 'b', cache);

			// One container can use all of it
			for (const block of [0, 1, 2, 0, 1, 2]) await requestTile(versatilesA, block);
			expect(a.countIndexReads()).toBe(3);

			// Another one replaces the least recently used index, which is read again
			await requestTile(versatilesB, 0);
			expect(cache.size).toBe(3 * MB);
			await requestTile(versatilesA, 2);
			expect(a.countIndexReads()).toBe(3);
			await requestTile(versatilesA, 0);
			expect(a.countIndexReads()).toBe(4);
		});
	});
});

/** A container with blocks of 256×256 tiles at zoom level 14, which share one tile index. */
function containerWithFullBlocks(count: number): {
	reader: VersatilesReader;
	countIndexReads: () => number;
} {
	const tile = Buffer.from('tile');
	const tileIndex = Buffer.alloc(12 * 256 * 256);
	for (let i = 0; i < 256 * 256; i++) tileIndex.writeUInt32BE(tile.length, 12 * i + 8);
	const compressedTileIndex = brotliCompressSync(tileIndex, {
		params: { [constants.BROTLI_PARAM_QUALITY]: 1 },
	});

	const tileOffset = 66;
	const tileIndexOffset = tileOffset + tile.length;
	const blockIndex = Buffer.alloc(33 * count);
	for (let i = 0; i < count; i++) {
		blockIndex.writeUInt8(14, 33 * i);
		blockIndex.writeUInt32BE(i, 33 * i + 1); // column
		blockIndex.writeUInt8(255, 33 * i + 11); // last column in the block
		blockIndex.writeUInt8(255, 33 * i + 12); // last row in the block
		blockIndex.writeBigUInt64BE(BigInt(tileOffset), 33 * i + 13);
		blockIndex.writeBigUInt64BE(BigInt(tile.length), 33 * i + 21);
		blockIndex.writeUInt32BE(compressedTileIndex.length, 33 * i + 29);
	}
	const compressedBlockIndex = brotliCompressSync(blockIndex);

	const header = Buffer.alloc(66);
	header.write('versatiles_v02');
	header.writeUInt8(0x20, 14); // mvt, uncompressed
	header.writeBigUInt64BE(BigInt(tileIndexOffset + compressedTileIndex.length), 50);
	header.writeBigUInt64BE(BigInt(compressedBlockIndex.length), 58);
	const file = Buffer.concat([header, tile, compressedTileIndex, compressedBlockIndex]);

	let indexReads = 0;
	return {
		reader: async (position, length) => {
			if (position === tileIndexOffset) indexReads++;
			return file.subarray(position, position + length);
		},
		countIndexReads: () => indexReads,
	};
}
