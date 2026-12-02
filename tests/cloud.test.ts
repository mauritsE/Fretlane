import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cloudSyncPoints,
  cloudTabFields,
  needsCloudSync,
  cloudTabExtension,
  cloudTabMedia,
  cloudTabToSongInput,
  connectUrl,
  deviceLabel,
  isLoopbackHttpUrl,
  summarizeCloudTab,
  type CloudConfig,
  type CloudTabRow,
} from '../shared/cloud.ts';
import { FretlaneCloud } from '../server/cloud.ts';
import { CloudSync } from '../server/cloudSync.ts';
import { HttpError, Library } from '../server/library.ts';

const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const SP = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC';
const ASCII = ['e|--0--3--|', 'B|--1--0--|', 'G|--0--0--|', 'D|--2--0--|', 'A|--3--2--|', 'E|-----3--|'].join('\n');

function row(over: Partial<CloudTabRow> = {}): CloudTabRow {
  return {
    id: 'tab-1',
    title: 'Night Ride',
    artist: 'The Testers',
    file_path: 'user-1/abc.txt',
    format: 'txt',
    spotify_url: null,
    youtube_url: YT,
    sync_offset: 2.5,
    updated_at: '2026-10-01T00:00:00Z',
    ...over,
  };
}

describe('shared cloud helpers', () => {
  it('only lets sign-in tokens go to this computer', () => {
    expect(isLoopbackHttpUrl('http://127.0.0.1:5173/api/cloud/callback')).toBe(true);
    expect(isLoopbackHttpUrl('http://localhost:5173/api/cloud/callback')).toBe(true);
    expect(isLoopbackHttpUrl('http://[::1]:5173/x')).toBe(true);
    expect(isLoopbackHttpUrl('https://evil.example/api/cloud/callback')).toBe(false);
    expect(isLoopbackHttpUrl('http://localhost.evil.example/')).toBe(false);
    expect(isLoopbackHttpUrl('http://user:pw@localhost/')).toBe(false);
    expect(isLoopbackHttpUrl('/api/cloud/callback')).toBe(false);
  });

  it('builds the website connect URL', () => {
    const url = new URL(connectUrl('https://site.example', 'http://localhost:5173/api/cloud/callback', 's t'));
    expect(url.origin + url.pathname).toBe('https://site.example/connect');
    expect(url.searchParams.get('return')).toBe('http://localhost:5173/api/cloud/callback');
    expect(url.searchParams.get('state')).toBe('s t');
    expect(url.searchParams.has('device')).toBe(false);
    const named = new URL(connectUrl('https://site.example', 'http://localhost:5173/api/cloud/callback', 's', 'Fretlane 0.4.0 · macOS · Studio-Mac'));
    expect(named.searchParams.get('device')).toBe('Fretlane 0.4.0 · macOS · Studio-Mac');
  });

  it('describes this app for the approval page and the sign-in log', () => {
    expect(deviceLabel('Fretlane', '0.4.0', 'darwin', 'Studio-Mac.local')).toBe('Fretlane 0.4.0 · macOS · Studio-Mac');
    expect(deviceLabel('Fretlane', undefined, 'win32', 'DESKTOP-1<script>')).toBe('Fretlane · Windows · DESKTOP-1script');
    expect(deviceLabel('Fretlane', '0.4.0', 'freebsd', '')).toBe('Fretlane 0.4.0 · freebsd');
    expect(deviceLabel('Fretlane', '0.4.0', 'linux', 'x'.repeat(200)).length).toBe(80);
  });

  it('finds the file extension', () => {
    expect(cloudTabExtension({ format: 'GP5', file_path: 'u/x.bin' })).toBe('gp5');
    expect(cloudTabExtension({ format: null, file_path: 'u/x.musicxml' })).toBe('musicxml');
    expect(cloudTabExtension({ format: '', file_path: 'u/x' })).toBe('txt');
  });

  it('picks one recording, preferring YouTube, and ignores broken links', () => {
    expect(cloudTabMedia({ youtube_url: YT, spotify_url: SP })).toBe(YT);
    expect(cloudTabMedia({ youtube_url: null, spotify_url: SP })).toBe(SP);
    expect(cloudTabMedia({ youtube_url: 'https://youtube.com/', spotify_url: SP })).toBe(SP);
    expect(cloudTabMedia({ youtube_url: null, spotify_url: null })).toBe('');
  });

  it('turns a positive offset into a pin on bar 1', () => {
    expect(cloudSyncPoints({ sync_offset: 2.5 }, YT)).toEqual([{ bar: 0, time: 2.5 }]);
    expect(cloudSyncPoints({ sync_offset: 0 }, YT)).toEqual([]);
    expect(cloudSyncPoints({ sync_offset: -1 }, YT)).toEqual([]);
    expect(cloudSyncPoints({ sync_offset: 3 }, '')).toEqual([]);
  });

  it('summarizes and converts a row', () => {
    expect(summarizeCloudTab(row({ artist: null, youtube_url: null, spotify_url: SP }), 'song-1')).toEqual({
      id: 'tab-1',
      title: 'Night Ride',
      artist: '',
      format: 'txt',
      media: 'spotify',
      songId: 'song-1',
    });
    const input = cloudTabToSongInput(row({ title: 'A/B: "C"' }), new TextEncoder().encode('hi'));
    expect(input.tabFile).toEqual({ name: 'A B C.txt', dataBase64: 'aGk=' });
    expect(input).toMatchObject({ media: YT, cloudId: 'tab-1', syncPoints: [{ bar: 0, time: 2.5 }], tags: ['cloud'] });
  });
});

