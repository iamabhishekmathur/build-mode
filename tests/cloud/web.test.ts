import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { Api, NamespaceDriver, Orchestrator } from '@stagecraft/cloud';
import { connect } from 'stagecraft';
import { freePort, REPO, until } from '../helpers.ts';

// Web app + local runtime (`stagecraft connect`). No root needed: no sandbox is created.
const TMP = join(REPO, 'tests/.tmp', `web-${Date.now().toString(36)}`);
const FAKE = join(REPO, 'tests/fixtures/fake-claude.mjs');
const ADMIN = 'platform-' + randomBytes(8).toString('hex');

let orch: Orchestrator;
let api: Api;
let base: string;
let repo: string;
let scPort: number;
let tokA: string;
let tokB: string;
let runner: Awaited<ReturnType<typeof connect>> | null = null;
let browser: Browser;

async function call(path: string, token: string, opts: { method?: string; body?: unknown } = {}) {
  const r = await fetch(base + path, { method: opts.method ?? 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
}

async function chat(sid: string, prompt: string, token = tokA) {
  const r = await fetch(`${base}/v1/sessions/${sid}/chat`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
  if (!r.ok) return { status: r.status, events: [] as any[], error: ((await r.json()) as any).error as string };
  const text = await r.text();
  return { status: r.status, events: text.trim().split('\n').map((l) => JSON.parse(l)), error: '' };
}

function appRepo(devPort: number, port: number) {
  const dir = join(TMP, 'app');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'local-fixture', private: true, type: 'module' }));
  writeFileSync(join(dir, 'server.mjs'), `import http from 'node:http';
http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<!doctype html><html><head><title>Local</title></head><body><h1>Local preview works</h1></body></html>'); }).listen(${devPort}, '127.0.0.1');`);
  writeFileSync(join(dir, 'stagecraft.config.mjs'), `export default { devCommand: 'node server.mjs', devUrl: 'http://127.0.0.1:${devPort}', port: ${port}, apiOrigins: ['/api'], handlers: {}, seed: {}, personas: { owner: { label: 'Owner' } }, defaultPersona: 'owner' };`);
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-qm', 'app');
  g('checkout', '-q', '-b', 'proto/empty-state');
  return dir;
}

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  orch = new Orchestrator({ dataDir: join(TMP, 'data'), masterKey: randomBytes(32).toString('base64'), driver: new NamespaceDriver(), platform: { nodeDir: '/', stagecraftDir: REPO }, previewDomain: 'preview.test', edgeSecret: 'e'.repeat(32), log: () => {} });
  api = new Api(orch, ADMIN);
  base = `http://localhost:${await api.listen(0)}`;
  tokA = (await call('/v1/tenants', ADMIN, { method: 'POST', body: { id: 'acme' } })).json.adminToken;
  tokB = (await call('/v1/tenants', ADMIN, { method: 'POST', body: { id: 'other' } })).json.adminToken;
  // Strict mode: no cloud sandboxes. The local runtime must still work.
  await call('/v1/policy', tokA, { method: 'PUT', body: { cloud: false } });
  scPort = await freePort();
  repo = appRepo(await freePort(), scPort);
  process.env.STAGECRAFT_CONNECT_QUIET = '1';
});

afterAll(async () => {
  await runner?.close();
  await browser?.close();
  await api?.close();
});

