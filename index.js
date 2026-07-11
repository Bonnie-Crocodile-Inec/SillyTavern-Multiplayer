/*
 * SillyTavern-Multiplayer (client extension) v0.1
 * ------------------------------------------------
 * Lets several browsers connected to the same ST server share one chat.
 *
 * Model:
 *   - HOST  = the machine actually talking to the LLM. It runs ST normally;
 *             its user + AI messages are broadcast to everyone, and it injects
 *             guests' messages then triggers the AI reply.
 *   - GUEST = a viewer. Types into the extension's "Say" box (NOT the main send
 *             box), which relays text to the host. Guests never call the LLM.
 *
 * Talks to the companion server plugin at /api/plugins/st-multiplayer.
 */

const MODULE = 'multiplayer';
const PLUGIN = '/api/plugins/st-multiplayer';

const DEFAULTS = {
    enabled: false,
    base: '',            // relay base URL; '' = same origin as this ST
    room: 'default',
    displayName: '',
    role: 'guest',       // 'host' | 'guest'
    autoTrigger: true,   // host only: auto-fire an AI reply after a human message
};

let es = null;                 // EventSource
const applied = new Set();      // message ids we've already rendered (dedupe)

function ctx() { return SillyTavern.getContext(); }

function settings() {
    const c = ctx();
    c.extensionSettings[MODULE] = Object.assign({}, DEFAULTS, c.extensionSettings[MODULE] || {});
    const s = c.extensionSettings[MODULE];
    if (!s.displayName) s.displayName = c.name1 || 'Guest';
    return s;
}
function save() { ctx().saveSettingsDebounced(); }
function status(t) { const el = document.getElementById('mp_status'); if (el) el.textContent = t; }

function relayUrl(path) {
    const base = (settings().base || '').replace(/\/$/, '');
    return `${base}${PLUGIN}${path}`;
}

async function broadcast(payload) {
    const s = settings();
    try {
        await fetch(relayUrl(`/rooms/${encodeURIComponent(s.room)}/message`), {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify(payload),
        });
    } catch (e) { console.error('[mp] broadcast failed', e); }
}

function makeMessage(name, mes, isUser) {
    return {
        name: name || 'Anon',
        is_user: !!isUser,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: String(mes ?? ''),
        extra: { mp_remote: true },
    };
}

async function applyRemote(m) {
    if (!m || !m.id || applied.has(m.id)) return;
    applied.add(m.id);
    const c = ctx();
    const message = makeMessage(m.name, m.mes, m.is_user);
    message.extra.mp_id = m.id;
    c.chat.push(message);
    c.addOneMessage(message);

    const s = settings();
    if (s.role === 'host') {
        try { await c.saveChat(); } catch (e) { /* noop */ }
        // Only the host runs the model. Fire a reply after a *human* message
        // that did not originate on the host itself.
        if (s.autoTrigger && m.is_user && m.origin !== 'host') {
            await triggerReply();
        }
    }
}

async function triggerReply() {
    const c = ctx();
    // Prefer /trigger (group chats). Fall back to a plain generate().
    try {
        if (typeof c.executeSlashCommandsWithOptions === 'function') {
            await c.executeSlashCommandsWithOptions('/trigger');
            return;
        }
    } catch (e) { /* fall through */ }
    try { await c.generate(); } catch (e) { console.error('[mp] trigger failed', e); }
}

// HOST ONLY: auto-broadcast locally produced (non-injected) messages.
async function onLocalMessage(idx) {
    const s = settings();
    if (!s.enabled || s.role !== 'host') return;
    const c = ctx();
    const msg = c.chat[idx];
    if (!msg) return;
    if (msg.extra?.mp_remote) return;   // it came from the relay -> don't echo
    if (msg.extra?.mp_sent) return;     // already broadcast once
    msg.extra = msg.extra || {};
    msg.extra.mp_sent = true;
    const id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
    applied.add(id);
    await broadcast({ id, name: msg.name, mes: msg.mes, is_user: !!msg.is_user, origin: 'host' });
}

// Manual multiplayer send (the extension's own input box).
async function sendFromPanel() {
    const inputEl = document.getElementById('mp_input');
    const text = (inputEl?.value || '').trim();
    if (!text) return;
    inputEl.value = '';
    const s = settings();
    const c = ctx();

    const id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
    applied.add(id);

    // Render locally so the sender sees their own line immediately.
    const message = makeMessage(s.displayName, text, true);
    message.extra.mp_id = id;
    c.chat.push(message);
    c.addOneMessage(message);
    if (s.role === 'host') { try { await c.saveChat(); } catch (e) { /* noop */ } }

    await broadcast({ id, name: s.displayName, mes: text, is_user: true, origin: s.role });

    // If the sender IS the host, trigger the AI directly.
    if (s.role === 'host' && s.autoTrigger) await triggerReply();
}

