// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Gateway deployment configuration (gateway.conf, single-record ndb):
// the Dacar-provisioned delivery latches (content-sync §6) and the RRCP
// spool root. Environment variables override the file, matching the
// usual systemd/launchd deployment shape. Delivery stays disabled
// until src, dst, and cap are all present — a gateway without them
// fetches and stores but does not deliver.

// @ts-check

import { parseNdb } from "./ndb.js";

/**
 * @typedef {Object} GatewayRoute
 * @property {string} name route name (from `route.<name>` config keys)
 * @property {string} dst destination node hash (32-hex)
 * @property {string} cap per-route capability override ("" = the global cap)
 */

/**
 * @typedef {Object} WallabagAccount
 * @property {string} name account name (from `wallabag.<name>` config keys)
 * @property {string} url instance base URL
 * @property {string} client_id OAuth2 client id
 * @property {string} client_secret OAuth2 client secret
 * @property {string} username account username
 * @property {string} password account password
 */

/**
 * @typedef {Object} GatewayConfig
 * @property {string} src sender node hash (32-hex)
 * @property {string} dst legacy single destination ("" when routes are used)
 * @property {string} cap Dacar capability token
 * @property {string} spoolRoot absolute RRCP spool root
 * @property {string} curlBin curl-impersonate binary path ("" = the platform fetch)
 * @property {GatewayRoute[]} routes delivery routes (§D7: one origin per
 *   collection, envelopes addressed per client)
 * @property {boolean} deliverEnabled all delivery latches present
 * @property {WallabagAccount[]} wallabag complete wallabag accounts
 *   (one-way sync, reader.md §9)
 */

/**
 * Read the deployment configuration: `gateway.conf` in the working
 * root, overridden by GATEWAY_SRC / GATEWAY_DST / GATEWAY_CAP /
 * GATEWAY_SPOOL_ROOT environment variables. An unconfigured spool root
 * falls back to `spoolDefault` (the daemon's working-root-relative
 * default).
 *
 * @param {{ read(path: string): Uint8Array | null }} fs working-root filesystem port
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [spoolDefault] fallback spool root
 * @returns {GatewayConfig}
 */
export function readConfig(fs, env = process.env, spoolDefault = "") {
	/** @type {Record<string, string>} */
	const fromFile = {};
	const bytes = fs.read("gateway.conf");
	if (bytes !== null) {
		const parsed = parseNdb(new TextDecoder("utf-8", { fatal: true }).decode(bytes), "gateway.conf");
		if (parsed.ok) {
			Object.assign(fromFile, parsed.value);
		}
	}
	/** @type {Record<string, string>} */
	const conf = {
		src: env.GATEWAY_SRC ?? fromFile.src ?? "",
		dst: env.GATEWAY_DST ?? fromFile.dst ?? "",
		cap: env.GATEWAY_CAP ?? fromFile.cap ?? "",
		spoolRoot: env.GATEWAY_SPOOL_ROOT ?? fromFile.spool_root ?? "",
		curlBin: env.GATEWAY_CURL_BIN ?? fromFile.curl_bin ?? "",
	};
	// The route table: `route.<name> = <dst>` lines, optionally with
	// `cap.<name> = <token>` overrides. The legacy single `dst=` becomes
	// one route named "default" so old configs keep working.
	/** @type {GatewayRoute[]} */
	const routes = [];
	for (const [key, value] of Object.entries(fromFile)) {
		if (key.startsWith("route.") && value) {
			const name = key.slice("route.".length);
			routes.push({
				name,
				dst: value,
				cap: fromFile[`cap.${name}`] ?? "",
			});
		}
	}
	if (conf.dst && !routes.some((route) => route.dst === conf.dst)) {
		routes.unshift({ name: "default", dst: conf.dst, cap: "" });
	}
	/** @type {Record<string, Record<string, string>>} */
	const wallabagFromFile = {};
	for (const [key, value] of Object.entries(fromFile)) {
		const match = /^wallabag\.([a-z0-9_-]+)\.(url|client_id|client_secret|username|password)$/.exec(key);
		if (match && value) {
			(wallabagFromFile[match[1]] ??= {})[match[2]] = value;
		}
	}
	// Environment overrides per field: WALLABAG_<NAME>_URL and friends
	// shadow the file values (deployment secrets stay out of the file)
	const wallabag = Object.entries(wallabagFromFile)
		.map(([name, fields]) => {
			const upper = name.toUpperCase();
			return {
				name,
				url: env[`WALLABAG_${upper}_URL`] ?? fields.url ?? "",
				client_id: env[`WALLABAG_${upper}_CLIENT_ID`] ?? fields.client_id ?? "",
				client_secret: env[`WALLABAG_${upper}_CLIENT_SECRET`] ?? fields.client_secret ?? "",
				username: env[`WALLABAG_${upper}_USERNAME`] ?? fields.username ?? "",
				password: env[`WALLABAG_${upper}_PASSWORD`] ?? fields.password ?? "",
			};
		})
		.filter((account) =>
			Boolean(
				account.url &&
					account.client_id &&
					account.client_secret &&
					account.username &&
					account.password,
			),
		);
	/** @type {GatewayConfig} */
	const result = {
		src: conf.src,
		dst: conf.dst,
		cap: conf.cap,
		spoolRoot: conf.spoolRoot || spoolDefault,
		curlBin: conf.curlBin,
		routes,
		deliverEnabled: Boolean(conf.src && conf.cap && routes.length > 0),
		wallabag,
	};
	return result;
}
