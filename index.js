/*
 * SillyTavern-Multiplayer (client extension) v0.2
 * ------------------------------------------------
 * Two (or more) separate people, each on their own screen, each a distinct
 * entity, ALL typing in the normal ST chat box. VN mode + expression sprites
 * keep working because everything is injected into the real chat and the
 * standard render events are emitted, so ST's own machinery reacts.
 *
 * Roles:
 *   HOST  = the one whose ST actually runs the LLM. Types normally; its user
 *           and AI messages broadcast to everyone; it injects guests' lines
 *           and drives the AI reply.
 *   GUEST = a real, separate person. Types in the SAME main box. Their local
 *           generation is intercepted+aborted (so no double-generation); the
 *           text is relayed to the host, who generates, and the reply comes
 *           back over the relay.
 *
 * Recommended deployment: run ST with multi-user accounts (enableUserAccounts:
 * true) so host and guest have separate chat files and never clobber each
 * other. See README.
 */

const MODULE = 'multiplayer';
const PLUGIN = '/api/plugins/st-multiplayer';

const DEFAULTS = {
    enabled: false,
    base: '',            // relay base URL; '' = same origin
    room: 'default',
    displayName: '',
    role: 'guest',       // 'host' | 'guest'
    autoTrigger: true,   // host only
};

let es = null;
const applied = new Set();     // message ids already rendered (dedupe)
let hostBusy = false;          // host is mid-generation
let pendingTrigger = false;    // a guest message arrived while busy

