/**
 * POSENDY bridge: the part of the extension that publishes Naver Blog posts for posendy.com.
 *
 * Flow: popup stores a POSENDY API key → every 30 s (alarm) the background sends a heartbeat
 * and claims one queued job (GET /api/ext/jobs) → opens blog.naver.com/<blogId>/postwrite in a
 * background tab → injects inject-scripts/naver-publish.js in the page's MAIN world → polls
 * window.__posendyResult → reports the outcome (POST /api/ext/jobs/<id>). If Naver asks for a
 * login the job is parked as `needs_login` and the tab is left open for the person.
 *
 * Naver Clip jobs (kind "naver_clip") open clipcreators.naver.com/web/upload instead and run
 * inject-scripts/naver-clip-publish.js (result in window.__posendyClipResult). The server only hands
 * them to a browser that sends x-posendy-caps: naver_clip and the matching clip id in x-posendy-clip.
 */
export const POSENDY_STORAGE_KEY = 'posendy_bridge';
const ALARM = 'posendy-poll';
const POLL_MINUTES = 0.5;
const VERSION = chrome.runtime.getManifest().version;

export type PosendySettings = {
  apiKey?: string;
  baseUrl?: string;
  lastHeartbeat?: string;
  lastResult?: string;
  lastError?: string;
  workspace?: string;
  naverBlog?: string;
  /** Naver Clip channel this browser is signed in to, "@id (nickname)" for the popup. */
  naverClip?: string;
};
export type PosendyJob = {
  id: string;
  kind?: 'naver_blog';
  blogId: string;
  title: string;
  content: string;
  tags: string[];
  category?: string;
  openType?: 'public' | 'private' | 'neighbor';
  mode: 'publish' | 'draft';
  media: { url: string; type: 'image' | 'video'; name?: string }[];
};
export type PosendyClipJob = {
  id: string;
  kind: 'naver_clip';
  clipId: string;
  title: string;
  retry?: boolean;
  media: { url: string; type: 'image' | 'video'; name?: string }[];
  clip: {
    description: string;
    tags: string[];
    category?: { firstCategory: string; secondCategory: string };
    aiGenerated: boolean;
    scheduledAt?: string;
  };
};
type JobOutcome = {
  status: 'done' | 'failed' | 'needs_login';
  url?: string;
  error?: string;
  step?: string;
  mode?: string;
};
/** Job kinds this extension can run besides Naver Blog; the server keeps other kinds away from it. */
const CAPS = 'naver_clip';

const DEFAULT_BASE = 'https://posendy.com';
let running = false;

/* Which Naver blog this browser is signed in to. blog.naver.com/MyBlog.naver redirects to
   blog.naver.com/<own blog id> when signed in, to the login page otherwise. The server uses it to
   hand this browser only the jobs of its own blog, so one workspace can run several Naver accounts
   (one Chrome profile per account) without the browsers taking each other's jobs. */
const NAVER_ID_TTL_MS = 5 * 60 * 1000;
let naverId: { id: string; at: number } | null = null;
export async function signedInNaverBlog(force = false): Promise<string> {
  if (!force && naverId && Date.now() - naverId.at < NAVER_ID_TTL_MS) return naverId.id;
  let id = '';
  try {
    const r = await fetch('https://blog.naver.com/MyBlog.naver', {
      credentials: 'include',
      cache: 'no-store',
    });
    const m = /^https:\/\/(?:m\.)?blog\.naver\.com\/([A-Za-z0-9_-]+)\/?(?:[?#]|$)/.exec(r.url);
    if (m && !/^(MyBlog|PostList|PostView)/i.test(m[1])) id = m[1].toLowerCase();
  } catch {
    /* offline or blocked: report nothing, the server then hands out any job */
  }
  naverId = { id, at: Date.now() };
  return id;
}

/* Which Naver Clip channels this browser is signed in to. studio-api answers /profiles/self with the
   profiles of the signed-in Naver account (an array; empty or an error when signed out). The server only
   hands a clip job to a browser that reports that job's clip id. */
let clipIds: { ids: string[]; label: string; at: number } | null = null;
export async function signedInNaverClip(force = false): Promise<string[]> {
  if (!force && clipIds && Date.now() - clipIds.at < NAVER_ID_TTL_MS) return clipIds.ids;
  let ids: string[] = [];
  let label = '';
  try {
    const r = await fetch('https://studio-api.clip.naver.com/studio/webapi/profiles/self', {
      credentials: 'include',
      cache: 'no-store',
    });
    const body = r.ok ? await r.json() : null;
    if (Array.isArray(body)) {
      const ps = body.filter((p: any) => typeof p?.clipId === 'string' && p.clipId);
      ids = ps.map((p: any) => String(p.clipId).toLowerCase());
      label = ps.map((p: any) => `@${p.clipId}${p.nickname ? ` (${p.nickname})` : ''}`).join(', ');
    }
  } catch {
    /* offline, blocked or signed out: no clip jobs for this browser */
  }
  clipIds = { ids, label, at: Date.now() };
  return ids;
}

export async function getSettings(): Promise<PosendySettings> {
  const r = await chrome.storage.local.get(POSENDY_STORAGE_KEY);
  return (r[POSENDY_STORAGE_KEY] as PosendySettings) || {};
}
export async function saveSettings(patch: Partial<PosendySettings>) {
  const cur = await getSettings();
  await chrome.storage.local.set({ [POSENDY_STORAGE_KEY]: { ...cur, ...patch } });
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('no_api_key');
  const res = await fetch(`${(s.baseUrl || DEFAULT_BASE).replace(/\/$/, '')}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${s.apiKey}`,
      'content-type': 'application/json',
      'x-posendy-ext': VERSION,
      'x-posendy-naver': await signedInNaverBlog(),
      'x-posendy-clip': (await signedInNaverClip()).join(','),
      'x-posendy-caps': CAPS,
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(body?.error?.message || body?.error || `http_${res.status}`);
  return body as T;
}

/** Popup "연결 확인": validates the key and returns the workspace name + naver accounts. */
export async function testConnection() {
  const me = await api<{
    workspace: { id: string; name: string };
    accounts: { username: string; projectName?: string }[];
  }>('/api/ext/me');
  await saveSettings({ workspace: me.workspace.name, lastError: undefined });
  return me;
}

async function waitTabComplete(tabId: number, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' && tab.url) return tab;
    await new Promise((r) => setTimeout(r, 300));
  }
  return chrome.tabs.get(tabId);
}

async function mainWorld<T>(tabId: number, func: (...a: any[]) => T, args: any[] = []): Promise<T> {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func,
    args,
  });
  return r?.result as T;
}

