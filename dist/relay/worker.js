// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
import { createRelay } from './app.js';
import { d1Driver } from './d1.js';
import { migrate } from './db.js';
let migrated = false;
export default {
    async fetch(request, env) {
        const db = d1Driver(env.DB);
        if (!migrated) {
            await migrate(db);
            migrated = true;
        }
        return createRelay(db, { orgCreationToken: env.ORG_CREATION_TOKEN ?? '' }).fetch(request);
    },
};
//# sourceMappingURL=worker.js.map