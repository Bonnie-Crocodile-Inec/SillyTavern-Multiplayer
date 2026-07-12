/*
 * SillyTavern-Multiplayer (client) v0.3
 * -------------------------------------
 * Two modes:
 *   - Server-side AI (recommended): the SERVER PLUGIN calls Horde. No browser
 *     needs to stay open. You push the character + Horde settings to the server
 *     once ("Push config to server"); after that everyone is just a viewer/typer
 *     and the always-on server answers. Nobody's laptop has to be awake.
 *   - Client host (legacy v0.2): one browser (Host) runs the LLM. Kept as a
 *     fallback; leave "Server-side AI" unchecked to use it.
 *
 * Everyone types in the normal chat box. VN mode + sprites survive because
 * injected messages emit ST's normal render events.
 */

const MODULE = 'multiplayer';
const PLUGIN = '/api/plugins/st-multiplayer';

const DEFAULTS = {
    enabled: false,
    base: '',
    room: 'default',
    displayName: '',
    role: 'guest',        // used only in legacy client-host mode
    autoTrigger: true,
    // v0.3 server-side AI:
    serverAI: true,
    hordeKey: '',
    model: '',
    contextSize: 4096,
    responseLength: 300,
};

let es = null;
const applied = new Set();
let hostBusy = false, pendingTrigger = false;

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
function relayUrl(path) { const base = (settings().base || '').replace(/\/$/, ''); return `${base}${PLUGIN}${path}`; }

async function broadcast(payload) {
    const s = settings();
    try { await fetch(relayUrl(`/rooms/${encodeURIComponent(s.room)}/message`), { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(payload) }); }
    catch (e) { console.error('[mp] broadcast failed', e); }
}

function makeMessage(name, mes, isUser) {
    return { name: name || 'Anon', is_user: !!isUser, is_system: false, send_date: new Date().toISOString(), mes: String(mes ?? ''), extra: { mp_remote: true } };
}

async function applyRemote(m) {
    if (!m || !m.id || applied.has(m.id)) return;
    applied.add(m.id);
    const c = ctx();
    const message = makeMessage(m.name, m.mes, m.is_user);
    message.extra.mp_id = m.id;
    c.chat.push(message);
    const idx = c.chat.length - 1;
    c.addOneMessage(message);
    try {
        const ev = m.is_user ? c.eventTypes.USER_MESSAGE_RENDERED : c.eventTypes.CHARACTER_MESSAGE_RENDERED;
        await c.eventSource.emit(ev, idx);
    } catch (e) { /* */ }

    const s = settings();
    // In server-side AI mode, the plugin generates — clients never do.
    if (!s.serverAI && s.role === 'host') {
        try { await c.saveChat(); } catch (e) { /* */ }
        if (s.autoTrigger && m.is_user && m.origin !== 'host') queueTrigger();
    }
}

function queueTrigger() { if (hostBusy) { pendingTrigger = true; return; } triggerReply(); }
async function triggerReply() {
    const c = ctx();
    try { if (typeof c.executeSlashCommandsWithOptions === 'function') { await c.executeSlashCommandsWithOptions('/trigger'); return; } } catch (e) { /* */ }
    try { await c.generate(); } catch (e) { console.error('[mp] trigger failed', e); }
}

// User messages: broadcast from everyone (each a distinct entity).
async function onUserMessage(idx) {
    const s = settings();
    if (!s.enabled) return;
    const c = ctx();
    const msg = c.chat[idx];
    if (!msg || !msg.is_user) return;
    if (msg.extra?.mp_remote || msg.extra?.mp_sent) return;
    msg.extra = msg.extra || {}; msg.extra.mp_sent = true;
    const id = uuid(); applied.add(id);
    await broadcast({ id, name: msg.name, mes: msg.mes, is_user: true, origin: s.role });
}
// AI messages: only broadcast by the client host in legacy mode (server handles it in serverAI mode).
async function onCharMessage(idx) {
    const s = settings();
    if (!s.enabled || s.serverAI || s.role !== 'host') return;
    const c = ctx();
    const msg = c.chat[idx];
    if (!msg || msg.is_user) return;
    if (msg.extra?.mp_remote || msg.extra?.mp_sent) return;
    msg.extra = msg.extra || {}; msg.extra.mp_sent = true;
    const id = uuid(); applied.add(id);
    await broadcast({ id, name: msg.name, mes: msg.mes, is_user: false, origin: 'host' });
}

