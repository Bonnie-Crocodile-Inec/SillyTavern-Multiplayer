# SillyTavern Multiplayer (v0.1)

Two pieces that let **several browsers on the same SillyTavern server share one chat**:

1. **`st-multiplayer-plugin/`** — a server plugin (a tiny SSE relay; everything stays on your machine).
2. **`SillyTavern-Multiplayer/`** — a client UI extension that each participant loads.

---

## Read this first (the honest bit)

Vanilla SillyTavern is **single-user by design**. The core team marked "multiple humans in one group chat" as out-of-scope, which is why this needs a relay bolted on. This extension is a **working v0.1 scaffold**, not a polished product — it's meant for you + Toru, not a public server.

If you'd rather have a mature, batteries-included tool, the community answer is **STMP (SillyTavern MultiPlayer)** by RossAscends — a *separate app* with its own UI that natively supports multiple users, an AutoAI toggle, host moderation, Horde via your ST credentials, and a built-in Cloudflare tunnel for remote guests. It uses the same v2 character cards (your Yuki/Hina JSONs drop right in). Repo: `github.com/RossAscends/STMP`. If you want it *inside your existing ST UI with your current Horde setup*, use this extension instead.

---

## How it works

- **Host** = the machine actually connected to the LLM (your ST + Horde). It runs ST normally. Its user and AI messages are broadcast to everyone. When a guest speaks, the host injects that line into the real chat and triggers the AI reply.
- **Guest** = a viewer. They type into the extension's **"Say (multiplayer)"** box (not the main send box) — that text is relayed to the host. Guests never call the model themselves, so there's no double-generation.

```
 Guest browser ──POST──▶ relay ──SSE──▶ Host browser ──(inject + trigger)──▶ LLM
      ▲                    │                    │
      └────────SSE─────────┴─────broadcast──────┘   (AI + host messages fan back out)
```

---

## Install — Part A: the server plugin

1. Copy the **`st-multiplayer-plugin`** folder into SillyTavern's `plugins/` directory and rename it to `st-multiplayer`:
   ```
   SillyTavern/plugins/st-multiplayer/
     ├─ index.js
     └─ package.json
   ```
2. Enable server plugins. Open `SillyTavern/config.yaml` and set:
   ```yaml
   enableServerPlugins: true
   ```
3. Restart SillyTavern. In the server console you should see:
   ```
   [st-multiplayer] relay initialized at /api/plugins/st-multiplayer
   ```
4. Sanity check in a browser: open `http://<your-st-host>:8000/api/plugins/st-multiplayer/health` → should return `{"ok":true,...}`.

## Install — Part B: the client extension (each participant)

**Easiest (manual drop):** copy the **`SillyTavern-Multiplayer`** folder into your user's extensions dir and restart ST:
```
SillyTavern/data/<your-user-handle>/extensions/SillyTavern-Multiplayer/
  ├─ manifest.json
  ├─ index.js
  └─ style.css
```
(For a default single-user install the handle is `default-user`.)

**Or (from a git URL):** if you push these two folders to a repo, guests can use **Extensions → Install Extension → paste URL**. The relay plugin still has to be installed on the host only.

After restart, open the **Extensions** panel (the stacked-blocks icon) and you'll see a **"Multiplayer Group Chat"** drawer.

---

## Configure

**Host (you):**
- Role → **Host**
- Room ID → e.g. `bonnie` (any shared string; host and guests must match)
- Display name → your name
- Relay base URL → **leave blank** (same server)
- "Host auto-triggers AI reply" → on
- Tick **Enable multiplayer** (it connects automatically)
- Optional: **Clear room** at the start of a session for a clean slate

**Guest (Toru):**
- Role → **Guest**
- Room ID → **same** as host (`bonnie`)
- Display name → their name
- Relay base URL → **leave blank** (their browser is pointed at your ST, so same origin)
- Tick **Enable multiplayer**

### Letting Toru (remote) reach your ST
Toru's browser must be able to load your SillyTavern. Same as you'd share ST normally:
- **Cloudflare tunnel** (no port-forwarding): run `Remote-Link.cmd` in your ST folder, share the generated `https://…trycloudflare.com` URL. Toru opens that, installs the client extension in their session, sets Guest + same room.
- **Tailscale / LAN / VPN**: give Toru your ST address (set `listen: true` in `config.yaml`).
- Because guests use a blank relay base, the SSE relay rides over the exact same URL — no extra ports.

> Privacy note: `config.yaml`'s `enableUserAccounts`/passwords are *not* real security. Only expose ST to people you trust (i.e. Toru), ideally over a tunnel, not the open internet.

---

## Using it

1. Host opens the group chat with Yuki + Hina as normal.
2. Host types in the **normal** send box → their message + the AI reply appear for everyone.
3. Guest types in the **"Say (multiplayer)"** box (Enter to send) → it lands in the shared chat, and the host's model replies to it.
4. Everyone sees the same conversation flowing in real time.

---

## Known limitations (v0.1 — where you'll iterate)

- **No history replay for late joiners.** A guest who connects mid-session starts seeing messages from that point on. Workaround: host clicks **Clear room** and everyone starts fresh together. (Backlog is sent but intentionally not re-rendered to avoid dupes — this is the first thing to improve.)
- **Host is the single source of truth.** Only the host persists the chat file. If the host reloads mid-session, in-flight state can desync — restart the room.
- **Guest personas are name-only.** Remote messages render under the guest's display name with the default avatar (no per-guest persona images yet).
- **Turn-taking is naive.** If the host has group auto-mode on *and* auto-trigger on, rapid-fire human messages can stack triggers. For calm multi-human scenes, consider turning the host's group auto-reply off and letting auto-trigger handle it.
- **Not hardened.** No auth on the relay room beyond "know the room name," no rate limiting. Fine on a private tunnel; do not put on a public server.

## Troubleshooting

- **`/health` 404** → server plugins not enabled, or folder isn't named `st-multiplayer`. Check `enableServerPlugins: true` and restart.
- **No "Multiplayer Group Chat" drawer** → extension folder in the wrong place; confirm it's under `data/<handle>/extensions/` and check the browser console for `[st-multiplayer] client extension loaded`.
- **Status stuck on "connecting…"** → the relay URL isn't reachable from that browser. Test `/api/plugins/st-multiplayer/health` in that same browser.
- **Guest messages don't get an AI reply** → host isn't Role=Host, or "auto-trigger" is off, or host's chat isn't a group/character chat.
- **Duplicate lines** → both people on Role=Host. Exactly one host per room.
