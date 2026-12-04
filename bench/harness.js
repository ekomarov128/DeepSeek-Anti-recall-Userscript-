// Loads the unmodified userscript into a minimal fake browser, so its fetch and
// XMLHttpRequest hooks can be driven from Node (benchmarks and tests).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('../DeepSeek_Anti_recall.js', import.meta.url));
const SCRIPT_SRC = readFileSync(SCRIPT_PATH, 'utf8');

class FakeStorage {
    constructor() { this.map = new Map(); }
    get length() { return this.map.size; }
    key(i) { return [...this.map.keys()][i] ?? null; }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
    clear() { this.map.clear(); }
}

// The userscript captures the own prototype getters of `response` /
// `responseText` and redefines them, so each load needs a fresh class.
const makeXHR = () => class FakeXHR {
    constructor() { this._raw = ''; this.readyState = 0; this.responseType = ''; this.sent = null; }
    open() { this.readyState = 1; }
    send(body) { this.sent = body; }
    get responseText() { return this._raw; }
    get response() { return this._raw; }
    /** Test helper: simulate bytes arriving from the network. */
    receive(text, done = false) { this._raw += text; this.readyState = done ? 4 : 3; }
};

const fakeDocument = {
    body: {},
    readyState: 'complete',
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: () => {},
    createElement: () => ({ style: {}, dataset: {}, classList: { contains: () => false } }),
};

const silentConsole = { log() {}, warn() {}, debug() {}, error() {}, info() {} };

/**
 * Evaluate the userscript once and return its hooked environment.
 * `fetchImpl(url, init)` plays the role of the network.
 */
export function loadUserscript({ fetchImpl = async () => new Response('') } = {}) {
    const XHR = makeXHR();
    const localStorage = new FakeStorage();
    const window = { localStorage, fetch: fetchImpl, XMLHttpRequest: XHR };

    const globals = {
        unsafeWindow: window,
        window,
        navigator: { language: 'en-US' },
        location: { pathname: '/' },
        document: fakeDocument,
        console: silentConsole,
        GM_registerMenuCommand: () => 0,
        GM_unregisterMenuCommand: () => {},
        // UI timers (banners, DOM polling) are not part of the data path.
        setTimeout: () => 0,
        setInterval: () => 0,
        clearInterval: () => {},
    };
    const names = Object.keys(globals);
    // eslint-disable-next-line no-new-func
    new Function(...names, SCRIPT_SRC)(...names.map(n => globals[n]));

    return { window, localStorage, XHR, api: window.__dsAR };
}

/* ─────────────── Fixtures ─────────────── */

const WORDS = ('The quick brown fox jumps over the lazy dog while the model streams ' +
    'a long and detailed answer, token by token, with some unicode: привет, 你好, ✓.').split(' ');

function tokens(n, seed) {
    const out = [];
    for (let i = 0; i < n; i++) out.push((i ? ' ' : '') + WORDS[(i * 7 + seed) % WORDS.length]);
    return out;
}

const data = obj => `data: ${JSON.stringify(obj)}\n`;

/**
 * Build a DeepSeek-style SSE response: a THINK fragment, then a RESPONSE
 * fragment, streamed as small JSON-patch events.
 */
export function buildSSE({ thinkTokens = 300, responseTokens = 1500, censored = false, msgId = 2 } = {}) {
    let s = 'event: ready\n';
    s += data({ request_message_id: msgId - 1, response_message_id: msgId });
    s += data({ v: { response: {
        message_id: msgId, parent_id: msgId - 1, status: 'WIP',
        fragments: [{ id: 1, type: 'THINK', content: '' }],
    } } });

    tokens(thinkTokens, 1).forEach((t, i) => {
        s += i % 2 ? data({ v: t }) : data({ p: 'response/fragments/-1/content', o: 'APPEND', v: t });
    });

    s += data({ p: 'response/fragments/-1/elapsed_secs', o: 'SET', v: 3.2 });
    s += data({ p: 'response/fragments', o: 'APPEND', v: [{ id: 2, type: 'RESPONSE', content: '' }] });

    tokens(responseTokens, 2).forEach((t, i) => {
        s += i % 4 ? data({ v: t }) : data({ p: 'response/fragments/-1/content', o: 'APPEND', v: t });
    });

    if (censored) {
        s += data({ p: 'response', o: 'BATCH', v: [
            { p: 'accumulated_token_usage', v: thinkTokens + responseTokens },
            { p: 'fragments', o: 'SET', v: [{ id: 3, type: 'TEMPLATE_RESPONSE',
                content: "Sorry, that's beyond my current scope. Let's talk about something else." }] },
            { p: 'status', v: 'CONTENT_FILTER' },
        ] });
    } else {
        s += data({ p: 'response', o: 'BATCH', v: [
            { p: 'accumulated_token_usage', v: thinkTokens + responseTokens },
            { p: 'quasi_status', v: 'FINISHED' },
        ] });
        s += data({ p: 'response/status', o: 'SET', v: 'FINISHED' });
    }
    s += 'event: close\ndata: {"click_behavior":"none"}\n\n';
    return s;
}

/** Split a string into fixed-size network chunks (cuts across lines). */
export function chunk(str, size = 256) {
    const out = [];
    for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
    return out;
}

/** A fetch Response whose body streams the given string chunks. */
export function streamingResponse(chunks) {
    const enc = new TextEncoder();
    const bytes = chunks.map(c => enc.encode(c));
    return new Response(new ReadableStream({
        start(ctrl) { for (const b of bytes) ctrl.enqueue(b); ctrl.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** history_messages payload with `censoredEvery`-th assistant message censored. */
export function buildHistory({ sessId, messages = 200, censoredEvery = 10 } = {}) {
    const chat_messages = [];
    for (let i = 1; i <= messages; i++) {
        const user = i % 2 === 1;
        const censored = !user && i % censoredEvery === 0;
        chat_messages.push({
            message_id: i,
            parent_id: i - 1 || null,
            role: user ? 'USER' : 'ASSISTANT',
            status: censored ? 'CONTENT_FILTER' : 'FINISHED',
            fragments: censored ? [] : [{ id: 1, type: user ? 'REQUEST' : 'RESPONSE',
                content: tokens(user ? 30 : 200, i).join('') }],
        });
    }
    return { code: 0, data: { biz_code: 0, biz_data: {
        chat_session: { id: sessId, title: 'bench' }, chat_messages,
    } } };
}

/** Cached fragments as the userscript stores them after a censored reply. */
export function cachedFrags(seed) {
    return [
        { id: 1, type: 'THINK', content: tokens(150, seed).join('') },
        { id: 2, type: 'RESPONSE', content: tokens(600, seed + 1).join('') },
    ];
}

/** Shadow-context exchanges, as stored in `ds-ar-ctx-<session>`. */
export function buildCtx(n) {
    const ctx = [];
    for (let i = 0; i < n; i++) {
        ctx.push({
            pid: 1000 + i, mid: 2000 + i,
            u: tokens(40, i).join(''),
            a: tokens(500, i + 1).join(''),
            think: tokens(200, i + 2).join(''),
            ts: 1_700_000_000_000 + i,
        });
    }
    return ctx;
}
