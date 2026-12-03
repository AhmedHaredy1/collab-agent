// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
import { DatabaseSync } from 'node:sqlite';
/** node:sqlite backend, used for self-hosting and for the test suite. */
export function nodeSqliteDriver(path = ':memory:') {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL');
    return {
        async run(sql, params = []) {
            db.prepare(sql).run(...params);
        },
        async all(sql, params = []) {
            return db.prepare(sql).all(...params);
        },
    };
}
//# sourceMappingURL=node-sqlite.js.map