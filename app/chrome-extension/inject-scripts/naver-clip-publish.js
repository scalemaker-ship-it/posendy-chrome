/* POSENDY → Naver Clip uploader.
 *
 * Runs in the page's MAIN world on https://clipcreators.naver.com/web/upload (signed-in Naver session).
 * The background script first sets `window.__posendyClipJob` (see background/posendy/index.ts), then
 * injects this file. Progress and the final result land in `window.__posendyClipResult`.
 *
 * Job payload:
 *   { id, clipId, retry?: boolean, media: [{ url, type: 'video' }],
 *     clip: { description, tags: string[], category?: { firstCategory, secondCategory },
 *             aiGenerated: boolean, scheduledAt?: 'YYYY-MM-DDTHH:MM:SS' (KST) } }
 *
 * Flow (studio-api.clip.naver.com, cookies of the page, measured 2026-12 in 채널/clip):
 *   1. GET /profiles/self → the profile whose clipId is the job's clipId (else needs_login)
 *   2. GET /editor-meta/categories → check the category names
 *   3. look for a draft named posendy-<jobId>.mp4 (a retry may have uploaded it already)
 *   4. none → fetch the video URL into a File named posendy-<jobId>.mp4, put it in input[type=file], dispatch change
 *   5. wait for that draft, then for encodingStatusCode COMPLETE + thumbnailImageUrl (10 min)
 *   6. POST /vod-drafts/<draftNo>/publish (scheduledPublishDateTime null = now; if refused, now + 2 min KST)
 *   7. read the content list back for a clip URL (falls back to the channel page)
 * Re-injecting the script after a page reload is safe: step 3 picks the draft up again.
 */
