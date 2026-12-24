// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Node.js adapter over node:fs implementing the FsPort interface
// (lib/fs-port.js) with paths relative to a working root. This is the
// gateway's default filesystem; tests inject the MemoryFs backend
// instead. Paths are relative to the working root and escapes are
// rejected.

// @ts-check

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

/** @typedef {import("./fs-port.js").FsPort} FsPort */

/**
 * Real-file filesystem port rooted at a working directory.
 *
 * @implements {FsPort}
 */
export class NodeFs {
	/**
	 * @param {string} root working root directory (default: cwd)
	 */
	constructor(root = process.cwd()) {
		/** @type {string} */
		this.root = resolve(root)
	}

	/**
	 * Resolve a working-root-relative path, rejecting escapes.
	 *
	 * @param {string} path
	 * @returns {string} absolute path
	 */
	absolute(path) {
		const full = resolve(this.root, path)
		if (full !== this.root && !full.startsWith(this.root + sep)) {
			throw new Error(`path escapes the working root: ${path}`)
		}
		return full
	}

	/**
	 * @param {string} path
	 * @returns {string[]} file names only, sorted; dotfiles skipped
	 */
	listFiles(path) {
		return this.listEntries(path)
			.filter((entry) => !entry.dir)
			.map((entry) => entry.name)
	}

	/**
	 * @param {string} path
	 * @returns {{ name: string, dir: boolean }[]} direct children, sorted; dotfiles skipped
	 */
	listEntries(path) {
		const dir = this.absolute(path)
		if (!existsSync(dir)) return []
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => !entry.name.startsWith("."))
			.map((entry) => ({ name: entry.name, dir: entry.isDirectory() }))
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
	}

	/**
	 * @param {string} path
	 * @returns {Uint8Array | null} null when missing
	 */
	read(path) {
		try {
			return new Uint8Array(readFileSync(this.absolute(path)))
		} catch {
			return null
		}
	}

	/**
	 * @param {string} path
	 * @param {Uint8Array} data
	 * @returns {void}
	 */
	write(path, data) {
		const full = this.absolute(path)
		mkdirSync(dirname(full), { recursive: true })
		writeFileSync(full, data)
	}

	/**
	 * @param {string} path
	 * @returns {void}
	 */
	remove(path) {
		rmSync(this.absolute(path), { force: true })
	}

	/**
	 * @param {string} path
	 * @returns {boolean}
	 */
	exists(path) {
		return existsSync(this.absolute(path))
	}
}
