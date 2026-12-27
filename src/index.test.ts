import type { Command } from 'commander';
import type { startServer } from './lib/server.js';
import { vi, it, describe, beforeEach, afterEach, expect } from 'vitest';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const mockedStartServer = vi.fn<typeof startServer>().mockResolvedValue(null);
vi.mock('./lib/server.js', () => ({ startServer: mockedStartServer }));

vi.spyOn(process, 'exit').mockImplementation(vi.fn<typeof process.exit>());

vi.spyOn(console, 'log').mockReturnValue();
vi.spyOn(console, 'table').mockReturnValue();
vi.spyOn(console, 'error').mockReturnValue();

const testDir = join(process.cwd(), `temp/test-index-temp-${randomUUID()}`);

describe('index.ts', () => {
	const defaultResults = {
		baseUrl: 'http://localhost:8080/',
		bucket: 'test-bucket',
		bucketPrefix: '',
		cacheControl: undefined,
		fastRecompression: false,
		indexMemory: undefined,
		localDirectory: undefined,
		port: 8080,
		rewriteRules: {},
		verbose: false,
	};

	beforeEach(() => {
		mockedStartServer.mockReset();
		// Cleared alongside it, so "was this reported?" asks about this test only:
		// these spies are installed once for the whole file, and a call recorded by
		// an earlier test would otherwise satisfy a later test's assertion.
		vi.mocked(process.exit).mockClear();
		vi.mocked(console.error).mockClear();
		mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		// PORT is read from the environment, so a stub left in place would decide
		// the port for every test that runs after it.
		vi.unstubAllEnvs();
		rmSync(testDir, { recursive: true, force: true });
	});

	function writeConfig(filename: string, content: string): string {
		const filepath = join(testDir, filename);
		writeFileSync(filepath, content, 'utf-8');
		return filepath;
	}

	it('starts server with default options', async () => {
		await run('test-bucket');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({ ...defaultResults });
	});

	it('starts server in local directory mode', async () => {
		await run('test-bucket', '-l', '.');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({ ...defaultResults, localDirectory: '.' });
	});

	it('starts server with base URL', async () => {
		await run('test-bucket', '-b', 'https://example.org');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({
			...defaultResults,
			baseUrl: 'https://example.org',
		});
	});

	it('starts server with bucket prefix', async () => {
		await run('test-bucket', '-d', '/public/');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({ ...defaultResults, bucketPrefix: '/public/' });
	});

	it('starts server with fast recompression', async () => {
		await run('test-bucket', '-f');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({ ...defaultResults, fastRecompression: true });
	});

	it('starts server with different port', async () => {
		await run('test-bucket', '-p', '3000');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({
			...defaultResults,
			baseUrl: 'http://localhost:3000/',
			port: 3000,
		});
	});

	it('starts server with different port', async () => {
		await run('test-bucket', '-b', 'https://example.org', '-p', '3000');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({
			...defaultResults,
			baseUrl: 'https://example.org',
			port: 3000,
		});
	});

	it('starts server in verbose mode', async () => {
		await run('test-bucket', '-v');
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({ ...defaultResults, verbose: true });
	});

	it('starts server with versatiles rewrite rule', async () => {
		await run(
			'test-bucket',
			'-r',
			'/tiles/osm/:path(.+) /download.versatiles.org/osm.versatiles\\?:path',
		);
		expect(mockedStartServer).toHaveBeenCalledTimes(1);
		expect(mockedStartServer).toHaveBeenCalledWith({
			...defaultResults,
			rewriteRules: {
				'/tiles/osm/:path(.+)': '/download.versatiles.org/osm.versatiles\\?:path',
			},
		});
	});

	// An unusable port used to travel all the way to listen() as NaN, which
	// reported it as "options.port should be >= 0 and < 65536" — a message about
	// this program's internals rather than about the argument that caused it.
	describe('port validation', () => {
		const invalid = ['abc', '', '-1', '65536', '8080.5', '0x1f', '1e3'];

		it.each(invalid)('rejects --port %j', async (value) => {
			await run('test-bucket', '--port', value);

			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(
				expect.stringContaining('--port must be an integer between 0 and 65535'),
			);
			expect(mockedStartServer).not.toHaveBeenCalled();
		});

		it.each(invalid)('rejects PORT=%j', async (value) => {
			vi.stubEnv('PORT', value);

			await run('test-bucket');

			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(
				expect.stringContaining('PORT must be an integer between 0 and 65535'),
			);
			expect(mockedStartServer).not.toHaveBeenCalled();
		});

		it('accepts a valid --port', async () => {
			await run('test-bucket', '--port', '65535');

			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				baseUrl: 'http://localhost:65535/',
				port: 65535,
			});
		});

		// Surrounding whitespace is tolerated, as it always has been for PORT:
		// it survives shell quoting and container manifests too easily to treat
		// as a typo.
		it('tolerates surrounding whitespace', async () => {
			await run('test-bucket', '--port', ' 3000 ');

			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				baseUrl: 'http://localhost:3000/',
				port: 3000,
			});
		});

		it('takes the port from PORT when no other source sets one', async () => {
			vi.stubEnv('PORT', '9999');

			await run('test-bucket');

			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				baseUrl: 'http://localhost:9999/',
				port: 9999,
			});
		});

		// A malformed PORT is a deployment mistake worth surfacing even when it is
		// not the value being used.
		it('rejects a malformed PORT even when --port overrides it', async () => {
			vi.stubEnv('PORT', 'abc');

			await run('test-bucket', '--port', '3000');

			expect(process.exit).toHaveBeenCalledWith(1);
			expect(mockedStartServer).not.toHaveBeenCalled();
		});
	});

	describe('--index-memory', () => {
		it('starts server with a limit for the tile indexes', async () => {
			for (const value of [0, 512]) {
				await run('test-bucket', '--index-memory', String(value));
				expect(mockedStartServer).toHaveBeenLastCalledWith({
					...defaultResults,
					indexMemory: value,
				});
			}
		});

		it('overrides the config file', async () => {
			const configPath = writeConfig('config.yaml', 'bucket: test-bucket\nindexMemory: 256\n');
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenLastCalledWith({ ...defaultResults, indexMemory: 256 });

			await run('--config', configPath, '--index-memory', '64');
			expect(mockedStartServer).toHaveBeenLastCalledWith({ ...defaultResults, indexMemory: 64 });
		});

		it('exits with error for a value that is no whole number', async () => {
			for (const value of ['', '-1', '1.5', '1e3', '128MB']) {
				vi.mocked(process.exit).mockClear();
				await run('test-bucket', `--index-memory=${value}`);
				expect(process.exit).toHaveBeenCalledWith(1);
				expect(console.error).toHaveBeenLastCalledWith(
					expect.stringContaining('--index-memory must be a whole number of megabytes'),
				);
			}
			expect(mockedStartServer).not.toHaveBeenCalled();
		});
	});

	describe('--cache-control', () => {
		it('starts server with a Cache-Control for bucket files', async () => {
			await run('test-bucket', '--cache-control', 'public, max-age=604800');
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				cacheControl: 'public, max-age=604800',
			});
		});

		it('takes it from the config file', async () => {
			const configPath = writeConfig(
				'config.yaml',
				'bucket: test-bucket\ncacheControl: no-cache\n',
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				cacheControl: 'no-cache',
			});
		});

		it('overrides the config file', async () => {
			const configPath = writeConfig(
				'config.yaml',
				'bucket: test-bucket\ncacheControl: no-cache\n',
			);
			await run('--config', configPath, '--cache-control', 'private, max-age=60');
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				cacheControl: 'private, max-age=60',
			});
		});

		// Refused at start: Node would refuse the header only on the first file
		// request, and then on every one.
		it('exits with error for a value that is no usable header', async () => {
			await run('test-bucket', '--cache-control', ' ');

			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(
				expect.stringContaining('--cache-control must be a non-empty, valid header value'),
			);
			expect(mockedStartServer).not.toHaveBeenCalled();
		});
	});

	// These used to throw inside commander's async action handler, which
	// program.parse() never awaited, so the user got an unhandled rejection with
	// a stack trace through commander internals rather than the message.
	describe('malformed rewrite rules', () => {
		it('exits with error when a rule has no delimiter', async () => {
			await run('test-bucket', '-r', '/a/b');

			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(
				expect.stringContaining('a rewrite rule must be formatted as'),
			);
			expect(mockedStartServer).not.toHaveBeenCalled();
		});

		it('exits with error when a side does not start with a slash', async () => {
			await run('test-bucket', '-r', 'public origin');

			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(
				expect.stringContaining('each side of a rewrite rule must start with a "/"'),
			);
			expect(mockedStartServer).not.toHaveBeenCalled();
		});

		it('reports the offending rule', async () => {
			await run('test-bucket', '-r', '/a /b /c');

			expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"/a /b /c"'));
		});
	});

	describe('config file', () => {
		it('loads config file when --config is provided', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
bucket: config-bucket
port: 9000
`,
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'config-bucket',
				port: 9000,
				baseUrl: 'http://localhost:9000/',
			});
		});

		it('CLI bucket overrides config bucket', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
bucket: config-bucket
`,
			);
			await run('cli-bucket', '--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'cli-bucket',
			});
		});

		it('CLI options override config values', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
bucket: config-bucket
port: 9000
directory: /config-dir/
fastRecompression: false
verbose: false
`,
			);
			await run('--config', configPath, '-p', '3000', '-d', '/cli-dir/', '-f', '-v');
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'config-bucket',
				port: 3000,
				baseUrl: 'http://localhost:3000/',
				bucketPrefix: '/cli-dir/',
				fastRecompression: true,
				verbose: true,
			});
		});

		it('CLI rewrite rules replace config rules', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
bucket: config-bucket
rewriteRules:
  "/config/source": "/config/target"
`,
			);
			await run('--config', configPath, '-r', '/cli/source /cli/target');
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'config-bucket',
				rewriteRules: { '/cli/source': '/cli/target' },
			});
		});

		it('config rewrite rules used when no CLI rules', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
bucket: config-bucket
rewriteRules:
  "/config/source": "/config/target"
  "/another/source": "/another/target"
`,
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'config-bucket',
				rewriteRules: {
					'/config/source': '/config/target',
					'/another/source': '/another/target',
				},
			});
		});

		it('config rewrite rules preserve backslash-question-mark for versatiles patterns', async () => {
			// In YAML double-quoted strings, "\\" is an escape for a literal backslash.
			// So "\\?" in YAML produces \? in the parsed value, which path-to-regexp
			// treats as a literal "?" character.
			// In this JS template literal: \\\\? → \\? in the file → \? when parsed by YAML.
			const configPath = writeConfig(
				'config-versatiles.yaml',
				`
bucket: config-bucket
rewriteRules:
  "/tiles/osm/:args(.*)": "/download/osm.versatiles\\\\?:args"
`,
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'config-bucket',
				rewriteRules: {
					'/tiles/osm/:args(.*)': '/download/osm.versatiles\\?:args',
				},
			});
		});

		it('uses bucket from config when no CLI bucket arg', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
bucket: config-bucket
baseUrl: https://example.com/
`,
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: 'config-bucket',
				baseUrl: 'https://example.com/',
			});
		});

		it('allows local directory without bucket in config', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
localDirectory: ./local
`,
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: '',
				localDirectory: './local',
			});
		});

		it('CLI local directory overrides config local directory', async () => {
			const configPath = writeConfig(
				'config.yaml',
				`
localDirectory: ./config-local
`,
			);
			await run('--config', configPath, '-l', './cli-local');
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				...defaultResults,
				bucket: '',
				localDirectory: './cli-local',
			});
		});

		it('exits with error when config file not found', async () => {
			await run('--config', '/nonexistent/config.yaml');
			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalled();
		});

		it('exits with error when no bucket and no local directory', async () => {
			const configPath = writeConfig('empty.yaml', '');
			await run('--config', configPath);
			expect(process.exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(
				expect.stringContaining('bucket-name is required'),
			);
		});

		it('loads all config options correctly', async () => {
			const configPath = writeConfig(
				'full.yaml',
				`
bucket: full-bucket
baseUrl: https://full.example.com/
directory: /full-dir/
port: 7777
fastRecompression: true
localDirectory: ./full-local
verbose: true
rewriteRules:
  "/a": "/b"
`,
			);
			await run('--config', configPath);
			expect(mockedStartServer).toHaveBeenCalledTimes(1);
			expect(mockedStartServer).toHaveBeenCalledWith({
				baseUrl: 'https://full.example.com/',
				bucket: 'full-bucket',
				bucketPrefix: '/full-dir/',
				fastRecompression: true,
				localDirectory: './full-local',
				port: 7777,
				rewriteRules: { '/a': '/b' },
				verbose: true,
			});
		});
	});

	async function run(...args: string[]): Promise<void> {
		const moduleUrl = './index.js?t=' + Math.random().toString(16).slice(2);
		const module = await import(moduleUrl);
		const program = module.program as Command;
		await program.parseAsync(['./node', './index.ts', ...args]);
	}
});