/** Naver Clip: upload page in a background tab, in-page script does upload → encoding wait → publish. */
async function runClipJob(job: PosendyClipJob): Promise<JobOutcome> {
  const tab = await chrome.tabs.create({
    url: 'https://clipcreators.naver.com/web/upload',
    active: false,
  });
  const tabId = tab.id!;
  let parked = false;
  const start = async () => {
    await mainWorld(
      tabId,
      (j: PosendyClipJob) => {
        (window as any).__posendyClipJob = j;
        if (!(window as any).__posendyClipResult)
          (window as any).__posendyClipResult = { id: j.id, status: 'running' };
      },
      [job],
    );
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['/inject-scripts/naver-clip-publish.js'],
    });
  };
  try {
    const loaded = await waitTabComplete(tabId);
    if (/nid\.naver\.com|\/login/i.test(loaded.url || '')) {
      parked = true;
      await chrome.tabs.update(tabId, { active: true });
      return {
        status: 'needs_login',
        error: '네이버 로그인이 필요해요. 열린 탭에서 로그인해 주세요.',
        step: 'login',
      };
    }
    await new Promise((r) => setTimeout(r, 2500));
    await start();
    // download + upload (5 min) + encoding (10 min) + publish, with room to spare
    const t0 = Date.now();
    let last: any = {};
    let restarts = 0;
    while (Date.now() - t0 < 20 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 2000));
      const cur = await chrome.tabs.get(tabId).catch(() => null);
      if (!cur) return { status: 'failed', error: '클립 업로드 탭이 닫혔어요.', step: last?.step };
      if (/nid\.naver\.com/.test(cur.url || '')) {
        parked = true;
        await chrome.tabs.update(tabId, { active: true });
        return {
          status: 'needs_login',
          error: '네이버 로그인이 필요해요. 열린 탭에서 로그인해 주세요.',
          step: 'login',
        };
      }
      let r: any;
      try {
        r = await mainWorld(tabId, () => (window as any).__posendyClipResult);
      } catch {
        continue; // page navigating
      }
      if (!r && cur.status === 'complete' && /clipcreators\.naver\.com/.test(cur.url || '')) {
        // the page reloaded or moved on: run the script again, it finds the draft by its file name
        if (restarts++ >= 2)
          return {
            status: 'failed',
            error: '클립 업로드 화면이 계속 바뀌어 멈췄어요.',
            step: last?.step,
          };
        await start().catch(() => undefined);
        continue;
      }
      if (!r) continue;
      last = r;
      if (r.status === 'failed') return { status: 'failed', error: r.error, step: r.step };
      if (r.status === 'needs_login') {
        parked = true;
        await chrome.tabs.update(tabId, { active: true });
        return { status: 'needs_login', error: r.error, step: r.step };
      }
      if (r.status === 'done') return { status: 'done', url: r.url, mode: r.mode, step: r.step };
      await saveSettings({
        lastResult: `${job.id}: 클립 ${r.step || 'running'}${r.encoding ? ' ' + r.encoding : ''}`,
      });
    }
    return {
      status: 'failed',
      error: '클립 올리기가 20분 안에 끝나지 않았어요.',
      step: last?.step,
    };
  } finally {
    // keep the tab when the person must log in; otherwise close it to leave no trace
    if (!parked) await chrome.tabs.remove(tabId).catch(() => undefined);
  }
}

