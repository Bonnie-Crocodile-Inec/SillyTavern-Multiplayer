# SillyTavern Multiplayer (v0.2)

Two (or more) **separate people, each on their own screen**, each a distinct entity, **all typing in the normal SillyTavern chat box** — with **VN mode and expression sprites intact**.

Two pieces:
1. **`server-plugin/`** — a tiny in-memory SSE relay (everything stays on your machine).
2. Root (`manifest.json`, `index.js`, `style.css`) — the client extension each participant loads.

---

## What changed from v0.1 (the important bit)

- **Guests type in the *main* chat box now**, not a side panel. This works because the extension registers a **generate-interceptor**: when a guest sends, ST is about to call the LLM, and the interceptor cleanly **aborts that local generation** and relays the text to the host instead. No double-generation, no side box.
- **VN mode + expression sprites survive.** Injected messages emit ST's normal render events, so the **Character Expressions** extension re-classifies and swaps the VN sprite on *every* screen, and VN layout renders as usual.
- **Everyone is a distinct entity** — each person's messages appear under their own display name.

---

## How it works

```
 Guest types in main box ──▶ [interceptor aborts local gen] ──▶ relay ──▶ Host
                                                                            │ injects + generates
 everyone's screens ◀────────── relay broadcasts user + AI messages ◀───────┘
```

The host is the only one that talks to the LLM. When a human message arrives from someone else, the host generates the reply and it fans back out. A small queue on the host prevents two near-simultaneous messages from stacking two generations.

---

## Install

### A. Server plugin (host machine only)
1. Copy `server-plugin/` into `SillyTavern/plugins/` and rename it to `st-multiplayer`.
2. In `config.yaml`: `enableServerPlugins: true`
3. Restart. Verify: `http://<host>:8000/api/plugins/st-multiplayer/health` → `{"ok":true}`.

### B. Client extension (both people)
- **Recommended:** SillyTavern → Extensions → **Install Extension** → paste your repo URL → **Install for all users** → refresh. Both accounts get it.
- Manual: drop the extension files (root ones) into `SillyTavern/data/<handle>/extensions/SillyTavern-Multiplayer/`.

### C. Strongly recommended: multi-user accounts (prevents chat-file clobbering)
Because two browsers otherwise share one chat file and fight over it, run ST with separate accounts. In `config.yaml`:
```yaml
enableUserAccounts: true
enableDiscreetLogin: true
```
Now you (host) and Toru (guest) each log in as your own handle, each with your own copy of the characters and chat file. The relay is what bridges the two — so no file conflicts.

---

## Configure & play

**You (Host):** Enable multiplayer → Role **Host** → Room `bonnie` → your name → base blank → "Host auto-triggers AI reply" ON. Status should read *connected as host*.

**Toru (Guest):** opens your ST via the Cloudflare tunnel, logs into his own account, opens the **same** character/chat, Enable → Role **Guest** → **same Room** `bonnie` → his name. Status *connected as guest*.

Then **both just type in the normal chat box.** Your Horde answers both of you, and the reply appears on both screens. Turn on **VN mode** (User Settings → Chat → Visual Novel) on each side for the sprite layout.

### For sprites to swap on both screens
Each side needs the **Character Expressions** extension set up (sprite pack uploaded per character, classification source chosen). Injected AI messages fire the render event, so each client classifies and swaps its own sprite. If a guest hasn't configured expressions, VN layout still works — the sprite just won't change for them.

---

## Known limitations (v0.2)

- **Host is the single AI driver / source of truth.** If the host reloads mid-scene, restart the room (Clear room).
- **No history replay for late joiners** — clear the room to start fresh together.
- **Sprite sync is per-client classification**, not a broadcast label. If you want the host to *push* the exact expression to guests (so guests don't need their own classifier), that's the next upgrade — ask and I'll add an expression-label broadcast.
- **Naive turn-taking** — the host queue prevents stacked generations, but rapid cross-talk can still interleave oddly. Fine for turn-based RP.
- Not hardened; keep it on a private tunnel, not the open internet.

## Troubleshooting

- **Guest still generates its own reply** → guest isn't Role=Guest, or multiplayer isn't Enabled on the guest, or the extension didn't load (check console for `client extension v0.2 loaded`).
- **No AI reply to a guest** → host isn't Role=Host / auto-trigger off / host's chat isn't a character or group chat.
- **Duplicate AI replies** → more than one person set to Host. Exactly one host per room.
- **Sprites don't change** → Character Expressions not configured on that screen (see above).