/* Interceptor: abort local generation for guests always, and for EVERYONE in
 * server-side AI mode (so no browser generates — the server does). */
globalThis.mpGenerateInterceptor = async function (chat, contextSize, abort, type) {
    try {
        const s = settings();
        if (s.enabled && type !== 'quiet' && (s.serverAI || s.role === 'guest')) abort(true);
    } catch (e) { /* */ }
};

/* Grab the active character's definition to push to the server. */
function activeCharacter() {
    const c = ctx();
    let ch = null;
    if (c.characterId != null && c.characters?.[c.characterId]) ch = c.characters[c.characterId];
    else if (c.groupId && Array.isArray(c.groups)) {
        const g = c.groups.find(x => x.id == c.groupId);
        const firstAvatar = g?.members?.[0];
        ch = (c.characters || []).find(x => x.avatar === firstAvatar) || (c.characters || [])[0] || null;
    } else ch = (c.characters || [])[0] || null;
    if (!ch) return null;
    const d = ch.data || {};
    return {
        name: ch.name,
        description: ch.description || d.description || '',
        personality: ch.personality || d.personality || '',
        scenario: ch.scenario || d.scenario || '',
        first_mes: ch.first_mes || d.first_mes || '',
        mes_example: ch.mes_example || d.mes_example || '',
        system_prompt: d.system_prompt || '',
        post_history: d.post_history_instructions || '',
    };
}

async function pushConfig() {
    const s = settings();
    const character = activeCharacter();
    if (!character) { status('no character selected — open a character/group first'); return; }
    try {
        const r = await fetch(relayUrl(`/rooms/${encodeURIComponent(s.room)}/config`), {
            method: 'POST', headers: ctx().getRequestHeaders(),
            body: JSON.stringify({
                hordeKey: s.hordeKey, model: s.model, contextSize: s.contextSize, responseLength: s.responseLength,
                autoAI: true, serverAI: s.serverAI, character,
            }),
        });
        const j = await r.json();
        status(j.ok ? `server configured -> ${j.character} (answers even if you close this)` : `config failed: ${j.error || '?'}`);
    } catch (e) { status('config push failed'); console.error(e); }
}

function connect() {
    disconnect();
    const s = settings();
    const url = relayUrl(`/rooms/${encodeURIComponent(s.room)}/stream`);
    try { es = new EventSource(url); } catch (e) { status('failed to open stream'); return; }
    es.addEventListener('open', () => status(s.serverAI ? 'connected (server-side AI)' : `connected as ${s.role}`));
    es.addEventListener('error', () => status('error / reconnecting…'));
    es.addEventListener('message', (e) => { try { applyRemote(JSON.parse(e.data)); } catch (err) { /* */ } });
    es.addEventListener('backlog', (e) => { try { for (const m of JSON.parse(e.data)) applied.add(m.id); } catch (err) { /* */ } });
    es.addEventListener('clear', () => { applied.clear(); status('room cleared'); });
    status('connecting…');
}
function disconnect() { if (es) { es.close(); es = null; } status('disconnected'); }
async function clearRoom() {
    const s = settings();
    try { await fetch(relayUrl(`/rooms/${encodeURIComponent(s.room)}/clear`), { method: 'POST', headers: ctx().getRequestHeaders(), body: '{}' }); applied.clear(); }
    catch (e) { console.error(e); }
}

function wireCoreEvents() {
    const c = ctx(); const E = c.eventTypes;
    c.eventSource.on(E.USER_MESSAGE_RENDERED, onUserMessage);
    c.eventSource.on(E.CHARACTER_MESSAGE_RENDERED, onCharMessage);
    c.eventSource.on(E.GENERATION_STARTED, () => { hostBusy = true; });
    c.eventSource.on(E.GENERATION_ENDED, () => { hostBusy = false; if (pendingTrigger) { pendingTrigger = false; triggerReply(); } });
    c.eventSource.on(E.CHAT_CHANGED, () => applied.clear());
}

