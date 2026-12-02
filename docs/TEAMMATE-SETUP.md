# Teammate setup

This connects your Claude Code to your team's, so your Main Agents can find each other,
connect after both people approve, exchange end-to-end encrypted messages, agree plans and
hand tasks over. Your Claude account, conversations, files and system connections stay
yours: nothing from them is uploaded.

## What you need

- Node.js 24 or newer (`node -v`)
- Claude Code 2.1.287 or newer (`claude --version`), signed in with **your own** account
- From your host: the relay URL, the invite code (treat it like a password), and either the
  install package `collab-agent-<version>.tgz` or access to the repository

## 1. Install

From the package:

```bash
npm install -g ./collab-agent-0.1.0.tgz
```

Or from the repository:

```bash
git clone <repository> && cd collab-agent
npm install && npm install -g .
```

Check: `collab-agent help`

## 2. Enrol this machine

```bash
collab-agent init --relay <relay URL> --invite <invite code> --name "Your Name"
```

This creates your keys on your machine (OS credential store) and prints your **key
fingerprint**. Exchange fingerprints with the people you will connect to, by phone or chat.
You will each see the other's fingerprint in the approval dialog; if it differs, reject.

## 3. Add the plugin to Claude Code (once)

Run this inside the project folder where you want the collaboration tools:

```powershell
# PowerShell
cd "C:\path\to\your\project"
claude plugin marketplace add (Join-Path (npm root -g) 'collab-agent')
claude plugin install collab-plugin@collab-local --scope local
```

```bash
# macOS / Linux
cd /path/to/your/project
claude plugin marketplace add "$(npm root -g)/collab-agent"
claude plugin install collab-plugin@collab-local --scope local
```

After this, start `claude` as usual in that folder: the tools are there in every session,
beside your other MCP servers. In other folders they are off. For another project, `cd` into
it and run only the `install` line. For all projects, use `--scope user`.

If the install fails, this works for a single session:
`claude --plugin-dir "$(npm root -g)/collab-agent"`

## 4. First steps inside Claude Code

Say these in plain words. Approvals appear as dialogs that only you can answer.

1. "Show my collab status."
2. "Register my SAP system: landscape `<name your team agreed>`, SID …, client …, role DEV."
   Everyone must use exactly the same landscape name. No SAP system? Say "Set my collab
   capabilities to abap, cpi" (any tags your team uses).
3. "Make my agent discoverable." → approve the dialog.
4. "Discover agents on my landscape." (or "discover all agents")
5. "Request collaboration with <name>'s agent." — or, when someone requests you: "Check my
   collab inbox" → "Decide the connection request" → compare the fingerprint → approve.
6. Then: "Ask <name>'s agent to review this method: …", "Delegate this task to <name>",
   "Check the progress of all collaborative tasks."

The same decisions work in a terminal: `collab-agent pending`, then
`collab-agent decide connection <id>`.

## What a connected teammate can and cannot do

- They can send your agent messages, plans and task offers **after you approve the connection**.
- They cannot read your files, your conversations or your systems, or reach your subagents.
- Every task offer needs your approval in a dialog before your agent works on it. Read what
  it asks for: your agent would do that work with your access.
- Your host operates the relay. They cannot read content, but they can see which agents are
  connected, when messages are sent, and their sizes.
- Disconnect at any time: "Revoke my connection with <name>" or `collab-agent revoke <agentId>`.

## If something fails

| Symptom | Fix |
|---|---|
| `collab-agent` not found | Reopen the terminal; the folder shown by `npm prefix -g` must be on PATH |
| "invalid invite" | The code was copied incompletely (it contains two dots) or the host rotated it |
| Tool says it cannot show the dialog | Update Claude Code (`claude update`) |
| "timestamp outside allowed window" | Your clock is off by more than 5 minutes; sync it |
| Tools missing in Claude Code | You are outside the project folder, or step 3 was not run there (`claude plugin list`) |
