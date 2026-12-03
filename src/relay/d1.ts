// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent

import type { D1Database } from '@cloudflare/workers-types';
import type { SqlDriver } from './db.js';

/** Cloudflare D1 backend. */
export function d1Driver(d1: D1Database): SqlDriver {
  return {
    async run(sql, params = []) {
      await d1.prepare(sql).bind(...params).run();
    },
    async all<T>(sql: string, params: unknown[] = []) {
      const res = await d1.prepare(sql).bind(...params).all<T>();
      return res.results;
    },
  };
}
