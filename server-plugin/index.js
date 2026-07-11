'use strict';
/*
 * SillyTavern server plugin: st-multiplayer
 * ------------------------------------------
 * A tiny in-memory relay. Every browser connected to this ST server opens an
 * SSE stream for a "room". Any message POSTed to the room is broadcast to all
 * streams in that room. Nothing is persisted server-side beyond a small in-RAM
 * backlog. All traffic stays on your machine (no external services).
 *
 * Mounted by ST at:  /api/plugins/st-multiplayer
 * Requires config.yaml:  enableServerPlugins: true
 */

const rooms = new Map(); // roomId -> { log: Array<msg>, clients: Set<res> }
const MAX_LOG = 200;

function getRoom(id) {
    if (!rooms.has(id)) rooms.set(id, { log: [], clients: new Set() });
    return rooms.get(id);
}

function sse(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
}

const info = {
    id: 'st-multiplayer',
    name: 'ST Multiplayer Relay',
    description: 'SSE relay enabling multi-user shared group chat.',
};

async function init(router) {
    // Health check: GET /api/plugins/st-multiplayer/health
    router.get('/health', (req, res) => {
        res.json({ ok: true, rooms: rooms.size });
    });

    // Subscribe to a room's event stream.
    router.get('/rooms/:room/stream', (req, res) => {
        const room = getRoom(req.params.room);
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no', // stop nginx/cloudflare buffering the stream
        });
        res.write('retry: 3000\n\n');
        room.clients.add(res);

        // Give the new client the recent backlog (ids only get de-duped client-side).
        sse(res, 'backlog', room.log);

        const ping = setInterval(() => {
            try { res.write(': ping\n\n'); } catch (e) { /* noop */ }
        }, 20000);

        req.on('close', () => {
            clearInterval(ping);
            room.clients.delete(res);
        });
    });

    // Broadcast a message to a room.
    router.post('/rooms/:room/message', (req, res) => {
        const room = getRoom(req.params.room);
        const msg = (req.body && typeof req.body === 'object') ? req.body : {};
        if (!msg.id) msg.id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        msg.ts = Date.now();
        room.log.push(msg);
        if (room.log.length > MAX_LOG) room.log.shift();
        for (const c of room.clients) {
            try { sse(c, 'message', msg); } catch (e) { /* noop */ }
        }
        res.json({ ok: true, id: msg.id, listeners: room.clients.size });
    });

    // Clear a room's backlog (host housekeeping at session start).
    router.post('/rooms/:room/clear', (req, res) => {
        const room = getRoom(req.params.room);
        room.log = [];
        for (const c of room.clients) {
            try { sse(c, 'clear', {}); } catch (e) { /* noop */ }
        }
        res.json({ ok: true });
    });

    console.log('[st-multiplayer] relay initialized at /api/plugins/st-multiplayer');
}

function exit() {
    for (const room of rooms.values()) {
        for (const c of room.clients) {
            try { c.end(); } catch (e) { /* noop */ }
        }
    }
    rooms.clear();
}

module.exports = { info, init, exit };
