#!/usr/bin/env node

import { Command } from 'commander';
import { startServer } from './lib/server.js';
import {
	isValidCacheControl,
	isValidIndexMemory,
	isValidPort,
	loadConfig,
	type ConfigFile,
} from './lib/config.js';
import { installGracefulShutdown } from './lib/shutdown.js';
import { log } from './lib/logger.js';

/**
 * Entry point for the VersaTiles Google Cloud CLI application.
 *
 * This script sets up a server to serve files from a specified Google Cloud Storage bucket
 * through a Google Load Balancer and Content Delivery Network (CDN). It handles HTTP headers,
 * optimizes content compression, and provides a RESTful API interface to serve tiles from
 * VersaTiles containers.
 *
 * For more details, visit:
 * https://github.com/versatiles-org/node-versatiles-google-cloud/
 */
export const program = new Command();

const REWRITE_DELIMITER = ' ';

function collect(v: string, m: string[]): string[] {
	m.push(v);
	return m;
}

/**
 * Reads a port written as text, from a CLI argument or an environment variable.
 *
 * Returns null for anything that is not a plain decimal port, so the caller can
 * report which source was at fault. Only digits are accepted: Number() would
 * otherwise take "0x1f" and "1e3" as ports, and an empty string as 0 —
 * spellings nobody types on purpose, each silently binding something other than
 * what was written. Surrounding whitespace is tolerated, as it always has been
 * for PORT: it survives shell quoting and container manifests too easily to
 * treat as a typo.
 */
function parsePort(value: string): number | null {
	if (!/^\d+$/.test(value.trim())) return null;

	const port = Number(value.trim());
	return isValidPort(port) ? port : null;
}

/** Message shared by every source of a port, so all three read alike. */
function portError(source: string, value: string): string {
	return `Error: ${source} must be an integer between 0 and 65535, but is "${value}".`;
}

