// Minimal ambient declarations for @reticulum/rrcp (the package ships
// JSDoc annotations but no .d.ts). Only the surface this repository
// uses is declared; extend as the integration grows.

declare module "@reticulum/rrcp" {
	/**
	 * An .rrcp job envelope (rrcp SPEC.md §3).
	 */
	export class Envelope {
		/**
		 * @param {Record<string, string>} fields
		 * @param {Uint8Array} [payload]
		 * @param {Record<string, string>} [extras]
		 */
		constructor(fields: Record<string, string>, payload?: Uint8Array, extras?: Record<string, string>);
		/** @returns {string} */
		get id(): string;
		/** @returns {string} */
		get grade(): string;
		/** @returns {string} */
		get cmd(): string;
		/** @returns {number} */
		get created(): number;
		/** @returns {number} */
		get ttl(): number;
		/** @returns {string[]} */
		get flags(): string[];
		/** Header fields in canonical order, as set. */
		fields: Record<string, string>;
		/** @returns {Uint8Array} */
		get payload(): Uint8Array;
		/** @param {string} flag @returns {boolean} */
		hasFlag(flag: string): boolean;
		/** @param {number} now @returns {boolean} */
		expired(now: number): boolean;
		/** @returns {string} */
		get filename(): string;
		/** @returns {string} */
		sha256(): string;
		/** @returns {Uint8Array} */
		serialize(): Uint8Array;
	}

	/**
	 * Parse an .rrcp envelope, verifying payload integrity. Throws
	 * EnvelopeError on malformed input.
	 * @param {Uint8Array} data
	 * @returns {Envelope}
	 */
	export function parse(data: Uint8Array): Envelope;

	/**
	 * Crash-safe spool (rrcp SPEC.md §2, §4).
	 */
	export class Spool {
		/**
		 * @param {string} root
		 * @param {unknown} [fs]
		 */
		constructor(root: string, fs?: unknown);
		/** @returns {Promise<void>} */
		get ready(): Promise<void>;
		/**
		 * Stage under tmp/ and atomically move into tx/.
		 * @param {Envelope} envelope
		 * @returns {Promise<string>}
		 */
		enqueue(envelope: Envelope): Promise<string>;
	}

	/** The Node.js filesystem adapter for Spool. */
	export const nodeFs: unknown;
}
