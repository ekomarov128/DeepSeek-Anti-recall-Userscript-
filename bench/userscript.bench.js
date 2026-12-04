import { test } from 'vitest';
import {
    loadUserscript, buildSSE, chunk, streamingResponse,
    buildHistory, cachedFrags, buildCtx,
} from './harness.js';

const SESS = '0f8e2c1a-1234-4abc-9def-0123456789ab';
const CHAT_URL = 'https://chat.deepseek.com/api/v0/chat/completion';
const HIST_URL = `https://chat.deepseek.com/api/v0/chat/history_messages?chat_session_id=${SESS}`;
const OUT_BODY = JSON.stringify({
    chat_session_id: SESS, parent_message_id: 999999, prompt: 'Tell me more about it.',
    ref_file_ids: [], thinking_enabled: true, search_enabled: false,
});

const normalChunks = chunk(buildSSE({ censored: false }));
const censoredChunks = chunk(buildSSE({ censored: true }));
const historyJson = JSON.stringify(buildHistory({ sessId: SESS }));

test('fetch SSE stream', async ({ bench }) => {
    let chunks = normalChunks;
    const env = loadUserscript({ fetchImpl: async () => streamingResponse(chunks) });
    const run = async () => {
        env.localStorage.clear();
        const r = await env.window.fetch(CHAT_URL, { method: 'POST', body: OUT_BODY });
        await r.text();
    };

    await bench('fetch, normal response', async () => {
        chunks = normalChunks;
        await run();
    }).run();

    await bench('fetch, censored response', async () => {
        chunks = censoredChunks;
        await run();
    }).run();
});

test('XHR SSE stream', async ({ bench }) => {
    const env = loadUserscript();
    // A page polls responseText on every progress event.
    const run = chunks => {
        env.localStorage.clear();
        const x = new env.XHR();
        x.open('POST', CHAT_URL);
        x.send(OUT_BODY);
        for (let i = 0; i < chunks.length; i++) {
            x.receive(chunks[i], i === chunks.length - 1);
            x.responseText;
        }
        return x.responseText;
    };

    await bench('XHR, normal response', () => { run(normalChunks); }).run();
    await bench('XHR, censored response', () => { run(censoredChunks); }).run();
});

test('history_messages patch', async ({ bench }) => {
    const env = loadUserscript({ fetchImpl: async () => new Response(historyJson, { status: 200 }) });
    for (let id = 10; id <= 200; id += 10)
        env.localStorage.setItem(`ds-ar-msg-${id}`, JSON.stringify(cachedFrags(id)));

    await bench('fetch, 200 messages, 20 censored', async () => {
        const r = await env.window.fetch(HIST_URL);
        await r.json();
    }).run();

    await bench('XHR, 200 messages, 20 censored', () => {
        const x = new env.XHR();
        x.open('GET', HIST_URL);
        x.send(null);
        x.receive(historyJson, true);
        x.responseText;
    }).run();
});

test('outgoing context re-injection', async ({ bench }) => {
    const env = loadUserscript();
    env.localStorage.setItem('ds-ar-reinject-enabled', '1');
    env.localStorage.setItem('ds-ar-think-enabled', '1');
    env.localStorage.setItem(`ds-ar-ctx-${SESS}`, JSON.stringify(buildCtx(20)));

    await bench('20 recalled exchanges', () => {
        const x = new env.XHR();
        x.open('POST', CHAT_URL);
        x.send(OUT_BODY);
        if (x.sent.length <= OUT_BODY.length) throw new Error('context was not injected');
    }).run();
});