/** A stand-in for the Supabase auth, PostgREST and storage endpoints the website uses. */
class FakeSupabase {
  calls: string[] = [];
  refreshTokens = new Set<string>();
  accessTokens = new Set<string>();
  n = 0;
  rows: CloudTabRow[] = [row(), row({ id: 'tab-2', title: 'Second', file_path: 'user-1/def.gp5', format: 'gp5', youtube_url: null })];
  files: Record<string, Uint8Array> = { 'user-1/abc.txt': new TextEncoder().encode(ASCII) };
  /** The signed-in user's newest Stripe subscription row and Ko-fi membership end. */
  subscription: { status: string; current_period_end: string | null } | null = null;
  kofiEnd: string | null = null;
  /** Simulates no network: every request fails like fetch does offline. */
  offline = false;
  /** Row-level security lets the user write tabs (they have the plan). */
  canWrite = true;

  private issue(): Response {
    const access = `access-${++this.n}`;
    const refresh = `refresh-${this.n}`;
    this.accessTokens.add(access);
    this.refreshTokens.add(refresh);
    return Response.json({ access_token: access, refresh_token: refresh, expires_in: 3600, user: { email: 'me@example.com', id: 'user-1' } });
  }

  /** The storage and PostgREST writes the app makes when it backs a song up. */
  private write(url: URL, init: RequestInit | undefined): Response | null {
    const method = init?.method ?? 'GET';
    const denied = () => Response.json({ statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' }, { status: 400 });
    const file = url.pathname.match(/^\/storage\/v1\/object\/tabs\/(.+)$/);
    if (file && method === 'POST') {
      if (!this.canWrite) return denied();
      const key = decodeURIComponent(file[1]);
      if (key.split('/')[0] !== 'user-1' || this.files[key]) return denied();
      this.files[key] = new Uint8Array(init!.body as Uint8Array);
      return Response.json({ Key: `tabs/${key}` });
    }
    if (file && method === 'DELETE') {
      delete this.files[decodeURIComponent(file[1])];
      return Response.json([{}]);
    }
    if (url.pathname === '/rest/v1/tabs' && (method === 'POST' || method === 'PATCH')) {
      const body = JSON.parse(String(init!.body)) as Partial<CloudTabRow>;
      if (method === 'POST') {
        if (!this.canWrite) return Response.json({ code: '42501', message: 'new row violates row-level security policy for table "tabs"' }, { status: 403 });
        const created = { ...row({ id: `new-${this.rows.length + 1}`, sync_offset: null }), ...body };
        this.rows.push(created);
        return Response.json([{ id: created.id }], { status: 201 });
      }
      const id = url.searchParams.get('id')?.replace(/^eq\./, '');
      const hits = this.rows.filter((r) => r.id === id);
      for (const r of hits) Object.assign(r, body);
      return Response.json(hits.map((r) => ({ id: r.id })));
    }
    return null;
  }

  /** Whether the website keeps a sign-in log (/api/public/app/connection); an older one answers 404. */
  signInLog = false;
  reports: { method: string; state?: string; device?: string }[] = [];

  assistantUsage: unknown = null; // the month's usage, 'no-plan', or null for an older website
  /** The website's answer to a riff request: NDJSON lines when the app asks for the stream, else JSON. */
  riffLines: string[] | null = null;
  riffAccept = '';

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    // The website's old address redirects to its own domain, as fretlane-sync-magic.lovable.app does.
    if (url.host === 'old.site.example' || url.host === 'insecure.site.example') {
      this.calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
      const to = url.host === 'old.site.example' ? `https://site.example${url.pathname}` : `http://site.example${url.pathname}`;
      return new Response(null, { status: 301, headers: { location: to } });
    }
    this.calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`);
    if (this.offline) throw new TypeError('fetch failed');
    if (headers.get('apikey') !== 'pk') return new Response('no apikey', { status: 401 });
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? (JSON.parse(init.body) as Record<string, string>) : {};
    if (url.pathname === '/auth/v1/verify') {
      return body.type === 'magiclink' && body.token_hash === 'good-hash' ? this.issue() : Response.json({ msg: 'Token has expired or is invalid' }, { status: 403 });
    }
    if (url.pathname === '/auth/v1/token') {
      // Rotation: a refresh token works once.
      if (!this.refreshTokens.delete(body.refresh_token)) return Response.json({ error_description: 'Invalid Refresh Token' }, { status: 400 });
      return this.issue();
    }
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    const token = headers.get('authorization')?.replace('Bearer ', '') ?? '';
    if (!this.accessTokens.has(token)) return Response.json({ message: 'JWT expired' }, { status: 401 });
    if (url.pathname === '/auth/v1/user') return Response.json({ id: 'user-1', email: 'me@example.com' });
    if (url.pathname === '/api/public/app/connection' && this.signInLog) {
      this.reports.push({ method: init?.method ?? 'GET', ...(body.state ? { state: body.state } : {}), ...(body.device ? { device: body.device } : {}) });
      return Response.json({ ok: true });
    }
    const written = this.write(url, init);
    if (written) return written;
    // The website's assistant route: the month's bars, 402 without a paid plan, or (null) a website
    // from before the plans (404).
    if (url.pathname === '/api/public/app/riff-assistant' && (init?.method ?? 'GET') === 'GET') {
      if (this.assistantUsage === 'no-plan') return Response.json({ error: 'The songwriting assistant comes with the Fretlane Cloud plan.' }, { status: 402 });
      return this.assistantUsage ? Response.json({ usage: this.assistantUsage }) : new Response('not found', { status: 404 });
    }
    if (url.pathname === '/api/public/app/riff-assistant' && init?.method === 'POST') {
      this.riffAccept = headers.get('accept') ?? '';
      if (!this.riffLines) return Response.json({ riff: { explanation: 'x', parts: [] }, usage: this.assistantUsage });
      // One chunk per line, split mid-line too, the way a network delivers them.
      const chunks = this.riffLines.flatMap((l) => [l.slice(0, 5), l.slice(5)]);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
          c.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } });
    }
    if (url.pathname === '/rest/v1/subscriptions') return Response.json(this.subscription ? [this.subscription] : []);
    if (url.pathname === '/rest/v1/rpc/my_kofi_membership' && init?.method === 'POST') return Response.json(this.kofiEnd);
    if (url.pathname === '/rest/v1/tabs') {
      const id = url.searchParams.get('id')?.replace(/^eq\./, '');
      return Response.json(id ? this.rows.filter((r) => r.id === id) : this.rows);
    }
    const file = url.pathname.match(/^\/storage\/v1\/object\/authenticated\/tabs\/(.+)$/);
    if (file) {
      const data = this.files[decodeURIComponent(file[1])];
      return data ? new Response(new Blob([data as Uint8Array<ArrayBuffer>])) : Response.json({ error: 'not_found' }, { status: 400 });
    }
    return new Response('not found', { status: 404 });
  };
}

const CONFIG: CloudConfig = { siteUrl: 'https://site.example', apiUrl: 'https://api.example', apiKey: 'pk' };
const CALLBACK = 'http://localhost:5173/api/cloud/callback';

let root: string;
let fake: FakeSupabase;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'fretlane-cloud-'));
  fake = new FakeSupabase();
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function cloud(): Promise<FretlaneCloud> {
  const c = new FretlaneCloud(root, CONFIG, fake.fetch);
  await c.init();
  return c;
}

async function signIn(c: FretlaneCloud): Promise<void> {
  const state = new URL(c.startLogin(CALLBACK).url).searchParams.get('state')!;
  await c.finishLogin(state, 'good-hash');
}

describe('FretlaneCloud', () => {
  it('refuses a callback that is not on this computer', async () => {
    const c = await cloud();
    expect(() => c.startLogin('https://evil.example/cb')).toThrow(HttpError);
  });

  it('signs in with a state it started and saves the session privately', async () => {
    const c = await cloud();
    expect(c.status().connected).toBe(false);
    await expect(c.finishLogin('made-up-state', 'good-hash')).rejects.toThrow(/expired or was not started/);
    await signIn(c);
    expect(c.status()).toEqual({ connected: true, email: 'me@example.com', siteUrl: 'https://site.example' });
    const file = path.join(root, 'cloud.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ refreshToken: 'refresh-1', email: 'me@example.com', userId: 'user-1' });
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('uses a state only once and rejects a bad token', async () => {
    const c = await cloud();
    const state = new URL(c.startLogin(CALLBACK).url).searchParams.get('state')!;
    await expect(c.finishLogin(state, 'bad-hash')).rejects.toThrow(/sign-in failed/);
    await expect(c.finishLogin(state, 'good-hash')).rejects.toThrow(/expired or was not started/);
    expect(c.status().connected).toBe(false);
  });

  it('lists and downloads tabs', async () => {
    const c = await cloud();
    await signIn(c);
    expect((await c.listTabs()).map((r) => r.id)).toEqual(['tab-1', 'tab-2']);
    const tab = await c.getTab('tab-1');
    expect(new TextDecoder().decode(await c.downloadTab(tab))).toBe(ASCII);
    await expect(c.getTab('nope')).rejects.toThrow(/not in your Fretlane Cloud library/);
  });

  it('stays signed in across restarts, rotating the refresh token', async () => {
    await signIn(await cloud());
    const again = await cloud(); // a new app start: only the refresh token is on disk
    expect(again.status().connected).toBe(true);
    expect(await again.listTabs()).toHaveLength(2);
    expect(JSON.parse(await fs.readFile(path.join(root, 'cloud.json'), 'utf8')).refreshToken).toBe('refresh-2');
  });

  it('refreshes only once when requests race', async () => {
    await signIn(await cloud());
    const c = await cloud();
    await Promise.all([c.listTabs(), c.listTabs(), c.getTab('tab-1')]);
    expect(fake.calls.filter((call) => call.startsWith('POST /auth/v1/token'))).toHaveLength(1);
  });

  it('refreshes when the server rejects the access token', async () => {
    const c = await cloud();
    await signIn(c);
    fake.accessTokens.clear(); // revoked or expired early
    expect(await c.listTabs()).toHaveLength(2);
  });

  it('signs out when the refresh token stops working', async () => {
    await signIn(await cloud());
    fake.refreshTokens.clear();
    const c = await cloud();
    await expect(c.listTabs()).rejects.toThrow(/Sign in again/);
    expect(c.status().connected).toBe(false);
    await expect(fs.stat(path.join(root, 'cloud.json'))).rejects.toThrow();
  });

  it('signs out', async () => {
    const c = await cloud();
    await signIn(c);
    await c.listTabs();
    expect((await c.logout()).connected).toBe(false);
    expect(fake.calls.some((call) => call.startsWith('POST /auth/v1/logout'))).toBe(true);
    await expect(c.listTabs()).rejects.toThrow(/Not signed in/);
  });

  it("tells the website's sign-in log which computer signed in, and when it signs out", async () => {
    fake.signInLog = true;
    const c = new FretlaneCloud(root, CONFIG, fake.fetch, '0.4.0');
    await c.init();
    const login = new URL(c.startLogin(CALLBACK).url);
    const state = login.searchParams.get('state')!;
    const device = login.searchParams.get('device')!;
    expect(device).toMatch(/^Fretlane 0\.4\.0 · /);
    await c.finishLogin(state, 'good-hash');
    expect(fake.reports).toEqual([{ method: 'POST', state, device }]);
    expect(JSON.parse(await fs.readFile(path.join(root, 'cloud.json'), 'utf8')).reported).toBe(true);
    // Already in the log: starting the app again doesn't report it twice.
    const again = new FretlaneCloud(root, CONFIG, fake.fetch, '0.4.0');
    await again.init();
    await again.reportSignIn();
    expect(fake.reports).toHaveLength(1);
    await again.logout();
    expect(fake.reports[1]).toEqual({ method: 'DELETE' });
    // The sign-out is reported while the session still works, before it is revoked.
    const calls = fake.calls.filter((call) => /app\/connection|auth\/v1\/logout/.test(call));
    expect(calls.at(-2)).toMatch(/^DELETE \/api\/public\/app\/connection/);
    expect(calls.at(-1)).toMatch(/^POST \/auth\/v1\/logout/);
  });

  it('reports a sign-in from before the log existed once the website keeps one', async () => {
    const c = await cloud();
    await signIn(c); // the website has no log yet (404): signing in works all the same
    expect(c.status().connected).toBe(true);
    expect(fake.reports).toEqual([]);
    fake.signInLog = true;
    const later = await cloud();
    await later.reportSignIn();
    expect(fake.reports).toHaveLength(1);
    expect(fake.reports[0]).toMatchObject({ method: 'POST' });
    expect(fake.reports[0].state).toBeUndefined();
    fake.offline = true;
    await expect((await cloud()).reportSignIn()).resolves.toBeUndefined();
  });

  it("tells whether the assistant can be used, with the plan's bars this month", async () => {
    const c = await cloud();
    const pricingUrl = 'https://site.example/pricing';
    const usage = { plan: 'Fretlane Cloud', used: 40, allowance: 96, resetsOn: '2026-11-01T00:00:00.000Z' };
    fake.assistantUsage = usage;
    // Signed out: doesn't ask the website.
    expect(await c.assistantStatus()).toEqual({ access: 'signed-out', usage: null, pricingUrl });
    expect(fake.calls.some((x) => x.includes('riff-assistant'))).toBe(false);
    await signIn(c);
    expect(await c.assistantStatus()).toEqual({ access: 'ok', usage, pricingUrl });
    fake.assistantUsage = 'no-plan';
    expect(await c.assistantStatus()).toEqual({ access: 'no-plan', usage: null, pricingUrl });
    // An older website, or offline: unknown, so the user can still try.
    fake.assistantUsage = null;
    expect((await c.assistantStatus()).access).toBe('unknown');
    fake.offline = true;
    expect((await c.assistantStatus()).access).toBe('unknown');
  });

  it("passes the website's streamed riff on as it arrives, and still reads a plain JSON answer", async () => {
    const c = await cloud();
    await signIn(c);
    const req = { mode: 'generate', prompt: 'a riff', bars: 1, song: 'Song', focus: 'Bar 1' } as const;
    const usage = { plan: 'Fretlane Cloud', used: 41, allowance: 96, resetsOn: '2026-11-01T00:00:00.000Z' };
    const line = (e: unknown) => `${JSON.stringify(e)}\n`;
    fake.riffLines = [
      line({ type: 'text', text: '{"explanation":"A ri' }),
      line({ type: 'restart', problems: 2 }),
      line({ type: 'text', text: '{"explanation":"A riff","parts":[]}' }),
      line({ type: 'done', riff: { explanation: 'A riff', parts: [] }, usage, notice: 'Left out Drums.' }),
    ];
    const events: unknown[] = [];
    expect(await c.riffAssistant(req, (e) => events.push(e))).toEqual({ riff: { explanation: 'A riff', parts: [] }, usage, notice: 'Left out Drums.' });
    expect(fake.riffAccept).toContain('application/x-ndjson');
    expect(events).toEqual([
      { type: 'text', text: '{"explanation":"A ri' },
      { type: 'restart', problems: 2 },
      { type: 'text', text: '{"explanation":"A riff","parts":[]}' },
    ]);
    // An error once the stream had started keeps the status the website gave it.
    fake.riffLines = [line({ type: 'text', text: '{' }), line({ type: 'error', status: 422, error: 'The assistant declined this request.' })];
    await expect(c.riffAssistant(req)).rejects.toMatchObject({ status: 422, message: 'The assistant declined this request.' });
    // A stream that breaks off without an answer is an error, not an empty riff.
    fake.riffLines = [line({ type: 'text', text: '{"expl' })];
    await expect(c.riffAssistant(req)).rejects.toMatchObject({ status: 502 });
    // A website from before streaming answers JSON.
    fake.riffLines = null;
    fake.assistantUsage = usage;
    expect(await c.riffAssistant(req)).toEqual({ riff: { explanation: 'x', parts: [] }, usage });
  });

  it('keeps the sign-in when the website redirects to its own domain', async () => {
    const usage = { plan: 'Studio', used: 0, allowance: 1152, resetsOn: '2026-11-01T00:00:00.000Z' };
    fake.assistantUsage = usage;
    const moved = new FretlaneCloud(root, { ...CONFIG, siteUrl: 'https://old.site.example' }, fake.fetch);
    await moved.init();
    await signIn(moved);
    const refreshes = fake.calls.filter((x) => x.includes('/auth/v1/token')).length;
    expect(await moved.assistantStatus()).toEqual({ access: 'ok', usage, pricingUrl: 'https://old.site.example/pricing' });
    expect(fake.calls).toContain('GET old.site.example/api/public/app/riff-assistant');
    // The token arrived on the first try: no refresh loop.
    expect(fake.calls.filter((x) => x.includes('/auth/v1/token')).length).toBe(refreshes);
    // A redirect from https to plain http is not followed with the token.
    const insecure = new FretlaneCloud(root, { ...CONFIG, siteUrl: 'https://insecure.site.example' }, fake.fetch);
    await insecure.init();
    expect((await insecure.assistantStatus()).access).toBe('unknown');
  });

  it('imports a cloud tab into the library once', async () => {
    const c = await cloud();
    await signIn(c);
    const lib = new Library(root);
    await lib.init();
    const tab = await c.getTab('tab-1');
    const song = await lib.add(cloudTabToSongInput(tab, await c.downloadTab(tab)));
    expect(song).toMatchObject({ title: 'Night Ride', artist: 'The Testers', youtubeId: 'dQw4w9WgXcQ', tabFormat: 'alphatex', cloudId: 'tab-1' });
    expect(song.syncPoints).toEqual([{ bar: 0, time: 2.5 }]);
    expect(lib.findByCloudId('tab-1')?.id).toBe(song.id);
    const reloaded = new Library(root);
    await reloaded.init();
    expect(reloaded.findByCloudId('tab-1')?.id).toBe(song.id);
  });
});

describe('Fretlane Premium check', () => {
  const FUTURE = new Date(Date.now() + 20 * 86_400_000).toISOString();
  const PAST = new Date(Date.now() - 86_400_000).toISOString();

  it('is off when signed out, without asking the website', async () => {
    const c = await cloud();
    expect(await c.premium()).toMatchObject({ premium: false, reason: 'signed-out', pricingUrl: 'https://site.example/pricing' });
    expect(fake.calls).toEqual([]);
  });

  it('reads the Stripe subscription and the Ko-fi membership', async () => {
    const c = await cloud();
    await signIn(c);
    expect(await c.premium(true)).toMatchObject({ premium: false, reason: 'no-plan', email: 'me@example.com' });
    fake.subscription = { status: 'active', current_period_end: FUTURE };
    expect(await c.premium(true)).toMatchObject({ premium: true, reason: 'active', until: FUTURE });
    fake.subscription = { status: 'canceled', current_period_end: PAST };
    fake.kofiEnd = FUTURE;
    expect(await c.premium(true)).toMatchObject({ premium: true, until: FUTURE });
    expect(fake.calls).toContain('POST /rest/v1/rpc/my_kofi_membership');
    expect(fake.calls.some((call) => call.startsWith('GET /rest/v1/subscriptions?select=status,current_period_end'))).toBe(true);
  });

  it('reuses an answer for a while, and asks again when forced', async () => {
    const c = await cloud();
    await signIn(c);
    fake.subscription = { status: 'active', current_period_end: null };
    await c.premium();
    const asked = fake.calls.length;
    await c.premium();
    expect(fake.calls.length).toBe(asked);
    await c.premium(true);
    expect(fake.calls.length).toBeGreaterThan(asked);
  });

  it('keeps working offline after a recent active check, across restarts', async () => {
    let c = await cloud();
    await signIn(c);
    fake.subscription = { status: 'active', current_period_end: FUTURE };
    await c.premium(true);
    fake.offline = true;
    c = await cloud();
    expect(await c.premium()).toMatchObject({ premium: true, reason: 'offline-grace' });
  });

  it('says offline (not premium) when it never confirmed a plan', async () => {
    const c = await cloud();
    await signIn(c);
    fake.offline = true;
    expect(await c.premium(true)).toMatchObject({ premium: false, reason: 'offline' });
  });

  it('forgets the premium answer on sign-out', async () => {
    const c = await cloud();
    await signIn(c);
    fake.subscription = { status: 'active', current_period_end: FUTURE };
    await c.premium(true);
    await c.logout();
    await expect(fs.access(path.join(root, 'premium.json'))).rejects.toThrow();
    expect(await c.premium()).toMatchObject({ premium: false, reason: 'signed-out' });
  });
});

describe('backing written songs up to Fretlane Cloud', () => {
  const TEX = '\\title "Mine"\n\\track "Guitar"\n\\staff {tabs}\n0.6.1 |\n';

  async function setup(): Promise<{ c: FretlaneCloud; lib: Library; sync: CloudSync }> {
    const c = await cloud();
    const lib = new Library(root);
    await lib.init();
    return { c, lib, sync: new CloudSync(lib, c, 5) };
  }

  it('describes the cloud row for a song', () => {
    expect(cloudTabFields({ title: ' Mine ', artist: '', youtubeId: 'dQw4w9WgXcQ', spotifyId: '' })).toEqual({
      title: 'Mine',
      artist: null,
      format: 'atex',
      youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      spotify_url: null,
    });
    expect(cloudTabFields({ title: 'x'.repeat(300), artist: 'Me', youtubeId: '', spotifyId: '4uLU6hMCjMI75M1A2tKUQC' })).toMatchObject({ artist: 'Me', spotify_url: SP });
    expect(cloudTabFields({ title: 'x'.repeat(300), artist: '', youtubeId: '', spotifyId: '' }).title).toHaveLength(200);
    expect(needsCloudSync({ written: true, updatedAt: 'b', cloudSyncedAt: 'a' })).toBe(true);
    expect(needsCloudSync({ written: true, updatedAt: 'a', cloudSyncedAt: 'a' })).toBe(false);
    expect(needsCloudSync({ written: false, updatedAt: 'b' })).toBe(false);
  });

  it('uploads a new song, then replaces it with each new version', async () => {
    const { c, lib, sync } = await setup();
    await signIn(c);
    const song = await lib.add({ title: 'Mine', written: true, tabText: TEX });
    expect(sync.status(song.id).state).toBe('pending');
    sync.schedule(song.id);
    await sync.idle();
    expect(sync.status(song.id).state).toBe('synced');
    const synced = lib.get(song.id)!;
    expect(synced.cloudId).toBe('new-3');
    expect(synced.cloudSyncedAt).toBe(synced.updatedAt);
    const first = fake.rows.find((r) => r.id === 'new-3')!;
    expect(first).toMatchObject({ title: 'Mine', artist: 'Unknown artist', format: 'atex' });
    expect(first.file_path).toMatch(/^user-1\/[0-9a-f-]+\.atex$/);
    expect(new TextDecoder().decode(fake.files[first.file_path])).toBe(TEX);

    // An edit: same row, a new file, and the old file is gone.
    const oldPath = first.file_path;
    await lib.setTab(song.id, [new TextEncoder().encode(TEX.replace('Mine', 'Mine 2'))]);
    await lib.update(song.id, { title: 'Mine 2' });
    sync.schedule(song.id);
    await sync.idle();
    expect(fake.rows.filter((r) => r.title.startsWith('Mine'))).toHaveLength(1);
    expect(first.title).toBe('Mine 2');
    expect(first.file_path).not.toBe(oldPath);
    expect(fake.files[oldPath]).toBeUndefined();
    expect(new TextDecoder().decode(fake.files[first.file_path])).toContain('Mine 2');
    expect(sync.status(song.id).state).toBe('synced');
  });

  it('makes the cloud copy again when it was deleted on the website', async () => {
    const { c, lib, sync } = await setup();
    await signIn(c);
    const song = await lib.add({ title: 'Mine', written: true, tabText: TEX });
    sync.schedule(song.id);
    await sync.idle();
    fake.rows = fake.rows.filter((r) => r.id !== lib.get(song.id)!.cloudId);
    await lib.update(song.id, { title: 'Back' });
    sync.schedule(song.id);
    await sync.idle();
    expect(fake.rows.find((r) => r.id === lib.get(song.id)!.cloudId)?.title).toBe('Back');
  });

  it('leaves other songs alone and does nothing while signed out', async () => {
    const { c, lib, sync } = await setup();
    const written = await lib.add({ title: 'Mine', written: true, tabText: TEX });
    const imported = await lib.add({ title: 'Theirs', tabText: TEX });
    sync.schedule(written.id);
    await sync.idle();
    expect(sync.status(written.id).state).toBe('off');
    expect(fake.calls.filter((x) => x.includes('/storage/'))).toEqual([]);
    // Signing in catches up on what was written meanwhile, and only that.
    await signIn(c);
    sync.syncAll();
    await sync.idle();
    expect(lib.get(written.id)!.cloudId).toBeTruthy();
    expect(lib.get(imported.id)!.cloudId).toBeUndefined();
    expect(fake.rows.map((r) => r.title)).toEqual(['Night Ride', 'Second', 'Mine']);
  });

  it('says so when the plan does not allow uploads, and cleans up', async () => {
    const { c, lib, sync } = await setup();
    await signIn(c);
    fake.canWrite = false;
    const song = await lib.add({ title: 'Mine', written: true, tabText: TEX });
    sync.schedule(song.id);
    await sync.idle();
    expect(sync.status(song.id)).toEqual({ state: 'error', message: expect.stringMatching(/no active Fretlane Cloud plan/) });
    expect(lib.get(song.id)!.cloudId).toBeUndefined();
    expect(Object.keys(fake.files)).toEqual(['user-1/abc.txt']);
  });

  it('removes the uploaded file when the row cannot be written', async () => {
    const { c, lib, sync } = await setup();
    await signIn(c);
    const song = await lib.add({ title: 'Mine', written: true, tabText: TEX });
    const realFetch = fake.fetch;
    fake.fetch = async (input, init) => (String(input).includes('/rest/v1/tabs') && init?.method === 'POST' ? new Response('{}', { status: 500 }) : realFetch(input, init));
    const c2 = new FretlaneCloud(root, CONFIG, (i, o) => fake.fetch(i, o));
    await c2.init();
    const sync2 = new CloudSync(lib, c2, 5);
    sync2.schedule(song.id);
    // The first attempt fails (and is retried 30 s later); stop before the retry.
    await vi.waitFor(() => expect(sync2.status(song.id).state).toBe('error'), { timeout: 5000, interval: 20 });
    sync2.close();
    sync.close();
    expect(Object.keys(fake.files)).toEqual(['user-1/abc.txt']);
  });
});

