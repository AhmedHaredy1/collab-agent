// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
/** Cloudflare D1 backend. */
export function d1Driver(d1) {
    return {
        async run(sql, params = []) {
            await d1.prepare(sql).bind(...params).run();
        },
        async all(sql, params = []) {
            const res = await d1.prepare(sql).bind(...params).all();
            return res.results;
        },
    };
}
//# sourceMappingURL=d1.js.map