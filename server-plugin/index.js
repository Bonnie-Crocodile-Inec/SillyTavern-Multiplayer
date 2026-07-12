'use strict';
/*
 * SillyTavern server plugin: st-multiplayer  (v0.3 — server-native AI)
 * -------------------------------------------------------------------
 * Relay + built-in Horde generation. Once a room is "configured" (character
 * definition + Horde settings pushed once from a browser), the PLUGIN itself
 * builds the prompt and calls AI Horde whenever a human message arrives, then
 * broadcasts the reply. No browser needs to stay open — this runs inside the
 * always-on ST server process.
 *
 * Mounted at /api/plugins/st-multiplayer   (needs enableServerPlugins: true)
 */

const crypto = require('crypto');

const HORDE_ASYNC  = 'https://aihorde.net/api/v2/generate/text/async';
const HORDE_STATUS = 'https://aihorde.net/api/v2/generate/text/status/';
const CLIENT_AGENT = 'SillyTavern-Multiplayer:0.3:PiPi';

const rooms = new Map(); // id -> { log, clients:Set, config, busy, queued }
const MAX_LOG = 300;

function getRoom(id) {
    if (!rooms.has(id)) rooms.set(id, { log: [], clients: new Set(), config: null, busy: false, queued: false });
    return rooms.get(id);
}
function sse(res, event, data) { res.write(`event: ${event}\n`); res.write(`data: ${JSON.stringify(data)}\n\n`); }
function broadcast(room, event, data) { for (const c of room.clients) { try { sse(c, event, data); } catch (e) { /* */ } } }
function uid() { return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`; }

/* ---------------- prompt building (Llama-3 instruct) ---------------- */
function sub(text, name) { return String(text ?? '').replace(/{{char}}/g, name).replace(/{{user}}/g, 'the others'); }

function buildPrompt(room) {
    const c = room.config, ch = c.character;
    const H = '<|start_header_id|>', EOT = '<|eot_id|>';
    const sysParts = [
        sub(ch.description, ch.name),
        ch.personality ? `${ch.name}'s personality: ${sub(ch.personality, ch.name)}` : '',
        ch.scenario ? `Scenario: ${sub(ch.scenario, ch.name)}` : '',
        sub(ch.system_prompt, ch.name),
        `You are ${ch.name}. Multiple people are chatting with you; each line is prefixed with the speaker's name. Reply only as ${ch.name}, in-character, and do not write lines for anyone else.`,
    ].filter(Boolean).join('\n\n');

    // Fit history to a rough char budget (~3 chars/token).
    const budget = Math.max(1500, (Number(c.contextSize) || 4096) * 3);
    const msgs = room.log.filter(m => typeof m.mes === 'string' && m.mes.length);
    const kept = [];
    let total = sysParts.length;
    for (let i = msgs.length - 1; i >= 0; i--) {
        const line = `${msgs[i].name}: ${msgs[i].mes}`.length + 12;
        if (total + line > budget) break;
        total += line; kept.unshift(msgs[i]);
    }

    let p = `<|begin_of_text|>${H}system<|end_header_id|>\n\n${sysParts}${EOT}`;
    for (const m of kept) {
        const role = m.is_user ? 'user' : 'assistant';
        p += `${H}${role}<|end_header_id|>\n\n${m.name}: ${sub(m.mes, ch.name)}${EOT}`;
    }
    if (ch.post_history) p += `${H}system<|end_header_id|>\n\n${sub(ch.post_history, ch.name)}${EOT}`;
    p += `${H}assistant<|end_header_id|>\n\n${ch.name}:`;
    return p;
}

function participantNames(room) {
    const s = new Set();
    for (const m of room.log) if (m.is_user && m.name) s.add(m.name);
    return [...s];
}

function cleanReply(text, charName, names) {
    let t = String(text || '');
    const cuts = ['<|eot_id|>', '<|start_header_id|>', '<|end_header_id|>', '<|begin_of_text|>'];
    for (const n of names) cuts.push(`\n${n}:`);
    let idx = -1;
    for (const cutStr of cuts) { const i = t.indexOf(cutStr); if (i !== -1 && (idx === -1 || i < idx)) idx = i; }
    if (idx !== -1) t = t.slice(0, idx);
    t = t.replace(new RegExp(`^\\s*${charName}\\s*:\\s*`, 'i'), '').trim();
    return t;
}