program
	.showHelpAfterError()
	.name('versatiles-google-cloud')
	.description(
		'Initialises a server to serve files from a specified Google Bucket to a Google Load Balancer with CDN, ' +
			'handles HTTP headers and compression, and provides a RESTful API for VersaTiles containers.\n' +
			'For more details, visit: https://github.com/versatiles-org/node-versatiles-google-cloud/',
	)
	.argument('[bucket-name]', 'Name of the Google Cloud Storage bucket.')
	.option(
		'-b, --base-url <url>',
		'Set the public base URL. Defaults to "http://localhost:<port>/".',
	)
	.option(
		'-c, --config <path>',
		'Load configuration from a YAML file. CLI arguments override config file values.',
	)
	.option(
		'--cache-control <header>',
		'Set the Cache-Control header for bucket files whose object sets none. ' +
			'Default: "public, max-age=3600". Tiles and other answers of a container keep "max-age=86400".',
	)
	.option('-d, --directory <prefix>', 'Set the bucket directory (prefix), e.g., "/public/".')
	.option('-f, --fast-recompression', 'Enable faster server responses by avoiding recompression.')
	.option(
		'--index-memory <megabytes>',
		'Limit the memory for the tile indexes of all containers together. Default: 128',
	)
	.option(
		'-l, --local-directory <path>',
		'Ignore bucket and use a local directory instead. Useful for local development and testing.',
	)
	.option('-p, --port <port>', 'Set the server port. Default: 8080')
	.option(
		`-r, --rewrite-rule <path${REWRITE_DELIMITER}path>`,
		'Set a rewrite rule mapping a request path to a bucket path. ' +
			'Both sides must start with "/". Multiple rules can be set; the first match wins. ' +
			'Use ":name" to capture a path segment, ":name(regex)" to constrain it, ' +
			'and "\\?" for a literal "?". ' +
			'E.g. "/tiles/:path(.+) /data/map.versatiles\\?:path" ' +
			'rewrites "/tiles/5/17/11" to "/data/map.versatiles?5/17/11". ' +
			'See the README for the full pattern syntax.',
		collect,
		[],
	)
	.option('-v, --verbose', 'Enable verbose mode for detailed operational logs.')
	.action(async (bucketName: string | undefined, cmdOptions: Record<string, unknown>) => {
		// Load config file if provided
		let config: ConfigFile = {};
		if (cmdOptions.config) {
			try {
				config = await loadConfig(String(cmdOptions.config));
			} catch (error: unknown) {
				const errorMessage = String(
					typeof error == 'object' && error != null && 'message' in error ? error.message : error,
				);
				log('ERROR', errorMessage);
				process.exit(1);
				return;
			}
		}

		// Merge options with precedence: CLI > config > environment > defaults.
		//
		// Cloud Run (and Heroku, Fly, …) tell a container which port to listen on
		// through PORT, and route no traffic to a container that binds a different
		// one. Honouring it means a deployment needs no extra flag; an explicit
		// --port or config value still wins, since that is a deliberate choice.
		//
		// Every source is checked here rather than left to listen(): an unusable
		// port used to reach Node as NaN and surface as "options.port should be
		// >= 0 and < 65536", which reads like a fault in this program rather than
		// a typo in the argument that caused it. PORT is validated even when it is
		// overridden, since a malformed one is a deployment mistake either way.
		const portFromEnv = process.env.PORT;
		let envPort: number | undefined;
		if (portFromEnv !== undefined) {
			const parsed = parsePort(portFromEnv);
			if (parsed === null) {
				log('ERROR', portError('PORT', portFromEnv));
				process.exit(1);
				return;
			}
			envPort = parsed;
		}

		let port: number;
		if (cmdOptions.port != null) {
			const parsed = parsePort(String(cmdOptions.port));
			if (parsed === null) {
				log('ERROR', portError('--port', String(cmdOptions.port)));
				process.exit(1);
				return;
			}
			port = parsed;
		} else {
			// The config file's port was validated when it was loaded.
			port = config.port ?? envPort ?? 8080;
		}
		const baseUrl = (cmdOptions.baseUrl ?? config.baseUrl ?? `http://localhost:${port}/`) as string;
		const bucketPrefix = (cmdOptions.directory ?? config.directory ?? '') as string;
		// The config file's value was validated when it was loaded.
		let cacheControl = config.cacheControl;
		if (cmdOptions.cacheControl != null) {
			if (!isValidCacheControl(cmdOptions.cacheControl)) {
				log(
					'ERROR',
					`Error: --cache-control must be a non-empty, valid header value, but is "${String(cmdOptions.cacheControl)}".`,
				);
				process.exit(1);
				return;
			}
			cacheControl = cmdOptions.cacheControl;
		}
		const fastRecompression = (cmdOptions.fastRecompression ??
			config.fastRecompression ??
			false) as boolean;
		// The config file's value was validated when it was loaded.
		let indexMemory = config.indexMemory;
		if (cmdOptions.indexMemory != null) {
			const value = String(cmdOptions.indexMemory).trim();
			// Only digits, as for the port: Number() would take "" as 0 and "1e3" as 1000.
			indexMemory = /^\d+$/.test(value) ? Number(value) : NaN;
			if (!isValidIndexMemory(indexMemory)) {
				log(
					'ERROR',
					`Error: --index-memory must be a whole number of megabytes, 0 or more, but is "${value}".`,
				);
				process.exit(1);
				return;
			}
		}
		const localDirectory = (cmdOptions.localDirectory ?? config.localDirectory) as
			string | undefined;
		const verbose = (cmdOptions.verbose ?? config.verbose ?? false) as boolean;
		const bucket = bucketName ?? config.bucket;

		// Validate that bucket is provided (unless using local directory)
		if (!bucket && !localDirectory) {
			log(
				'ERROR',
				'Error: bucket-name is required unless --local-directory is specified.\n' +
					'Provide bucket-name as argument or in config file.',
			);
			process.exit(1);
			return;
		}

		// CLI rewrite rules completely replace config rules (no merging)
		const cliRewriteRules = cmdOptions.rewriteRule as string[];
		let rewriteRules: Record<string, string>;

		if (cliRewriteRules.length > 0) {
			// Use CLI rules
			rewriteRules = {};
			for (const r of cliRewriteRules) {
				const parts = String(r).split(REWRITE_DELIMITER);

				// Reported the same way as every other bad argument, rather than
				// thrown: this runs inside commander's action handler, so a throw
				// becomes a rejected promise that nothing awaits — the user saw an
				// unhandled rejection with a stack trace through commander's
				// internals instead of the one-line message meant for them.
				if (parts.length !== 2) {
					log(
						'ERROR',
						`Error: a rewrite rule must be formatted as "$request${REWRITE_DELIMITER}$origin", but this rule is formatted as "${String(r)}".`,
					);
					process.exit(1);
					return;
				}
				if (!parts[0].startsWith('/') || !parts[1].startsWith('/')) {
					log(
						'ERROR',
						`Error: each side of a rewrite rule must start with a "/", e.g. "/public${REWRITE_DELIMITER}/origin", but this rule is formatted as "${String(r)}".`,
					);
					process.exit(1);
					return;
				}
				rewriteRules[parts[0]] = parts[1];
			}
		} else {
			// Use config rules (or empty object)
			rewriteRules = config.rewriteRules ?? {};
		}

		if (verbose) {
			// Log parameters for verbose mode
			const ruleEntries = Object.entries(rewriteRules);
			console.table({
				baseUrl,
				bucket,
				bucketPrefix,
				cacheControl,
				fastRecompression,
				indexMemory,
				localDirectory,
				port,
				verbose,
				...(cmdOptions.config ? { configFile: cmdOptions.config } : {}),
				...Object.fromEntries(
					ruleEntries.map(([source, target], i) => [
						'rewriteRule ' + (i + 1),
						`${source} => ${target}`,
					]),
				),
			});
		}

		try {
			// Awaited, not discarded: startServer is async, so a floating promise
			// would make the catch below unreachable for every real failure — bad
			// credentials, a missing bucket, an unreadable directory, a port already
			// in use — and surface them as an unhandled rejection instead.
			const server = await startServer({
				baseUrl,
				bucket: bucket ?? '',
				bucketPrefix,
				cacheControl,
				fastRecompression,
				indexMemory,
				localDirectory,
				port,
				rewriteRules,
				verbose,
			});

			// Registered here rather than inside startServer: these are process-wide
			// handlers, and startServer is called repeatedly by the tests.
			if (server !== null) installGracefulShutdown(server);
		} catch (error: unknown) {
			// Handle errors during server initialization
			const errorMessage = String(
				typeof error == 'object' && error != null && 'message' in error ? error.message : error,
			);
			log('ERROR', `Error starting the server: ${errorMessage}`, { error: errorMessage });
			process.exit(1);
		}
	});

// Prevent running the CLI program during tests
if (process.env.NODE_ENV !== 'test') {
	// parseAsync, not parse: the action handler is async, and parse() returns
	// without awaiting it. Anything that escapes the handler would otherwise
	// become an unhandled rejection — printed as a stack trace, with no chance
	// to report it as the error it is.
	program.parseAsync().catch((error: unknown) => {
		const errorMessage = String(
			typeof error == 'object' && error != null && 'message' in error ? error.message : error,
		);
		log('ERROR', errorMessage, { error: errorMessage });
		process.exit(1);
	});
}
