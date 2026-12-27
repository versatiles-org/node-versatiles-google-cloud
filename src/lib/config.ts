import { loadConfig as loadConfigC12 } from 'c12';
import { existsSync, readFileSync } from 'node:fs';
import { validateHeaderValue } from 'node:http';

/**
 * Configuration file interface defining all optional config fields.
 */
export interface ConfigFile {
	bucket?: string;
	baseUrl?: string;
	cacheControl?: string;
	directory?: string;
	port?: number;
	fastRecompression?: boolean;
	indexMemory?: number;
	localDirectory?: string;
	verbose?: boolean;
	rewriteRules?: Record<string, string>;
}

/**
 * Whether a value is a port a server can actually bind.
 *
 * Node enforces this range itself, but not until `listen()` is called, by which
 * point the failure reads like an internal fault ("options.port should be >= 0
 * and < 65536. Received type number (NaN)") rather than the bad argument it is.
 * Checking here lets every source of a port — CLI, config file, environment —
 * be rejected the same way, before anything else is set up.
 *
 * Zero is deliberately allowed: it asks the OS for any free port, which is how
 * the tests start servers without colliding.
 */
export function isValidPort(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65535;
}

/** Whether a value is a limit for the tile indexes in memory, in whole megabytes. */
export function isValidIndexMemory(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Whether a value can be sent as the `Cache-Control` of bucket files.
 *
 * Checked when the server starts, like the port: Node would otherwise refuse
 * the header only on the first request for a file, and every file request
 * would fail.
 */
export function isValidCacheControl(value: unknown): value is string {
	if (typeof value !== 'string' || value.trim() === '') return false;
	try {
		validateHeaderValue('cache-control', value);
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether a config file carries no settings at all: empty, whitespace, comments,
 * YAML document markers, or an explicit null.
 */
function isBlank(source: string): boolean {
	return source.split('\n').every((line) => {
		const trimmed = line.trim();
		return (
			trimmed === '' ||
			trimmed.startsWith('#') ||
			trimmed === '---' ||
			trimmed === '...' ||
			trimmed === 'null' ||
			trimmed === '~'
		);
	});
}

/**
 * Loads and validates a configuration file from the specified path.
 * Supports YAML, JSON, TOML, JS, and TS config formats.
 * Supports config inheritance via the "extends" property.
 * @param path - Path to the configuration file
 * @returns Parsed and validated configuration object
 * @throws Error if file cannot be read, parsed, or contains invalid values
 */
export async function loadConfig(path: string): Promise<ConfigFile> {
	// Check if file exists first - c12 returns empty config for non-existent files
	if (!existsSync(path)) {
		throw new Error(`Failed to read config file "${path}": ENOENT: no such file or directory`);
	}

	let result: Awaited<ReturnType<typeof loadConfigC12<ConfigFile>>>;
	try {
		result = await loadConfigC12<ConfigFile>({
			configFile: path,
			rcFile: false,
			globalRc: false,
			packageJson: false,
			dotenv: false,
		});
	} catch (error: unknown) {
		// c12 dereferences whatever the file parsed to, so a file that parses to
		// null — empty, comments only, or an explicit null — surfaces as a
		// TypeError rather than as a parse failure.
		//
		// Confirmed against the file's own contents rather than by matching the
		// runtime's wording: "Cannot read properties of null" is a V8 message, not
		// an API, and rewording it would turn every empty config file into a hard
		// error. Anything that is not blank is a real problem and still throws.
		if (error instanceof TypeError && isBlank(readFileSync(path, 'utf8'))) {
			return {};
		}

		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to parse config file "${path}": ${message}`, { cause: error });
	}

	const config = result.config;

	// Empty file returns empty object (layers will be populated but config is empty)
	if (config == null || (typeof config === 'object' && Object.keys(config).length === 0)) {
		return {};
	}

	if (typeof config !== 'object' || Array.isArray(config)) {
		throw new Error(`Config file "${path}" must contain an object`);
	}

	return validateConfig(config as Record<string, unknown>, path);
}

/**
 * Validates the parsed configuration object.
 */
function validateConfig(config: Record<string, unknown>, path: string): ConfigFile {
	const result: ConfigFile = {};

	if ('bucket' in config) {
		if (typeof config.bucket !== 'string') {
			throw new Error(`Config file "${path}": "bucket" must be a string`);
		}
		result.bucket = config.bucket;
	}

	if ('baseUrl' in config) {
		if (typeof config.baseUrl !== 'string') {
			throw new Error(`Config file "${path}": "baseUrl" must be a string`);
		}
		result.baseUrl = config.baseUrl;
	}

	if ('cacheControl' in config) {
		if (!isValidCacheControl(config.cacheControl)) {
			throw new Error(
				`Config file "${path}": "cacheControl" must be a non-empty string that is a valid header value`,
			);
		}
		result.cacheControl = config.cacheControl;
	}

	if ('directory' in config) {
		if (typeof config.directory !== 'string') {
			throw new Error(`Config file "${path}": "directory" must be a string`);
		}
		result.directory = config.directory;
	}

	if ('port' in config) {
		if (!isValidPort(config.port)) {
			throw new Error(`Config file "${path}": "port" must be an integer between 0 and 65535`);
		}
		result.port = config.port;
	}

	if ('fastRecompression' in config) {
		if (typeof config.fastRecompression !== 'boolean') {
			throw new Error(`Config file "${path}": "fastRecompression" must be a boolean`);
		}
		result.fastRecompression = config.fastRecompression;
	}

	if ('indexMemory' in config) {
		if (!isValidIndexMemory(config.indexMemory)) {
			throw new Error(
				`Config file "${path}": "indexMemory" must be a whole number of megabytes, 0 or more`,
			);
		}
		result.indexMemory = config.indexMemory;
	}

	if ('localDirectory' in config) {
		if (typeof config.localDirectory !== 'string') {
			throw new Error(`Config file "${path}": "localDirectory" must be a string`);
		}
		result.localDirectory = config.localDirectory;
	}

	if ('verbose' in config) {
		if (typeof config.verbose !== 'boolean') {
			throw new Error(`Config file "${path}": "verbose" must be a boolean`);
		}
		result.verbose = config.verbose;
	}

	if ('rewriteRules' in config) {
		result.rewriteRules = validateRewriteRules(config.rewriteRules, path);
	}

	return result;
}

/**
 * Validates the rewrite rules configuration.
 */
function validateRewriteRules(rules: unknown, path: string): Record<string, string> {
	if (rules === null || typeof rules !== 'object' || Array.isArray(rules)) {
		throw new Error(`Config file "${path}": "rewriteRules" must be an object`);
	}

	const result: Record<string, string> = {};

	for (const [source, target] of Object.entries(rules)) {
		if (typeof target !== 'string') {
			throw new Error(`Config file "${path}": rewriteRules["${source}"] value must be a string`);
		}

		if (!source.startsWith('/')) {
			throw new Error(`Config file "${path}": rewriteRules key "${source}" must start with "/"`);
		}

		if (!target.startsWith('/')) {
			throw new Error(`Config file "${path}": rewriteRules["${source}"] value must start with "/"`);
		}

		result[source] = target;
	}

	return result;
}
