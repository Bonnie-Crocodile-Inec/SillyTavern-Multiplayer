# SillyTavern Multiplayer (v0.3 — server-native, always-on)

Multiple separate people, each on their own screen, each a distinct entity, all
typing in the normal ST chat box — with VN mode + expression sprites intact.
**v0.3: the server itself calls Horde, so no browser has to stay open.**

- `server-plugin/` → SSE relay **+ built-in Horde generation**.
- root (`manifest.json`, `index.js`, `style.css`) → client extension.

## Why v0.3 exists
v0.2 needed one browser (the "Host") awake to run the AI — close your laptop and
the room dies. v0.3 moves generation **into the server plugin** (which lives in
the always-on ST process). You push the character + Horde settings to the server
once; after that the server answers on its own. You and Toru are both just
viewers/typers who can come and go anytime.

## Install
1. `server-plugin/` → `SillyTavern/plugins/st-multiplayer/`; set `enableServerPlugins: true` in `config.yaml`; restart. Verify `…/api/plugins/st-multiplayer/health` → `{"ok":true}`.
2. Client extension → Extensions → Install Extension → your repo URL → **Install for all users**.
3. Recommended in `config.yaml`: `enableUserAccounts: true`, `enableDiscreetLogin: true`, `listen: true`.

## Configure (do this ONCE, from any browser)
Open a **single character** chat (server mode voices one character at a time, like STMP — swap by re-pushing config). In the Multiplayer drawer:
- **Enable multiplayer** ✓
- **Server-side AI** ✓
- Room ID (e.g. `bonnie`), your display name
- **Horde API key** (or leave blank for anonymous), **Model** (`koboldcpp/Llama-3-Lumimaid-8B-v0.1`), Context (e.g. 4096), Response tokens (e.g. 300)
- Click **Push config to server**. Status should read *server configured -> Yuki*.

That's it. The server now answers even if you close the tab.

## Play
- You: open the chat, Enable ✓, Server-side AI ✓, Room `bonnie`. Type in the normal box.
- Toru: reaches your ST (Tailscale / Cloudflare tunnel), logs into his own account, opens the same character, Enable ✓, Server-side AI ✓, **same Room** `bonnie`, his name. Types in the normal box.
- Either of you sends → the server builds the prompt from the shared history and calls Horde → the reply appears for everyone. Close laptops freely; the server keeps the room alive as long as la-mgt-01 is on.

Turn on **VN mode** (User Settings → Chat → Visual Novel) and configure **Character Expressions** on each account for sprites.

## Notes / limits
- **One responder character per room** in server mode (swap by re-pushing config). Multi-character group voicing is a later upgrade.
- Prompt format is **Llama-3 instruct** (matches Lumimaid). Other model families may need the sequences adjusted in `server-plugin/index.js` (`buildPrompt`).
- History fit is a rough char-budget, not token-exact. Fine for chat; tune `contextSize` if a worker rejects it.
- Horde key lives in server RAM after you push it (not written to disk). Re-push after a server restart.
- Legacy client-host mode (v0.2) still works: uncheck **Server-side AI** and set Role Host/Guest.
- Not hardened — private tunnel only.

## Troubleshooting
- **No reply** → did you click *Push config to server*? Check the ST **server console** for `[st-multiplayer]` lines and any `generation error`.
- **`request not possible`** → context/response too big for available workers; lower them.
- **Reply includes other speakers' lines** → raise nothing; the stop-sequences usually catch it, but very chatty models may need `responseLength` lowered.
- **Nothing generates but messages appear** → room not configured, or Server-side AI unchecked on the sender's side.