describe('local runtime: stagecraft connect + web app (FR-205, web shell)', () => {
  let sid = '';

  it('connects: starts stagecraft dev here and registers a local session, even in strict mode', async () => {
    runner = await connect(repo, { api: base, token: tokA, port: scPort, name: 'test-laptop', agentCommand: ['node', FAKE], log: () => {} });
    sid = runner.session()!;
    expect(sid).toMatch(/^l/);
    const list = (await call('/v1/sessions', tokA)).json;
    const s = list.find((x: any) => x.id === sid);
    expect(s).toMatchObject({ runtime: 'local', status: 'running', runnerName: 'test-laptop', branch: 'proto/empty-state', previewUrl: `http://localhost:${scPort}` });
    expect(s.dir).toBeUndefined();
    // The preview is served on this machine.
    expect(await (await fetch(`http://127.0.0.1:${scPort}/`)).text()).toContain('Local preview works');
    expect((await call('/v1/me', tokA)).json).toMatchObject({ tenant: 'acme', cloud: false });
  });

  it('rejects a runner with a bad token', async () => {
    await expect(connect(repo, { api: base, token: 'sct_acme_nope', port: scPort, noDev: true, agentCommand: ['node', FAKE], log: () => {} })).rejects.toThrow();
  });

  it('chat: the prompt runs the agent in the local repo and streams events back', async () => {
    const r = await chat(sid, 'add an empty state');
    expect(r.status).toBe(200);
    const types = r.events.map((e) => e.type);
    expect(types[0]).toBe('start');
    expect(types).toEqual(expect.arrayContaining(['text', 'tool', 'result', 'end']));
    const text = r.events.find((e) => e.type === 'text').text;
    expect(text).toContain('Got: add an empty state');
    expect(text).toContain('resume=none');
    expect(text).toContain('mcp=yes');
    // On a builder machine the agent may only edit files and use Stagecraft tools.
    expect(text).toContain('perm=acceptEdits');
    expect(readFileSync(join(repo, 'NOTE.md'), 'utf8')).toContain('add an empty state');
    expect(r.events.find((e) => e.type === 'tool')).toMatchObject({ name: 'Write', summary: 'NOTE.md' });
  });

  it('chat: the next prompt continues the same agent conversation', async () => {
    const first = (await call(`/v1/sessions/${sid}/chat`, tokA)).json.turns[0];
    const agentSession = first.events.find((e: any) => e.type === 'result').agentSession;
    const r = await chat(sid, 'now make it friendlier');
    expect(r.events.find((e) => e.type === 'text').text).toContain(`resume=${agentSession}`);
    const h = (await call(`/v1/sessions/${sid}/chat`, tokA)).json;
    expect(h.turns.map((t: any) => t.status)).toEqual(['done', 'done']);
  });

  it('a failing agent reports the error; one run at a time; stop works', async () => {
    const f = await chat(sid, 'FAIL please');
    expect(f.events.find((e) => e.type === 'error').message).toContain('failing on purpose');
    const slow = fetch(`${base}/v1/sessions/${sid}/chat`, { method: 'POST', headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'SLOW' }) }).then((r) => r.text());
    await until(async () => (await call(`/v1/sessions/${sid}/chat`, tokA)).json.busy, 5000);
    expect((await chat(sid, 'second')).status).toBe(409);
    expect((await call(`/v1/sessions/${sid}/chat/stop`, tokA, { method: 'POST' })).json.stopped).toBe(true);
    expect(await slow).toContain('"type":"end"');
    const h = (await call(`/v1/sessions/${sid}/chat`, tokA)).json;
    expect(h.busy).toBeNull();
    expect(h.turns.at(-1).status).toBe('stopped');
    expect(h.turns.at(-1).events.some((e: any) => e.type === 'error')).toBe(false);
  });

  it('other tenants cannot see or drive the session', async () => {
    expect((await call(`/v1/sessions/${sid}/chat`, tokB)).status).toBe(404);
    expect((await chat(sid, 'hi', tokB)).status).toBe(404);
    expect((await call('/v1/sessions', tokB)).json).toEqual([]);
  });

  it('web app: cookie sign-in, CSRF header on writes, strict CSP', async () => {
    const page = await fetch(base + '/');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const bad = await fetch(base + '/v1/login', { method: 'POST', body: JSON.stringify({ token: 'sct_acme_x' }) });
    expect(bad.status).toBe(401);
    const ok = await fetch(base + '/v1/login', { method: 'POST', body: JSON.stringify({ token: tokA }) });
    const set = ok.headers.get('set-cookie')!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    const cookie = set.split(';')[0]!;
    expect((await fetch(base + '/v1/me', { headers: { cookie } })).status).toBe(200);
    // A cross-site form post carries the cookie but cannot add the custom header.
    expect((await fetch(`${base}/v1/sessions/${sid}/chat/stop`, { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect((await fetch(`${base}/v1/sessions/${sid}/chat/stop`, { method: 'POST', headers: { cookie, 'x-stagecraft-csrf': '1' } })).status).toBe(200);
    // Platform tokens cannot sign in to the web app.
    expect((await fetch(base + '/v1/login', { method: 'POST', body: JSON.stringify({ token: ADMIN }) })).status).toBe(403);
    for (const path of ['/app/..%2f..%2fpackage.json', '/app/%2e%2e/%2e%2e/package.json', '/app/../../package.json']) {
      const r = await fetch(base + path);
      expect(r.status).not.toBe(200);
      expect(await r.text()).not.toContain('"workspaces"');
    }
  });

  it('web app E2E: sign in, open the prototype, chat, see the preview', async () => {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/');
    await page.getByLabel('Access token').fill(tokA);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: /local-fixture|app · proto\/empty-state/ }).first().click();
    await expect.poll(() => page.locator('#s-meta').textContent()).toContain('Local · test-laptop · Running');
    // Earlier turns are listed.
    await expect.poll(() => page.locator('.turn').count()).toBeGreaterThanOrEqual(4);
    await page.getByLabel('Message the agent').fill('add a banner from the web');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => page.locator('.turn').last().textContent(), { timeout: 15000 }).toContain('Got: add a banner from the web');
    await expect.poll(() => page.locator('.turn').last().locator('.foot').textContent()).toContain('Done');
    const frame = page.frameLocator('#frame');
    await expect.poll(() => frame.locator('h1').textContent(), { timeout: 15000 }).toBe('Local preview works');
    await page.screenshot({ path: join(TMP, 'web-shell.png') });
    // Phone width toggles the frame.
    await page.getByRole('button', { name: 'Phone' }).click();
    expect(await page.locator('#frame').evaluate((f) => (f as HTMLIFrameElement).getBoundingClientRect().width)).toBe(390);
    expect(errors).toEqual([]);
  });

  it('runner goes away → session offline, chat refused; reconnect re-attaches the same session', async () => {
    await runner!.close();
    runner = null;
    await until(async () => (await call('/v1/sessions', tokA)).json.find((x: any) => x.id === sid)?.status === 'offline', 5000);
    expect((await chat(sid, 'hello?')).status).toBe(409);
    runner = await connect(repo, { api: base, token: tokA, port: scPort, agentCommand: ['node', FAKE], log: () => {} });
    expect(runner.session()).toBe(sid);
    expect(existsSync(join(repo, '.stagecraft-cache/runner.json'))).toBe(true);
    expect((await chat(sid, 'back again')).events.some((e) => e.type === 'result' && e.ok)).toBe(true);
  });
});

