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
 * @typedef {Object} GatewayConfig
 * @property {string} src sender node hash (32-hex)
 * @property {string} dst destination node hash (32-hex)
 * @property {string} cap Dacar capability token
 * @property {string} spoolRoot absolute RRCP spool root
 * @property {boolean} deliverEnabled all delivery latches present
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
	};
	/** @type {GatewayConfig} */
	const result = {
		src: conf.src,
		dst: conf.dst,
		cap: conf.cap,
		spoolRoot: conf.spoolRoot || spoolDefault,
		deliverEnabled: Boolean(conf.src && conf.dst && conf.cap),
	};
	return result;
}