async function runJob(job: PosendyJob) {
  const url = `https://blog.naver.com/${job.blogId}/postwrite`;
  const tab = await chrome.tabs.create({ url, active: false });
  const tabId = tab.id!;
  try {
    const loaded = await waitTabComplete(tabId);
    if (/nid\.naver\.com|\/login/i.test(loaded.url || '')) {
      await chrome.tabs.update(tabId, { active: true });
      return {
        status: 'needs_login' as const,
        error: '네이버 로그인이 필요해요. 열린 탭에서 로그인해 주세요.',
      };
    }
    // the editor is a SPA; give it a moment, then hand the job over
    await new Promise((r) => setTimeout(r, 2500));
    await mainWorld(
      tabId,
      (j: PosendyJob) => {
        (window as any).__posendyJob = j;
        (window as any).__posendyResult = { id: j.id, status: 'running' };
      },
      [job],
    );
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['/inject-scripts/naver-publish.js'],
    });
    const t0 = Date.now();
    let last: any = {};
    while (Date.now() - t0 < 6 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 1500));
      const cur = await chrome.tabs.get(tabId).catch(() => null);
      if (!cur) return { status: 'failed' as const, error: 'tab_closed' };
      // after "발행" the editor navigates to the new post URL
      if (cur.url && /blog\.naver\.com\/[^/]+\/(\d{6,})/.test(cur.url)) {
        return { status: 'done' as const, url: cur.url.split('?')[0] };
      }
      if (cur.url && /PostView|logNo=/.test(cur.url))
        return { status: 'done' as const, url: cur.url };
      try {
        last = await mainWorld(tabId, () => (window as any).__posendyResult);
      } catch {
        continue; // page navigating
      }
      if (last?.status === 'failed')
        return { status: 'failed' as const, error: last.error, step: last.step };
      if (last?.status === 'needs_login') {
        await chrome.tabs.update(tabId, { active: true });
        return { status: 'needs_login' as const, error: last.error };
      }
      if (last?.status === 'done')
        return { status: 'done' as const, url: last.url, mode: last.mode };
      await saveSettings({ lastResult: `${job.id}: ${last?.step || 'running'}` });
    }
    return { status: 'failed' as const, error: 'timeout', step: last?.step };
  } finally {
    const final = await chrome.tabs.get(tabId).catch(() => null);
    // keep the tab when the person must log in; otherwise close it to leave no trace
    let parked = false;
    try {
      parked = Boolean(
        await mainWorld(tabId, () => (window as any).__posendyResult?.status === 'needs_login'),
      );
    } catch {
      /* navigated */
    }
    if (final && !parked && !/nid\.naver\.com/.test(final.url || ''))
      await chrome.tabs.remove(tabId).catch(() => undefined);
  }
}

export async function pollOnce(): Promise<void> {
  if (running) return;
  const s = await getSettings();
  if (!s.apiKey) return;
  running = true;
  try {
    const r = await api<{ job: PosendyJob | PosendyClipJob | null; pending: number }>(
      '/api/ext/jobs?claim=1',
    );
    await saveSettings({
      lastHeartbeat: new Date().toISOString(),
      lastError: undefined,
      naverBlog: naverId?.id || undefined,
      naverClip: clipIds?.label || undefined,
    });
    if (!r.job) return;
    const out: JobOutcome =
      r.job.kind === 'naver_clip' ? await runClipJob(r.job) : await runJob(r.job);
    if (out.status === 'needs_login') {
      naverId = null;
      clipIds = null;
    }
    await api(`/api/ext/jobs/${encodeURIComponent(r.job.id)}`, {
      method: 'POST',
      body: JSON.stringify(out),
    });
    await saveSettings({
      lastResult: `${r.job.title}: ${out.status}${out.status === 'failed' ? ' (' + out.error + ')' : ''}`,
    });
  } catch (e: any) {
    await saveSettings({ lastError: e?.message || String(e) });
  } finally {
    running = false;
  }
}

export function initPosendyBridge() {
  chrome.alarms.create(ALARM, { periodInMinutes: POLL_MINUTES });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === ALARM) pollOnce();
  });
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('posendy:')) return;
    (async () => {
      switch (msg.type) {
        case 'posendy:getSettings':
          return getSettings();
        case 'posendy:saveKey':
          await saveSettings({ apiKey: msg.apiKey, baseUrl: msg.baseUrl || DEFAULT_BASE });
          return testConnection();
        case 'posendy:test':
          await signedInNaverBlog(true);
          await signedInNaverClip(true);
          await saveSettings({ naverClip: clipIds?.label || undefined });
          return testConnection();
        case 'posendy:pollNow':
          await pollOnce();
          return getSettings();
        case 'posendy:disconnect':
          await chrome.storage.local.remove(POSENDY_STORAGE_KEY);
          return {};
      }
    })()
      .then((r) => sendResponse({ ok: true, data: r }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  });
  // first poll shortly after startup
  setTimeout(() => pollOnce(), 5000);
}