function buildPanel() {
    const s = settings();
    const html = `
    <div class="mp-ext">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header"><b>Multiplayer Group Chat</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
        <div class="inline-drawer-content">
          <label class="checkbox_label"><input id="mp_enabled" type="checkbox"> Enable multiplayer</label>
          <label class="checkbox_label"><input id="mp_serverai" type="checkbox"> Server-side AI (headless — no browser host needed)</label>
          <label>Room ID <input id="mp_room" class="text_pole" type="text"></label>
          <label>Your display name <input id="mp_name" class="text_pole" type="text"></label>
          <label>Relay base URL <input id="mp_base" class="text_pole" type="text" placeholder="blank = this server"></label>
          <hr>
          <small class="mp-serveronly">Server-side AI settings — fill once, then "Push config to server":</small>
          <label class="mp-serveronly">Horde API key <input id="mp_hordekey" class="text_pole" type="password" placeholder="0000000000 = anonymous"></label>
          <label class="mp-serveronly">Model <input id="mp_model" class="text_pole" type="text" placeholder="e.g. koboldcpp/Llama-3-Lumimaid-8B-v0.1"></label>
          <label class="mp-serveronly">Context <input id="mp_ctx" class="text_pole" type="number"></label>
          <label class="mp-serveronly">Response tokens <input id="mp_resp" class="text_pole" type="number"></label>
          <div class="flex-container mp-row mp-serveronly"><div id="mp_pushcfg" class="menu_button">Push config to server</div></div>
          <hr>
          <label class="mp-legacyonly">Role
            <select id="mp_role" class="text_pole"><option value="host">Host (runs the LLM)</option><option value="guest">Guest</option></select>
          </label>
          <label class="checkbox_label mp-legacyonly"><input id="mp_autotrigger" type="checkbox"> Host auto-triggers AI reply</label>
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
    $('#mp_serverai').prop('checked', s.serverAI);
    $('#mp_room').val(s.room);
    $('#mp_name').val(s.displayName);
    $('#mp_base').val(s.base);
    $('#mp_hordekey').val(s.hordeKey);
    $('#mp_model').val(s.model);
    $('#mp_ctx').val(s.contextSize);
    $('#mp_resp').val(s.responseLength);
    $('#mp_role').val(s.role);
    $('#mp_autotrigger').prop('checked', s.autoTrigger);

    function toggleMode() {
        const server = $('#mp_serverai').is(':checked');
        $('.mp-serveronly').toggle(server);
        $('.mp-legacyonly').toggle(!server);
    }
    toggleMode();

    $('#mp_enabled').on('change', function () { settings().enabled = this.checked; save(); this.checked ? connect() : disconnect(); });
    $('#mp_serverai').on('change', function () { settings().serverAI = this.checked; save(); toggleMode(); });
    $('#mp_room').on('input', function () { settings().room = this.value.trim() || 'default'; save(); });
    $('#mp_name').on('input', function () { settings().displayName = this.value.trim() || 'Guest'; save(); });
    $('#mp_base').on('input', function () { settings().base = this.value.trim(); save(); });
    $('#mp_hordekey').on('input', function () { settings().hordeKey = this.value.trim(); save(); });
    $('#mp_model').on('input', function () { settings().model = this.value.trim(); save(); });
    $('#mp_ctx').on('input', function () { settings().contextSize = Number(this.value) || 4096; save(); });
    $('#mp_resp').on('input', function () { settings().responseLength = Number(this.value) || 300; save(); });
    $('#mp_role').on('change', function () { settings().role = this.value; save(); });
    $('#mp_autotrigger').on('change', function () { settings().autoTrigger = this.checked; save(); });
    $('#mp_pushcfg').on('click', pushConfig);
    $('#mp_connect').on('click', connect);
    $('#mp_disconnect').on('click', disconnect);
    $('#mp_clear').on('click', clearRoom);
}

jQuery(async () => {
    if (window.__mp_inited) return;
    window.__mp_inited = true;
    try {
        settings(); buildPanel(); wireCoreEvents();
        if (settings().enabled) connect();
        console.log('[st-multiplayer] client v0.3 loaded');
    } catch (e) { console.error('[st-multiplayer] init failed', e); }
});

export function init() { /* setup runs on jQuery ready; interceptor set at module load */ }
