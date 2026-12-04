// Checks that the benchmark harness really exercises the userscript paths.
import { test, expect } from 'vitest';
import {
    loadUserscript, buildSSE, chunk, streamingResponse, buildHistory, cachedFrags, buildCtx,
} from './harness.js';

const SESS = 'abc-123';
const CHAT_URL = 'https://chat.deepseek.com/api/v0/chat/completion';
const BODY = JSON.stringify({ chat_session_id: SESS, parent_message_id: 1, prompt: 'hi' });

test('fetch: normal stream passes through unchanged', async () => {
    const sse = buildSSE({ censored: false });
    const env = loadUserscript({ fetchImpl: async () => streamingResponse(chunk(sse)) });
    const r = await env.window.fetch(CHAT_URL, { method: 'POST', body: BODY });
    expect(await r.text()).toBe(sse);
    expect(env.api.list()).toEqual([]);
});

test('fetch: censored stream is saved and the censor event is replaced', async () => {
    const env = loadUserscript({
        fetchImpl: async () => streamingResponse(chunk(buildSSE({ censored: true, msgId: 42 }))),
    });
    const r = await env.window.fetch(CHAT_URL, { method: 'POST', body: BODY });
    const out = await r.text();
    expect(out).not.toContain('CONTENT_FILTER');
    expect(env.api.list()).toEqual(['42']);
    const frags = env.api.get('42');
    expect(frags.map(f => f.type)).toEqual(['THINK', 'RESPONSE']);
    expect(frags[1].content.length).toBeGreaterThan(1000);
    expect(env.api.ctx(SESS)).toHaveLength(1);
});

test('XHR: censored stream is saved and filtered', () => {
    const env = loadUserscript();
    const x = new env.XHR();
    x.open('POST', CHAT_URL);
    x.send(BODY);
    const chunks = chunk(buildSSE({ censored: true, msgId: 7 }));
    chunks.forEach((c, i) => { x.receive(c, i === chunks.length - 1); x.responseText; });
    expect(x.responseText).not.toContain('CONTENT_FILTER');
    expect(env.api.get('7').map(f => f.type)).toEqual(['THINK', 'RESPONSE']);
});

test('history: censored messages are restored from cache', async () => {
    const json = JSON.stringify(buildHistory({ sessId: SESS, messages: 40, censoredEvery: 10 }));
    const env = loadUserscript({ fetchImpl: async () => new Response(json) });
    env.localStorage.setItem('ds-ar-msg-10', JSON.stringify(cachedFrags(10)));
    const r = await env.window.fetch('https://chat.deepseek.com/api/v0/chat/history_messages?x=1');
    const msgs = (await r.json()).data.biz_data.chat_messages;
    expect(msgs.filter(m => m.status === 'CONTENT_FILTER')).toEqual([]);
    expect(msgs[9].fragments).toHaveLength(3);
    expect(msgs[19].fragments[0].type).toBe('TIP');
});

test('outgoing: shadow context is prepended to the prompt', () => {
    const env = loadUserscript();
    env.localStorage.setItem('ds-ar-reinject-enabled', '1');
    env.localStorage.setItem(`ds-ar-ctx-${SESS}`, JSON.stringify(buildCtx(3)));
    const x = new env.XHR();
    x.open('POST', CHAT_URL);
    x.send(BODY);
    const prompt = JSON.parse(x.sent).prompt;
    expect(prompt).toContain('<recalled_exchange index="3">');
    expect(prompt.endsWith('hi')).toBe(true);
});
