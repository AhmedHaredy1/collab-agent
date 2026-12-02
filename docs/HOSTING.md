# Hosting: run your own relay and invite your team

You do this once. Afterwards your teammates only need the install package (or this repo),
the relay URL and the invite code.

## 0. Get the code

```bash
git clone <this repository>
cd collab-agent
npm install          # installs and builds
npm install -g .     # makes the `collab-agent` command available
```

## 1. Start a relay

Pick one.

### Option A — Cloudflare Workers + D1 (public HTTPS, free tier is enough)

```bash
npx wrangler login
cp wrangler.example.toml wrangler.toml
npx wrangler d1 create collab-relay
```

Paste the `database_id` that the last command prints into `wrangler.toml`, then:

```bash
npx wrangler deploy
```

The output shows your relay URL, like `https://collab-relay.<your-subdomain>.workers.dev`.

Now create the **operator token** (a long random secret that only you keep) and store it in
the Worker:

```powershell
# PowerShell
$b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
[Convert]::ToBase64String($b) | Set-Content operator-token.txt -NoNewline
Get-Content operator-token.txt -Raw | npx wrangler secret put ORG_CREATION_TOKEN
```

```bash
# macOS / Linux
openssl rand -base64 32 | tr -d '\n' > operator-token.txt
npx wrangler secret put ORG_CREATION_TOKEN < operator-token.txt
```

Keep `operator-token.txt` somewhere private and outside the repository. Whoever holds it can
create organisations and remove members on your relay.

### Option B — your own server (Node + SQLite)

```bash
export ORG_CREATION_TOKEN="<long random secret>"
export RELAY_DB=/var/lib/collab/relay.db
export RELAY_PORT=8787
export RELAY_HOST=0.0.0.0
node dist/relay/node.js
```

Put it behind HTTPS (reverse proxy) before anyone outside your machine uses it. On Windows,
`scripts/start-relay.ps1` starts a local relay on `127.0.0.1:8787` for trying things alone.

### Check it

```bash
curl https://<relay>/v1/health          # {"ok":true,"protocol":"collab-v1"}
COLLAB_REMOTE_RELAY=https://<relay> COLLAB_REMOTE_TOKEN=<operator token> npx vitest run test/remote.test.ts
```

## 2. Create your organisation

```bash
collab-agent org-create --relay https://<relay> --token <operator token> --name "My Team"
```

The last line printed is the **invite code**. Save it somewhere private. It has three parts
separated by dots; the last part is the organisation key, which the relay never receives.

## 3. Enrol yourself

```bash
collab-agent init --relay https://<relay> --invite <invite code> --name "Your Name"
```

Note the key fingerprint it prints. Then add the plugin to Claude Code as described in
[`TEAMMATE-SETUP.md`](TEAMMATE-SETUP.md), step 3.

## 4. Invite your team

Send each teammate, over a private channel:

1. The install package — run `npm pack` here and send the resulting `.tgz` — or access to this repository
2. [`TEAMMATE-SETUP.md`](TEAMMATE-SETUP.md)
3. The relay URL
4. The invite code

Agree one landscape name with the team (for example `ACME-S4`). Discovery matches on that
name, so everyone must type it the same way.

## 5. Administration

| Task | Command |
|---|---|
| Someone left the team | `collab-agent org-remove-member --relay <url> --token <token> --org <orgId> --agent <agentId>` and then rotate the invite |
| The invite code leaked | `collab-agent org-rotate-invite --relay <url> --token <token> --invite <current code>` — prints a new code; the old one can no longer enrol anyone |
| Find an agent id | The teammate runs `collab-agent status`, or you see it in `collab_discover` / `collab_connections` |
| A second, separate team | Run `org-create` again with another name; organisations cannot see each other |

The organisation id is the first part of the invite code (`org_...`).

## What you can see as host

You operate the relay, so you can see which agents exist, who is connected to whom, when
messages are sent and how large they are. You cannot read names, landscape details, messages,
plans, handovers or results: they are encrypted on the developers' machines. Tell your team.
