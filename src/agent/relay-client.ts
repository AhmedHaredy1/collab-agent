// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Signed HTTP client for the relay.
import { requestSigningString, toHex } from '../shared/protocol.js';
import { sign } from './crypto.js';

export type FetchLike = (input: Request) => Promise<Response> | Response;

export class RelayError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export class RelayClient {
  constructor(
    private baseUrl: string,
    private agentId: string,
    private signSec: string,
    /** Injected in tests so the relay runs in-process. */
    private fetchImpl: FetchLike = (req) => fetch(req),
  ) {}

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const ts = Date.now();
    const nonce = toHex(crypto.getRandomValues(new Uint8Array(12)));
    const sig = sign(await requestSigningString(method, path, ts, nonce, raw), this.signSec);
    return this.send<T>(method, path, raw, {
      'x-collab-agent': this.agentId,
      'x-collab-ts': String(ts),
      'x-collab-nonce': nonce,
      'x-collab-sig': sig,
    });
  }

  /** Unsigned call, used only before the agent has an identity on the relay. */
  static async open<T = any>(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}, fetchImpl: FetchLike = (r) => fetch(r)): Promise<T> {
    return new RelayClient(baseUrl, '', '', fetchImpl).send<T>('POST', path, JSON.stringify(body), headers);
  }

  private async send<T>(method: string, path: string, raw: string, headers: Record<string, string>): Promise<T> {
    const res = await this.fetchImpl(
      new Request(this.baseUrl.replace(/\/$/, '') + path, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: method === 'GET' ? undefined : raw,
        signal: AbortSignal.timeout(15_000),
      }),
    );
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (!res.ok) throw new RelayError(res.status, data.error ?? 'error', data.message ?? `relay returned ${res.status}`);
    return data as T;
  }
}