function connect() {
    disconnect();
    const s = settings();
    const url = relayUrl(`/rooms/${encodeURIComponent(s.room)}/stream`);
    try {
        es = new EventSource(url);
    } catch (e) {
        status('failed to open stream'); console.error('[mp]', e); return;
    }
    es.addEventListener('open', () => status(`connected as ${s.role}`));
    es.addEventListener('error', () => status('error / reconnecting…'));
    es.addEventListener('message', (e) => { try { applyRemote(JSON.parse(e.data)); } catch (err) { /* noop */ } });
    es.addEventListener('backlog', (e) => {
        // v0.1: mark backlog ids as already-applied so late joiners don't duplicate.
        // (History is not replayed — start a fresh room per session for a clean slate.)
        try { for (const m of JSON.parse(e.data)) applied.add(m.id); } catch (err) { /* noop */ }
    });
    es.addEventListener('clear', () => { applied.clear(); status('room cleared'); });
    status('connecting…');
}

function disconnect() {
    if (es) { es.close(); es = null; }
    status('disconnected');
}

async function clearRoom() {
    const s = settings();
    try {
        await fetch(relayUrl(`/rooms/${encodeURIComponent(s.room)}/clear`), {
            method: 'POST', headers: ctx().getRequestHeaders(), body: '{}',
        });
        applied.clear();
    } catch (e) { console.error('[mp] clear failed', e); }
}

function wireCoreEvents() {
    const c = ctx();
    const E = c.eventTypes;
    c.eventSource.on(E.USER_MESSAGE_RENDERED, onLocalMessage);
    c.eventSource.on(E.CHARACTER_MESSAGE_RENDERED, onLocalMessage);
    c.eventSource.on(E.CHAT_CHANGED, () => applied.clear());
}

function buildPanel() {
    const s = settings();
    const html = `
    <div class="mp-ext">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>Multiplayer Group Chat</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label"><input id="mp_enabled" type="checkbox"> Enable multiplayer</label>
          <label>Role
            <select id="mp_role" class="text_pole">
              <option value="host">Host (runs the LLM)</option>
              <option value="guest">Guest (viewer)</option>
            </select>
          </label>
          <label>Room ID <input id="mp_room" class="text_pole" type="text"></label>
          <label>Your display name <input id="mp_name" class="text_pole" type="text"></label>
          <label>Relay base URL <input id="mp_base" class="text_pole" type="text" placeholder="blank = this server"></label>
          <label class="checkbox_label"><input id="mp_autotrigger" type="checkbox"> Host auto-triggers AI reply</label>
          <div class="flex-container mp-row">
            <div id="mp_connect" class="menu_button">Connect</div>
            <div id="mp_disconnect" class="menu_button">Disconnect</div>
            <div id="mp_clear" class="menu_button">Clear room</div>
          </div>
          <small>Status: <span id="mp_status">disconnected</span></small>
          <hr>
          <label>Say (multiplayer)</label>
          <textarea id="mp_input" class="text_pole mp-input" rows="2" placeholder="Type here to speak into the shared chat…"></textarea>
          <div id="mp_send" class="menu_button">Send to shared chat</div>
        </div>
      </div>
    </div>`;
    $('#extensions_settings').append(html);

    // Hydrate from settings.
    $('#mp_enabled').prop('checked', s.enabled);
    $('#mp_role').val(s.role);
    $('#mp_room').val(s.room);
    $('#mp_name').val(s.displayName);
    $('#mp_base').val(s.base);
    $('#mp_autotrigger').prop('checked', s.autoTrigger);

    // Bindings.
    $('#mp_enabled').on('change', function () {
        settings().enabled = this.checked; save();
        if (this.checked) connect(); else disconnect();
    });
    $('#mp_role').on('change', function () { settings().role = this.value; save(); });
    $('#mp_room').on('input', function () { settings().room = this.value.trim() || 'default'; save(); });
    $('#mp_name').on('input', function () { settings().displayName = this.value.trim() || 'Guest'; save(); });
    $('#mp_base').on('input', function () { settings().base = this.value.trim(); save(); });
    $('#mp_autotrigger').on('change', function () { settings().autoTrigger = this.checked; save(); });
    $('#mp_connect').on('click', connect);
    $('#mp_disconnect').on('click', disconnect);
    $('#mp_clear').on('click', clearRoom);
    $('#mp_send').on('click', sendFromPanel);
    $('#mp_input').on('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendFromPanel(); }
    });
}

// Self-run on ready (works whether or not the activate hook fires).
jQuery(async () => {
    if (window.__mp_inited) return;
    window.__mp_inited = true;
    try {
        settings();
        buildPanel();
        wireCoreEvents();
        if (settings().enabled) connect();
        console.log('[st-multiplayer] client extension loaded');
    } catch (e) {
        console.error('[st-multiplayer] init failed', e);
    }
});

export function init() { /* activate-hook no-op; real setup runs on jQuery ready */ }
