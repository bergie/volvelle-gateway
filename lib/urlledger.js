// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// The unified URL ledger (docs/reader.md §4, var/cache/url.tsv): one
// `<url_hash>⇥<prio>⇥<target_or_status>` row per known link, sorted
// lexicographically by hash so the reader binary-searches it. The
// gateway owns the rows for its own custody tracking: PENDING (8)
// while a fetch job is in flight, TOMBSTONE (9) when every stage
// failed, and the pooled object target (4) on DONE/REVERIFY.
// Device-side materializations project the same rows onto their own
// paths (profiles/content-sync.md).

// @ts-check

/** The ledger path under the working root (reader.md §4). */
export const URL_LEDGER_PATH = "var/cache/url.tsv";

/** Ledger priorities (reader.md §4). */
export const LEDGER_POOLS = { ARTICLE: 4, PENDING: 8, TOMBSTONE: 9 };

/**
 * Read the ledger rows.
 *
 * @param {import("./fs-port.js").FsPort} fs
 * @returns {Map<string, { prio: number, target: string }>} hash → row
 */
export function readLedger(fs) {
	/** @type {Map<string, { prio: number, target: string }>} */
	const rows = new Map();
	const bytes = fs.read(URL_LEDGER_PATH);
	if (bytes === null) return rows;
	for (const line of new TextDecoder().decode(bytes).split("\n")) {
		if (line === "") continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const prio = Number.parseInt(parts[1], 10);
		if (!Number.isSafeInteger(prio)) continue;
		rows.set(parts[0], { prio, target: parts.slice(2).join("\t") });
	}
	return rows;
}

/**
 * Write one ledger row, replacing any existing row for the hash. The
 * file stays sorted lexicographically by hash (§4 binary search).
 *
 * @param {import("./fs-port.js").FsPort} fs
 * @param {string} urlHash the 16-hex url_hash
 * @param {number} prio the ledger priority (4, 8, or 9 from the gateway)
 * @param {string} target the target path or status token
 * @returns {{ ok: boolean, reason?: string }}
 */
export function writeLedgerRow(fs, urlHash, prio, target) {
	if (!/^[0-9a-f]{16}$/.test(urlHash)) {
		return { ok: false, reason: `invalid url_hash ${JSON.stringify(urlHash)}` };
	}
	if (!Number.isSafeInteger(prio) || prio < 0 || prio > 9) {
		return { ok: false, reason: `invalid ledger priority ${prio}` };
	}
	// Line-safe: no tabs or newlines inside a field, bounded length
	const safeTarget = target.replace(/[\t\r\n]+/g, " ").trim().slice(0, 120);
	if (safeTarget === "") {
		return { ok: false, reason: "empty ledger target" };
	}
	const rows = readLedger(fs);
	rows.set(urlHash, { prio, target: safeTarget });
	const lines = [...rows.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([hash, row]) => `${hash}\t${row.prio}\t${row.target}`);
	fs.write(
		URL_LEDGER_PATH,
		new TextEncoder().encode(`${lines.join("\n")}${lines.length ? "\n" : ""}`),
	);
	return { ok: true };
}

/**
 * Slug a failure reason into the tombstone token shape
 * (`TOMBSTONE:404+no-wayback`, reader.md §4): spaces become plus signs,
 * everything outside the safe token alphabet is dropped, and the token
 * is bounded.
 *
 * @param {string} reason
 * @returns {string}
 */
export function tombstoneReason(reason) {
	return reason
		.replace(/\s+/g, "+")
		.replace(/[^A-Za-z0-9+.:_/-]/g, "")
		.replace(/\++/g, "+")
		.replace(/:\+/g, ":")
		.replace(/^\++|\++$/g, "")
		.slice(0, 80);
}