(function () {
  const job = window.__posendyClipJob;
  const result = (patch) => {
    window.__posendyClipResult = Object.assign(
      window.__posendyClipResult || { id: job && job.id },
      patch,
    );
  };
  if (!job) {
    result({ status: 'failed', error: 'no job payload' });
    return;
  }
  if (window.__posendyClipRunning === job.id) return; // already running in this page
  window.__posendyClipRunning = job.id;
  result({ status: 'running', step: 'start' });

  const API = 'https://studio-api.clip.naver.com/studio/webapi';
  const FILENAME = 'posendy-' + job.id + '.mp4';
  const DEFAULT_CATEGORY = { firstCategory: 'LIFESTYLE', secondCategory: 'LIFESTYLE' };
  const FALLBACK_CATEGORY = { firstCategory: 'ISSUE', secondCategory: 'GENERAL' };
  const ENCODING_TIMEOUT_MS = 10 * 60 * 1000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class Stop extends Error {
    constructor(status, error, step) {
      super(error);
      this.status = status;
      this.step = step;
    }
  }
  const fail = (error, step) => new Stop('failed', error, step);

  async function getJson(path, init) {
    const r = await fetch(API + path, Object.assign({ credentials: 'include' }, init || {}));
    const text = await r.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch (_e) {
      body = null;
    }
    return { ok: r.ok, status: r.status, body, text };
  }

  /** KST wall clock "YYYY-MM-DDTHH:MM:SS" for an epoch ms. */
  const kst = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 19);

  async function listPage(pk, cursor) {
    const q =
      '/profiles/' +
      pk +
      '/contents/cursor?type=VOD&size=50' +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const r = await getJson(q);
    if (!r.ok || !r.body || !Array.isArray(r.body.items)) {
      if (r.status === 401 || r.status === 403)
        throw new Stop(
          'needs_login',
          '네이버 클립 로그인이 풀렸어요. 크롬에서 네이버에 다시 로그인해 주세요.',
          'list',
        );
      throw fail('클립 목록을 읽지 못했어요 (HTTP ' + r.status + ').', 'list');
    }
    return r.body;
  }

  const filenames = {}; // draftNo → filename (details are fetched once)
  async function draftDetail(pk, draftNo) {
    const r = await getJson('/profiles/' + pk + '/contents/vod-drafts/' + draftNo);
    if (!r.ok || !r.body) return null;
    filenames[draftNo] = r.body.filename || '';
    return r.body;
  }

  /** The draft (DRAFT or PENDING) whose file is ours, scanning the newest 3 pages. */
  async function findOurDraft(pk) {
    let cursor = null;
    for (let page = 0; page < 3; page++) {
      const body = await listPage(pk, cursor);
      for (const it of body.items) {
        if (!it.draft || it.draftNo == null) continue;
        if (filenames[it.draftNo] === undefined) await draftDetail(pk, it.draftNo);
        if (filenames[it.draftNo] === FILENAME) return it;
      }
      cursor = body.nextCursor;
      if (!cursor || !body.items.length) break;
    }
    return null;
  }

  /** On a retry: a published (non-draft) clip with exactly this description means an earlier attempt already went out. */
  async function findPublished(pk) {
    const body = await listPage(pk, null);
    const want = (job.clip.description || '').trim();
    return body.items.find((it) => !it.draft && (it.description || '').trim() === want) || null;
  }

  /** A clip URL from a content item when the API gives one; otherwise the channel page. */
  function clipUrl(item) {
    if (item) {
      for (const k of Object.keys(item)) {
        const v = item[k];
        if (typeof v === 'string' && /^https:\/\/(m\.)?clip\.naver\.com\//.test(v)) return v;
      }
    }
    return 'https://clip.naver.com/@' + job.clipId;
  }

  async function pickCategory() {
    const r = await getJson('/editor-meta/categories');
    const cats = (r.ok && r.body && Array.isArray(r.body.categories) && r.body.categories) || [];
    const has = (c) =>
      cats.some(
        (x) =>
          x.categoryName === c.firstCategory &&
          (x.subCategories || []).some((s) => s.categoryName === c.secondCategory),
      );
    if (!cats.length) return job.clip.category || FALLBACK_CATEGORY; // list unreadable: send as asked
    if (job.clip.category) {
      if (has(job.clip.category)) return job.clip.category;
      const names = cats
        .map(
          (x) =>
            x.categoryName +
            '(' +
            (x.subCategories || []).map((s) => s.categoryName).join(', ') +
            ')',
        )
        .join(', ');
      throw fail(
        '네이버 클립에 없는 카테고리예요: ' +
          job.clip.category.firstCategory +
          ' / ' +
          job.clip.category.secondCategory +
          '. 쓸 수 있는 이름: ' +
          names,
        'category',
      );
    }
    if (has(DEFAULT_CATEGORY)) return DEFAULT_CATEGORY;
    if (has(FALLBACK_CATEGORY)) return FALLBACK_CATEGORY;
    const first = cats[0];
    return {
      firstCategory: first.categoryName,
      secondCategory: ((first.subCategories || [])[0] || first).categoryName,
    };
  }

  async function upload() {
    result({ step: 'download' });
    const video = (job.media || []).find((m) => m.type === 'video');
    if (!video) throw fail('영상이 없어요.', 'download');
    let blob;
    try {
      const r = await fetch(video.url, { credentials: 'omit' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      blob = await r.blob();
    } catch (e) {
      throw fail(
        '영상을 내려받지 못했어요 (' + (e && e.message ? e.message : e) + ').',
        'download',
      );
    }
    result({ step: 'upload' });
    let inp = null;
    for (let i = 0; i < 40 && !inp; i++) {
      inp = document.querySelector('input[type=file]');
      if (!inp) await sleep(500);
    }
    if (!inp) throw fail('클립 업로드 화면에서 파일 칸을 찾지 못했어요.', 'upload');
    const dt = new DataTransfer();
    dt.items.add(
      new File([blob], FILENAME, {
        type: blob.type && blob.type.startsWith('video/') ? blob.type : 'video/mp4',
      }),
    );
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function publish(pk, draftNo, detail, category) {
    result({ step: 'publish' });
    const now = Date.now();
    const at = job.clip.scheduledAt ? Date.parse(job.clip.scheduledAt + '+09:00') : NaN;
    // a schedule that is already (almost) past by the time encoding finished: publish now instead
    const scheduled = !Number.isNaN(at) && at > now + 3 * 60 * 1000 ? job.clip.scheduledAt : null;
    const body = (when) => ({
      description: job.clip.description,
      tags: job.clip.tags || [],
      thumbnailImageUrl: detail.thumbnailImageUrl,
      category,
      aiGenerated: Boolean(job.clip.aiGenerated),
      adDisclosureRequired: false,
      stickers: null,
      playlistNos: [],
      userPublicStatusCode: 'PUBLIC_OPEN',
      commentAllowed: true,
      countryWhitelist: null,
      scheduledCloseDateTime: null,
      music: null,
      place: null,
      scheduledPublishDateTime: when,
    });
    const send = (when) =>
      getJson('/profiles/' + pk + '/contents/vod-drafts/' + draftNo + '/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body(when)),
      });
    let r = await send(scheduled);
    let mode = scheduled ? 'scheduled' : 'publish';
    if (!r.ok && !scheduled) {
      // publishing right away with a null time is not verified; Naver's own schedule 2 minutes ahead is
      r = await send(kst(Date.now() + 2 * 60 * 1000));
      mode = 'publish_soon';
    }
    if (!r.ok)
      throw fail(
        '네이버 클립이 발행을 거절했어요 (HTTP ' + r.status + '): ' + (r.text || '').slice(0, 200),
        'publish',
      );
    return mode;
  }

  (async () => {
    result({ step: 'profile' });
    const self = await getJson('/profiles/self');
    const profiles = self.ok && Array.isArray(self.body) ? self.body : [];
    if (!profiles.length)
      throw new Stop(
        'needs_login',
        '네이버 클립에 로그인돼 있지 않아요. 이 크롬에서 네이버에 로그인해 주세요.',
        'profile',
      );
    const want = String(job.clipId || '').toLowerCase();
    const me = profiles.find((p) => String(p.clipId || '').toLowerCase() === want);
    if (!me)
      throw new Stop(
        'needs_login',
        '이 크롬에 로그인된 네이버 클립(@' +
          profiles.map((p) => p.clipId).join(', @') +
          ')이 연결한 클립(@' +
          job.clipId +
          ')과 달라요. 맞는 네이버 계정으로 로그인해 주세요.',
        'profile',
      );
    const pk = me.profileKey;

    const category = await pickCategory();

    result({ step: 'find' });
    let draft = await findOurDraft(pk);
    if (!draft && job.retry) {
      const done = await findPublished(pk);
      if (done) {
        result({ status: 'done', url: clipUrl(done), mode: 'already', step: 'done' });
        return;
      }
    }
    if (!draft) {
      await upload();
      result({ step: 'upload_wait' });
      const t0 = Date.now();
      while (!draft && Date.now() - t0 < 5 * 60 * 1000) {
        await sleep(5000);
        draft = await findOurDraft(pk);
      }
      if (!draft)
        throw fail('업로드한 영상이 클립 임시저장 목록에 나타나지 않았어요(5분).', 'upload_wait');
    }

    result({ step: 'encoding', draftNo: draft.draftNo });
    const t1 = Date.now();
    let detail = null;
    while (Date.now() - t1 < ENCODING_TIMEOUT_MS) {
      detail = await draftDetail(pk, draft.draftNo);
      const code = detail && detail.encodingStatusCode;
      if (code === 'COMPLETE' && detail.thumbnailImageUrl) break;
      if (code && /FAIL|ERROR/i.test(code))
        throw fail('네이버가 영상 처리에 실패했어요 (' + code + ').', 'encoding');
      result({ step: 'encoding', encoding: code || 'unknown' });
      await sleep(5000);
    }
    if (!detail || detail.encodingStatusCode !== 'COMPLETE' || !detail.thumbnailImageUrl)
      throw fail(
        '네이버 클립 영상 처리가 10분 안에 끝나지 않았어요. 임시저장 목록에 남아 있어요.',
        'encoding',
      );

    const mode = await publish(pk, draft.draftNo, detail, category);

    result({ step: 'permalink' });
    let url = 'https://clip.naver.com/@' + job.clipId;
    try {
      await sleep(2000);
      const body = await listPage(pk, null);
      const item = body.items.find((it) => it.draftNo === draft.draftNo) || null;
      url = clipUrl(item);
    } catch (_e) {
      /* the channel page is enough */
    }
    result({ status: 'done', url, mode, step: 'done' });
  })().catch((e) => {
    if (e instanceof Stop) result({ status: e.status, error: e.message, step: e.step });
    else result({ status: 'failed', error: (e && e.message) || String(e) });
  });
})();
