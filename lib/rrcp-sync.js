// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Shim for the @reticulum/rrcp sync engine (profiles/file-sync.md §6).
// The published package (0.4.1) ships src/sync/ but does not re-export
// it from its index, and the exports map blocks deep package
// specifiers — so this module resolves the files by path. Replace with
// package exports once the upstream export lands (the volvelle rule:
// upstream-facing changes are a user decision, flagged not made).

// @ts-check

import { fileURLToPath } from "node:url";
import { join } from "node:path";

const rrcpRoot = fileURLToPath(
	new URL("../node_modules/@reticulum/rrcp/src/", import.meta.url),
);

/** @returns {Promise<any>} */
export async function syncEngineModule() {
	return /** @type {any} */ (import(join(rrcpRoot, "sync/engine.js")));
}

/** @returns {Promise<any>} */
export async function syncIndexModule() {
	return /** @type {any} */ (import(join(rrcpRoot, "sync/index.js")));
}

/** @returns {Promise<any>} */
export async function rrcpFsModule() {
	return /** @type {any} */ (import(join(rrcpRoot, "fs/node.js")));
}
