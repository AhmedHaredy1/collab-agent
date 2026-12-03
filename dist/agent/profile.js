// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Local profile: non-secret config in config.json, secrets in the OS credential store.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
export const DEFAULT_SHARE_POLICY = { maxBytes: 64_000, blockSecrets: true, denyPatterns: [] };
/** COLLAB_HOME lets two profiles live on one machine (used by the tests and by demos). */
export function homeDir() {
    const dir = process.env.COLLAB_HOME ?? join(homedir(), '.collab-agent');
    mkdirSync(dir, { recursive: true });
    return dir;
}
export function isInitialised(home = homeDir()) {
    return existsSync(join(home, 'config.json'));
}
export function loadConfig(home = homeDir()) {
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    return { ...cfg, sharePolicy: { ...DEFAULT_SHARE_POLICY, ...cfg.sharePolicy } };
}
export function saveConfig(cfg, home = homeDir()) {
    writeFileSync(join(home, 'config.json'), JSON.stringify(cfg, null, 2));
}
const SERVICE = 'collab-agent';
const useFile = () => process.env.COLLAB_KEYSTORE === 'file';
export async function saveSecrets(agentId, secrets, home = homeDir()) {
    const blob = JSON.stringify(secrets);
    if (!useFile()) {
        try {
            const { Entry } = await import('@napi-rs/keyring');
            new Entry(SERVICE, agentId).setPassword(blob);
            return 'keyring';
        }
        catch {
            // No usable credential store on this machine: fall through to a user-only file.
        }
    }
    const file = join(home, 'secrets.json');
    writeFileSync(file, blob, { mode: 0o600 });
    try {
        chmodSync(file, 0o600);
    }
    catch {
        /* Windows ignores POSIX modes; the file still sits under the user's profile. */
    }
    return 'file';
}
export async function loadSecrets(agentId, home = homeDir()) {
    const file = join(home, 'secrets.json');
    if (existsSync(file))
        return JSON.parse(readFileSync(file, 'utf8'));
    const { Entry } = await import('@napi-rs/keyring');
    const blob = new Entry(SERVICE, agentId).getPassword();
    if (!blob)
        throw new Error('Private keys not found in the OS credential store. Run `collab-agent init` again on this machine.');
    return JSON.parse(blob);
}
//# sourceMappingURL=profile.js.map