/* ---------------- Horde submit + poll ---------------- */
async function requestHorde(room) {
    const c = room.config;
    const names = participantNames(room);
    const payload = {
        prompt: buildPrompt(room),
        params: {
            n: 1,
            max_context_length: Number(c.contextSize) || 4096,
            max_length: Number(c.responseLength) || 300,
            temperature: 1.0, top_p: 0.95, top_k: 0, rep_pen: 1.1,
            stop_sequence: [...names.map(n => `\n${n}:`), '<|eot_id|>', '<|start_header_id|>'],
        },
        models: c.model ? [c.model] : undefined,
        trusted_workers: false,
    };

    const submit = await fetch(HORDE_ASYNC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': c.hordeKey || '0000000000', 'Client-Agent': CLIENT_AGENT },
        body: JSON.stringify(payload),
    });
    const sdata = await submit.json();
    if (!submit.ok || !sdata.id) throw new Error(`Horde submit failed: ${JSON.stringify(sdata).slice(0, 200)}`);
    const taskId = sdata.id;

    const MAX = 240, INTERVAL = 5000;
    for (let i = 0; i < MAX; i++) {
        await new Promise(r => setTimeout(r, INTERVAL));
        const st = await (await fetch(HORDE_STATUS + taskId, { headers: { 'Client-Agent': CLIENT_AGENT } })).json();
        if (st.is_possible === false) throw new Error('Horde: request not possible (check context/response sizes)');
        if (st.done && Array.isArray(st.generations) && st.generations.length) {
            return cleanReply(st.generations[0].text, c.character.name, names);
        }
    }
    throw new Error('Horde timed out');
}

async function maybeGenerate(room) {
    if (!room.config || !room.config.autoAI) return;
    if (room.busy) { room.queued = true; return; }
    room.busy = true;
    try {
        const text = await requestHorde(room);
        if (text) {
            const msg = { id: uid(), name: room.config.character.name, mes: text, is_user: false, origin: 'server', ts: Date.now() };
            room.log.push(msg); if (room.log.length > MAX_LOG) room.log.shift();
            broadcast(room, 'message', msg);
        }
    } catch (e) {
        console.error('[st-multiplayer] generation error:', e.message);
        broadcast(room, 'message', { id: uid(), name: 'System', mes: `⚠️ AI error: ${e.message}`, is_user: false, origin: 'server', ts: Date.now() });
    } finally {
        room.busy = false;
        if (room.queued) { room.queued = false; maybeGenerate(room); }
    }
}

/* ---------------- routes ---------------- */
const info = { id: 'st-multiplayer', name: 'ST Multiplayer Relay + Horde host', description: 'Shared multi-user chat with server-side Horde generation.' };

async function init(router) {
    router.get('/health', (req, res) => res.json({ ok: true, rooms: rooms.size }));

    router.get('/rooms/:room/stream', (req, res) => {
        const room = getRoom(req.params.room);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 3000\n\n');
        room.clients.add(res);
        sse(res, 'backlog', room.log);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* */ } }, 20000);
        req.on('close', () => { clearInterval(ping); room.clients.delete(res); });
    });

    router.post('/rooms/:room/message', (req, res) => {
        const room = getRoom(req.params.room);
        const msg = (req.body && typeof req.body === 'object') ? req.body : {};
        if (!msg.id) msg.id = uid();
        msg.ts = Date.now();
        room.log.push(msg); if (room.log.length > MAX_LOG) room.log.shift();
        broadcast(room, 'message', msg);
        res.json({ ok: true, id: msg.id, listeners: room.clients.size });
        // Server-side AI: a human message triggers a reply.
        if (msg.is_user && room.config && room.config.serverAI && room.config.autoAI) maybeGenerate(room);
    });

    // Push character + Horde settings so the server can generate on its own.
    router.post('/rooms/:room/config', (req, res) => {
        const room = getRoom(req.params.room);
        const b = req.body || {};
        if (!b.character || !b.character.name) return res.status(400).json({ ok: false, error: 'character required' });
        room.config = {
            hordeKey: b.hordeKey || '0000000000',
            model: b.model || '',
            contextSize: b.contextSize || 4096,
            responseLength: b.responseLength || 300,
            autoAI: b.autoAI !== false,
            serverAI: b.serverAI !== false,
            character: b.character,
        };
        console.log(`[st-multiplayer] room '${req.params.room}' configured -> ${b.character.name} (serverAI=${room.config.serverAI})`);
        res.json({ ok: true, character: b.character.name });
    });

    router.get('/rooms/:room/config', (req, res) => {
        const room = getRoom(req.params.room);
        if (!room.config) return res.json({ configured: false });
        const { hordeKey, ...safe } = room.config;
        res.json({ configured: true, hordeKeySet: !!(hordeKey && hordeKey !== '0000000000'), ...safe });
    });

    router.post('/rooms/:room/clear', (req, res) => {
        const room = getRoom(req.params.room);
        room.log = [];
        broadcast(room, 'clear', {});
        res.json({ ok: true });
    });

    console.log('[st-multiplayer] v0.3 relay + Horde host initialized');
}

function exit() { for (const room of rooms.values()) for (const c of room.clients) { try { c.end(); } catch (e) { /* */ } } rooms.clear(); }

module.exports = { info, init, exit };
