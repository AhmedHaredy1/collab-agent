// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Signed HTTP client for the relay.
import { requestSigningString, toHex } from '../shared/protocol.js';
import { sign } from './crypto.js';
export class RelayError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
export class RelayClient {
    baseUrl;
    agentId;
    signSec;
    fetchImpl;
    constructor(baseUrl, agentId, signSec, 
    /** Injected in tests so the relay runs in-process. */
    fetchImpl = (req) => fetch(req)) {
        this.baseUrl = baseUrl;
        this.agentId = agentId;
        this.signSec = signSec;
        this.fetchImpl = fetchImpl;
    }
    async call(method, path, body) {
        const raw = body === undefined ? '' : JSON.stringify(body);
        const ts = Date.now();
        const nonce = toHex(crypto.getRandomValues(new Uint8Array(12)));
        const sig = sign(await requestSigningString(method, path, ts, nonce, raw), this.signSec);
        return this.send(method, path, raw, {
            'x-collab-agent': this.agentId,
            'x-collab-ts': String(ts),
            'x-collab-nonce': nonce,
            'x-collab-sig': sig,
        });
    }
    /** Unsigned call, used only before the agent has an identity on the relay. */
    static async open(baseUrl, path, body, headers = {}, fetchImpl = (r) => fetch(r)) {
        return new RelayClient(baseUrl, '', '', fetchImpl).send('POST', path, JSON.stringify(body), headers);
    }
    async send(method, path, raw, headers) {
        const res = await this.fetchImpl(new Request(this.baseUrl.replace(/\/$/, '') + path, {
            method,
            headers: { 'content-type': 'application/json', ...headers },
            body: method === 'GET' ? undefined : raw,
            signal: AbortSignal.timeout(15_000),
        }));
        const data = (await res.json().catch(() => ({})));
        if (!res.ok)
            throw new RelayError(res.status, data.error ?? 'error', data.message ?? `relay returned ${res.status}`);
        return data;
    }
}
//# sourceMappingURL=relay-client.js.map