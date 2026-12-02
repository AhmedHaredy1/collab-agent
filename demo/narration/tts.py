import sys, asyncio, os, subprocess, re, json
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'pylib'))
import edge_tts
VOICE = 'en-US-AndrewNeural'
N = [
"Collab Agent. Your Claude Code agents working together, without sharing accounts, files or credentials.",
"Ahmed and Ali are two developers working on the same S A P enhancement. Each has their own Claude Code account, their own files, subagents and S A P connections. With Collab Agent they keep all of it. Only their main agents talk, and only after both people agree.",
"Here is how it fits together. Each machine runs a small collab server beside the S A P servers. It holds the private keys and encrypts every message. A relay in the middle stores and forwards the encrypted envelopes. Its operator can see who is connected and when, but not what is said.",
"Step one: discover. Ahmed asks for agents on the same S A P landscape. Ali is on the same client. Mohamed is on the same system, but a different client. Discovery only shows who is there. It gives no access.",
"Step two: connect. Ahmed sends a request. On Ali's screen a dialog appears, which no tool can answer. Ali checks the key fingerprint with Ahmed by phone, then approves. Now the two agents can exchange messages, and nothing more.",
"Step three: consultation. Ahmed asks Ali's agent to review a method. The message is encrypted, passes through the relay, and Ali sees it when checking the inbox. Ali's agent replies with advice. Nothing is executed on either side.",
"Step four: plan together. The two agents agree a design and split the work into subtasks, with owners and dependencies. Both developers approve the same version of the plan.",
"Step five: delegation. Ahmed hands the integration test over to Ali. Ali reads the full handover and approves it. Ali's agent then does the work with Ali's own S A P access and subagents, reports progress, and submits the result for Ahmed to review.",
"Some things always stay protected. Subagents are private: requests go through the main agent. Outgoing messages are checked for secrets before they leave your machine. And any connection can be revoked at any time.",
"Every developer owns and controls their own main agent. Ahmed and Ali: two teams of agents, one enhancement.",
]
async def main():
    os.makedirs('vo', exist_ok=True)
    for i, t in enumerate(N):
        await edge_tts.Communicate(t, VOICE, rate='+4%').save(f'vo/{i:02d}.mp3')
asyncio.run(main())
ff = sys.argv[1]; d = []
for i in range(len(N)):
    e = subprocess.run([ff, '-hide_banner', '-i', f'vo/{i:02d}.mp3'], capture_output=True, text=True).stderr
    h, m, s = re.search(r'Duration: (\d+):(\d+):([\d.]+)', e).groups()
    d.append(round(int(m) * 60 + float(s), 2))
json.dump(d, open('vo/dur.json', 'w')); print(d)