describe('single-host preview edge (one public origin, e.g. a Vercel Sandbox port)', () => {
  it('picks the session from the sign-in link or ?__edge_sid=, then from a partitioned cookie', async () => {
    const { Edge, signToken } = await import('@stagecraft/cloud');
    const o2 = new Orchestrator({ dataDir: join(TMP, 'data-sh'), masterKey: randomBytes(32).toString('base64'), driver: new NamespaceDriver(), platform: { nodeDir: '/', stagecraftDir: REPO }, previewDomain: 'p.example', previewOrigin: 'https://p.example', edgeSecret: 's'.repeat(32), log: () => {} });
    o2.store.sessions.sabcd1234 = { id: 'sabcd1234', tenant: 't', workspace: 'w', branch: 'b', status: 'running', dir: '/x', runtime: 'cloud' };
    expect(o2.previewUrl(o2.store.sessions.sabcd1234!)).toBe('https://p.example/?__edge_sid=sabcd1234');
    expect(o2.ownerLoginUrl(o2.store.sessions.sabcd1234!)).toMatch(/^https:\/\/p\.example\/__edge\/login\?t=/);
    const e = new Edge(o2, { previewDomain: 'p.example', edgeSecret: 's'.repeat(32), secureCookies: true, singleHost: true, appOrigin: 'https://app.example' });
    const port = await e.listen(0, '127.0.0.1');
    const u = `http://127.0.0.1:${port}`;
    const r1 = await fetch(`${u}/orders?__edge_sid=sabcd1234&x=1`, { redirect: 'manual' });
    expect(r1.status).toBe(303);
    expect(r1.headers.get('location')).toBe('/orders?x=1');
    expect(r1.headers.get('set-cookie')).toMatch(/sc_edge_active=sabcd1234;.*SameSite=None; Secure; Partitioned/);
    const t = signToken('s'.repeat(32), { sid: 'sabcd1234', role: 'owner', login: true }, 60);
    const r2 = await fetch(`${u}/__edge/login?t=${encodeURIComponent(t)}`, { redirect: 'manual' });
    expect(r2.status).toBe(303);
    expect(r2.headers.getSetCookie().map((c) => c.split('=')[0])).toEqual(['sc_edge_sabcd1234', 'sc_edge_active']);
    // No cookie and no parameter: no session.
    expect((await fetch(u + '/')).status).toBe(404);
    // With the cookie: routed to the session (its sandbox is not running here → 503).
    expect((await fetch(u + '/', { headers: { cookie: 'sc_edge_active=sabcd1234' } })).status).toBe(503);
    expect((await fetch(u + '/', { headers: { cookie: 'sc_edge_active=../../x' } })).status).toBe(404);
    await e.close();
  });
});
