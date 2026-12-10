// 포샌디 확장 실사용 테스트 (윈도우, 맥 공용). 깨끗한 머신의 실제 크롬에서:
//   1) posendy.com 에서 받은 확장을 설치해 버전과 서비스 워커가 뜨는지
//   2) 팝업이 열리고 포샌디 API 키 카드가 보이는지
//   3) API 키 저장 후 "연결 확인"(posendy:test)이 워크스페이스 이름을 돌려주는지
//   4) 네이버 임시저장 글을 만들면 확장이 작업을 받아 글쓰기 탭을 열고 결과를 서버에 보고하는지
//      (CI 머신은 네이버 로그인이 없으므로 needs_login 이 정상 결과)
//   5) posendy.com 메인이 열리고 틱톡이 "가능"으로 보이는지
// 사용법: node scripts/ci/posendy-e2e.mjs <압축 푼 확장 폴더> <결과 폴더>
// 환경변수: POSENDY_TEST_KEY (테스트 워크스페이스 읽기&쓰기 키), POSENDY_TEST_ACCOUNT (naver_blog 계정 id)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const [extDir, outDir = 'e2e-out'] = process.argv.slice(2);
const KEY = process.env.POSENDY_TEST_KEY;
const ACC = process.env.POSENDY_TEST_ACCOUNT;
const BASE = 'https://posendy.com';
if (!extDir || !KEY || !ACC) throw new Error('usage: posendy-e2e.mjs <extDir> [outDir] with POSENDY_TEST_KEY, POSENDY_TEST_ACCOUNT');
fs.mkdirSync(outDir, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
};
async function api(method, p, body, headers = {}) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(BASE + p, {
        method,
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : {} };
    } catch (e) {
      last = e;
      console.log(`  (node fetch 재시도 ${i + 1}: ${e?.cause?.code || e?.cause?.message || e?.message})`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw last;
}

const label = `${process.platform} ${os.release()}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'posendy-e2e-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`],
});
let createdPostId = null;
try {
  // 1) 확장 설치
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 30000 });
  const extId = new URL(sw.url()).host;
  const version = await sw.evaluate(() => chrome.runtime.getManifest().version);
  check('확장 설치, 서비스 워커 시작', Boolean(extId), `id ${extId}, v${version}`);
  check('확장 버전 1.13.4 이상', version.localeCompare('1.13.4', undefined, { numeric: true }) >= 0, version);

  // 2) 팝업과 API 키 카드
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForTimeout(1500);
  const popupText = await popup.evaluate(() => document.body.innerText);
  check('팝업에 포샌디 API 키 카드 표시', /포샌디|POSENDY/.test(popupText) && /API/.test(popupText), popupText.replace(/\s+/g, ' ').slice(0, 120));
  await popup.screenshot({ path: path.join(outDir, 'popup-before.png'), fullPage: true });

  // 3) 키 저장 + 연결 확인 (팝업이 쓰는 메시지 그대로)
  const send = (msg) => popup.evaluate((m) => new Promise((res) => chrome.runtime.sendMessage(m, res)), msg);
  const saved = await send({ type: 'posendy:saveKey', apiKey: KEY, baseUrl: BASE });
  check('API 키 저장 후 연결 확인', saved?.ok && saved.data?.workspace?.name, JSON.stringify(saved?.data?.workspace ?? saved?.error ?? null));

  // 4) 네이버 임시저장 작업을 만들고 확장이 처리하게 한다
  const title = `[CI ${process.platform}] 포샌디 확장 실사용 테스트`;
  const created = await api('POST', '/api/v1/posts', {
    content: `${label} 에서 포샌디 확장이 작업을 받는지 확인하는 테스트입니다.`,
    accountIds: [ACC],
    options: { naver_blog: { title, mode: 'draft', openType: 'private', tags: ['테스트'] } },
  });
  createdPostId = created.body?.post?.id ?? null;
  check('임시저장 글 생성 (서버)', created.status < 300 && createdPostId, `${created.status} ${createdPostId}`);

  // 30초 주기 알람이 먼저 돌고 있을 수 있으니 결과가 들어올 때까지 기다린다
  await send({ type: 'posendy:pollNow' });
  let s = {};
  for (let i = 0; i < 40; i++) {
    s = (await send({ type: 'posendy:getSettings' }))?.data ?? {};
    if (s.lastResult && s.lastResult.includes(title)) break;
    await popup.waitForTimeout(3000);
  }
  check('확장이 작업을 받아 처리하고 결과 보고', s.lastResult && s.lastResult.includes(title), s.lastResult || s.lastError || 'no result');
  check('네이버 미로그인 머신에서 needs_login 으로 보고', /needs_login/.test(s.lastResult || ''), s.lastResult || '');
  check('서버 호출 오류 없음', !s.lastError, s.lastError || 'none');
  const tabs = await sw.evaluate(() => chrome.tabs.query({}).then((t) => t.map((x) => x.url)));
  check('네이버 글쓰기(또는 로그인) 탭이 열림', tabs.some((u) => /naver\.com/.test(u || '')), tabs.filter((u) => /naver/.test(u || '')).join(', ').slice(0, 160));
  await popup.reload();
  await popup.waitForTimeout(1200);
  await popup.screenshot({ path: path.join(outDir, 'popup-after.png'), fullPage: true });

  // 5) 메인 페이지
  const home = await ctx.newPage();
  await home.goto(`${BASE}/ko`, { waitUntil: 'networkidle' });
  const homeText = (await home.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
  check('posendy.com 메인 열림, 틱톡 "가능" 표시', /TikTok\s*(→\s*동영상)?\s*가능/.test(homeText), (homeText.match(/TikTok.{0,20}/) || [''])[0]);
  await home.screenshot({ path: path.join(outDir, 'home.png') });
} catch (e) {
  check('예외 없이 끝남', false, e?.message || String(e));
} finally {
  // 테스트 작업 정리: 남은 needs_login/queued 작업을 받아 실패로 닫는다 (테스트 워크스페이스 전용 키)
  for (let i = 0; i < 5; i++) {
    const r = await api('GET', '/api/ext/jobs?claim=1', null, { 'x-posendy-ext': 'ci-cleanup' }).catch(() => null);
    const job = r?.body?.job;
    if (!job) break;
    await api('POST', `/api/ext/jobs/${encodeURIComponent(job.id)}`, { status: 'failed', error: 'CI 테스트 정리' }).catch(() => null);
  }
  await ctx.close();
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ label, createdPostId, results }, null, 2));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과 (${label})`);
  process.exitCode = failed.length ? 1 : 0;
}