function ctx() { return SillyTavern.getContext(); }
function uuid() { return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`); }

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
            method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(payload),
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

/* ---------- inject a message received over the relay ---------- */
async function applyRemote(m) {
    if (!m || !m.id || applied.has(m.id)) return;
    applied.add(m.id);
    const c = ctx();
    const message = makeMessage(m.name, m.mes, m.is_user);
    message.extra.mp_id = m.id;
    c.chat.push(message);
    const idx = c.chat.length - 1;
    c.addOneMessage(message);

    // Emit the standard render event so ST reacts naturally — crucially this
    // is what lets the Character Expressions extension re-classify and swap
    // the VN sprite on every client.
    try {
        const ev = m.is_user ? c.eventTypes.USER_MESSAGE_RENDERED : c.eventTypes.CHARACTER_MESSAGE_RENDERED;
        await c.eventSource.emit(ev, idx);
    } catch (e) { /* noop */ }

    const s = settings();
    if (s.role === 'host') {
        try { await c.saveChat(); } catch (e) { /* noop */ }
        // A human message from someone else -> the host drives the AI reply.
        if (s.autoTrigger && m.is_user && m.origin !== 'host') queueTrigger();
    }
}

/* ---------- host: trigger an AI reply (queued so we never stack) ---------- */
function queueTrigger() {
    if (hostBusy) { pendingTrigger = true; return; }
    triggerReply();
}
async function triggerReply() {
    const c = ctx();
    try {
        if (typeof c.executeSlashCommandsWithOptions === 'function') {
            await c.executeSlashCommandsWithOptions('/trigger');
            return;
        }
    } catch (e) { /* fall through */ }
    try { await c.generate(); } catch (e) { console.error('[mp] trigger failed', e); }
}

/* ---------- broadcast locally-produced messages ---------- */
// User messages: broadcast from BOTH roles (each person is a distinct entity).
async function onUserMessage(idx) {
    const s = settings();
    if (!s.enabled) return;
    const c = ctx();
    const msg = c.chat[idx];
    if (!msg || !msg.is_user) return;
    if (msg.extra?.mp_remote || msg.extra?.mp_sent) return;
    msg.extra = msg.extra || {};
    msg.extra.mp_sent = true;
    const id = uuid();
    applied.add(id);
    await broadcast({ id, name: msg.name, mes: msg.mes, is_user: true, origin: s.role });
}
// AI messages: only the host actually produces these.
async function onCharMessage(idx) {
    const s = settings();
    if (!s.enabled || s.role !== 'host') return;
    const c = ctx();
    const msg = c.chat[idx];
    if (!msg || msg.is_user) return;
    if (msg.extra?.mp_remote || msg.extra?.mp_sent) return;
    msg.extra = msg.extra || {};
    msg.extra.mp_sent = true;
    const id = uuid();
    applied.add(id);
    await broadcast({ id, name: msg.name, mes: msg.mes, is_user: false, origin: 'host' });
}

/* ---------- the generate interceptor (declared in manifest) ----------
 * Runs before every generation. On a GUEST, we abort user-facing generation
 * so their box relays to the host instead of firing their own model. 'quiet'
 * generations (e.g. expression classification) are allowed through so sprites
 * still work. Exposed on globalThis because that's where ST looks it up.
 */
globalThis.mpGenerateInterceptor = async function (chat, contextSize, abort, type) {
    try {
        const s = settings();
        if (s.enabled && s.role === 'guest' && type !== 'quiet') {
            abort(true); // cancel cleanly; the message is already relayed via onUserMessage
        }
    } catch (e) { /* noop */ }
};

/* ---------- relay connection ---------- */
function connect() {
    disconnect();
    const s = settings();
    const url = relayUrl(`/rooms/${encodeURIComponent(s.room)}/stream`);
    try { es = new EventSource(url); }
    catch (e) { status('failed to open stream'); console.error('[mp]', e); return; }
    es.addEventListener('open', () => status(`connected as ${s.role}`));
    es.addEventListener('error', () => status('error / reconnecting…'));
    es.addEventListener('message', (e) => { try { applyRemote(JSON.parse(e.data)); } catch (err) { /* noop */ } });
    es.addEventListener('backlog', (e) => { try { for (const m of JSON.parse(e.data)) applied.add(m.id); } catch (err) { /* noop */ } });
    es.addEventListener('clear', () => { applied.clear(); status('room cleared'); });
    status('connecting…');
}
function disconnect() { if (es) { es.close(); es = null; } status('disconnected'); }
async function clearRoom() {
    const s = settings();
    try {
        await fetch(relayUrl(`/rooms/${encodeURIComponent(s.room)}/clear`), { method: 'POST', headers: ctx().getRequestHeaders(), body: '{}' });
        applied.clear();
    } catch (e) { console.error('[mp] clear failed', e); }
}

/* ---------- wire ST events ---------- */
function wireCoreEvents() {
    const c = ctx();
    const E = c.eventTypes;
    c.eventSource.on(E.USER_MESSAGE_RENDERED, onUserMessage);
    c.eventSource.on(E.CHARACTER_MESSAGE_RENDERED, onCharMessage);
    c.eventSource.on(E.GENERATION_STARTED, () => { hostBusy = true; });
    c.eventSource.on(E.GENERATION_ENDED, () => {
        hostBusy = false;
        if (pendingTrigger) { pendingTrigger = false; triggerReply(); }
    });
    c.eventSource.on(E.CHAT_CHANGED, () => applied.clear());
}

/* ---------- settings panel ---------- */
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
          <small>Everyone types in the normal chat box. Set one person to Host.</small>
          <label class="checkbox_label"><input id="mp_enabled" type="checkbox"> Enable multiplayer</label>
          <label>Role
            <select id="mp_role" class="text_pole">
              <option value="host">Host (runs the LLM)</option>
              <option value="guest">Guest</option>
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
        </div>
      </div>
    </div>`;
    $('#extensions_settings').append(html);

    $('#mp_enabled').prop('checked', s.enabled);
    $('#mp_role').val(s.role);
    $('#mp_room').val(s.room);
    $('#mp_name').val(s.displayName);
    $('#mp_base').val(s.base);
    $('#mp_autotrigger').prop('checked', s.autoTrigger);

    $('#mp_enabled').on('change', function () { settings().enabled = this.checked; save(); this.checked ? connect() : disconnect(); });
    $('#mp_role').on('change', function () { settings().role = this.value; save(); });
    $('#mp_room').on('input', function () { settings().room = this.value.trim() || 'default'; save(); });
    $('#mp_name').on('input', function () { settings().displayName = this.value.trim() || 'Guest'; save(); });
    $('#mp_base').on('input', function () { settings().base = this.value.trim(); save(); });
    $('#mp_autotrigger').on('change', function () { settings().autoTrigger = this.checked; save(); });
    $('#mp_connect').on('click', connect);
    $('#mp_disconnect').on('click', disconnect);
    $('#mp_clear').on('click', clearRoom);
}

jQuery(async () => {
    if (window.__mp_inited) return;
    window.__mp_inited = true;
    try {
        settings();
        buildPanel();
        wireCoreEvents();
        if (settings().enabled) connect();
        console.log('[st-multiplayer] client extension v0.2 loaded');
    } catch (e) { console.error('[st-multiplayer] init failed', e); }
});

export function init() { /* setup runs on jQuery ready; interceptor is set at module load */ }
