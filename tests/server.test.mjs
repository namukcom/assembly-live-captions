import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createApp } from '../server.mjs';

const day = '2026-10-14', at = `${day}T08:00:00Z`, source = 'wss://example.test';
const raw = (segment, text, final = true) => JSON.stringify({ segment, 'segment-offset': segment * 100,
  transcript: text, final });

async function start(t, options = {}) {
  const app = createApp({ filename: ':memory:', collect: false, source, ...options });
  const address = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function sse(base, since, lastId) {
  const abort = new AbortController();
  const response = await fetch(`${base}/api/events?date=${day}&since=${since}`, {
    signal: abort.signal, headers: lastId === undefined ? {} : { 'Last-Event-ID': String(lastId) },
  });
  const reader = response.body.getReader();
  let buffer = '';
  return {
    async next(name) {
      while (true) {
        const index = buffer.indexOf('\n\n');
        if (index !== -1) {
          const block = buffer.slice(0, index); buffer = buffer.slice(index + 2);
          if (block.includes(`event: ${name}\n`)) return JSON.parse(block.split('\n').find(line => line.startsWith('data: ')).slice(6));
        } else {
          const chunk = await reader.read();
          if (chunk.done) throw Error('Stream ended');
          buffer += new TextDecoder().decode(chunk.value);
        }
      }
    },
    close() { abort.abort(); reader.cancel().catch(() => {}); },
  };
}

test('기록 스냅샷을 불러오는 동안의 수정도 SSE로 이어받고 재접속 공백을 복구한다', { timeout: 10000 }, async t => {
  const { app, base } = await start(t);
  app.store.ingest(raw(1, '초안'), source, at);
  const snapshot = await (await fetch(`${base}/api/captions?date=${day}`)).json();
  assert.equal(snapshot.cursor, 1);
  const missedDuringLoad = app.store.ingest(raw(2, '불러오는 동안 추가된 문장', true), source, at);
  const stream = await sse(base, snapshot.cursor); t.after(() => stream.close());
  const replay = await stream.next('caption');
  assert.equal(replay.caption.id, missedDuringLoad.caption.id);
  assert.equal(replay.caption.text, '불러오는 동안 추가된 문장'); assert.equal(replay.cursor, missedDuringLoad.cursor);
  const live = app.store.ingest(raw(3, '새 문장'), source, at); app.collector.onEvent(live);
  assert.equal((await stream.next('caption')).caption.text, '새 문장');
  stream.close();
  const missed = app.store.ingest(raw(4, '화면을 닫은 동안 저장'), source, at);
  const resumed = await sse(base, 0, live.cursor); t.after(() => resumed.close());
  assert.equal((await resumed.next('caption')).cursor, missed.cursor);
});

test('재접속 시 이전 문장의 수정본을 원래 ID와 새 변경 순번으로 전달한다', { timeout: 10000 }, async t => {
  const { app, base } = await start(t);
  const first = app.store.ingest(raw(1, '첫 확정본'), source, at);
  app.store.ingest(raw(2, '다음 문장'), source, at);
  const before = app.store.cursor();
  const revised = app.store.ingest(raw(1, '수정된 확정본'), source, at);
  assert.equal(revised.caption.id, first.caption.id);
  assert.ok(revised.cursor > before);
  const added = app.store.ingest(raw(3, '새 문장'), source, at);

  const page = await (await fetch(`${base}/api/captions?date=${day}&since=${before}&limit=1`)).json();
  assert.deepEqual(page.rows.map(row => [row.id, row.text]), [[first.caption.id, revised.caption.text]]);
  assert.equal(page.next, revised.cursor);
  assert.equal(page.hasMore, true);
  const next = await (await fetch(`${base}/api/captions?date=${day}&since=${page.next}&mode=raw`)).json();
  assert.deepEqual(next.rows.map(row => row.id), [added.caption.id]);

  const stream = await sse(base, 0, before); t.after(() => stream.close());
  const replay = await stream.next('caption');
  assert.equal(replay.caption.id, first.caption.id);
  assert.equal(replay.caption.text, revised.caption.text);
  assert.equal(replay.cursor, revised.cursor);
  assert.equal((await stream.next('caption')).cursor, added.cursor);
});

test('오늘 기록, TXT 저장, JSON 제거, 잘못된 요청과 오디오 비중계 경로를 확인한다', async t => {
  const { app, base } = await start(t);
  app.store.ingest(raw(1, '초안', false), source, at);
  app.store.ingest(raw(1, '확정 문장', true), source, at);
  app.store.ingest(raw(2, '아직 작성 중', false), source, at);
  const final = await (await fetch(`${base}/api/captions?date=${day}&mode=final&limit=1`)).json();
  assert.equal(final.rows.length, 1); assert.equal(final.rows[0].text, '확정 문장');
  const txt = await (await fetch(`${base}/api/export?date=${day}&mode=final`)).text();
  assert.equal(txt.trim(), '확정 문장'); assert.ok(!txt.includes(at));
  assert.equal((await fetch(`${base}/api/export?date=${day}&format=json`)).status, 400);
  assert.equal((await fetch(`${base}/api/captions?date=2026-02-30`)).status, 400);
  assert.equal((await fetch(`${base}/api/captions?limit=9999`)).status, 400);
  assert.equal((await fetch(`${base}/api/audio`)).status, 404);
  assert.equal((await fetch(`${base}/data/captions.sqlite`)).status, 404);
  const htmlRes = await fetch(base);
  const html = await htmlRes.text(); assert.ok(html.includes('color-scheme:dark'));
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  assert.ok(htmlRes.headers.get('etag'));
  const cachedRes = await fetch(base, { headers: { 'If-None-Match': htmlRes.headers.get('etag') } });
  assert.equal(cachedRes.status, 304);
  const script = await fetch(`${base}/client.mjs`); assert.equal(script.status, 200);
});

test('오늘 방송이 없고 원본 주소가 없는 채널도 채널 ID로 과거 자막을 연다', async t => {
  let listCalls = 0;
  const app = createApp({ filename: ':memory:', collect: false,
    liveListUrl: 'https://assembly.webcast.go.kr/main/service/live_list.asp',
    fetchImpl: async () => { listCalls++; return { ok: true, json: async () => ({ xlist: [] }) }; } });
  app.channelManager.items.set('33', { id: '33', name: '복지위', onAir: false,
    statusText: '생중계 없음', source: null, historySources: [] });
  app.store.ingest(raw(1, '저장된 복지위 자막'), source, at, '33');
  const address = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;
  const response = await fetch(`${base}/api/captions?channel=33&date=${day}`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).rows.map(row => row.text), ['저장된 복지위 자막']);
  await fetch(`${base}/api/channels?refresh=1`);
  await fetch(`${base}/api/channels?refresh=1`);
  assert.equal(listCalls, 1, '연속 수동 새로고침 요청은 쿨다운 동안 한 번만 외부 목록을 호출한다');
});

test('Playback 목록은 실제 저장된 날짜와 채널을 제공하고 지난 채널 기록을 연다', async t => {
  const { app, base } = await start(t, { liveListUrl: 'https://example.test/live-list' });
  app.store.rememberChannelMeta({ channelId: '45', name: '행안위' });
  app.store.ingest(raw(1, '오늘 방송 목록에 없는 채널의 기록'), source, at, '45');
  app.store.ingest(raw(1, '다른 날짜의 기록'), source, '2026-10-13T08:00:00Z', '25');
  for (const [scheduleCode, subject] of [['am', '오전 안건 [10:00]'], ['duplicate', '오전 안건'], ['pm', '오후 안건'], ['blank', '']]) {
    app.store.rememberChannelMeta({ channelId: '45', scheduleCode, subject, scheduled: true, at });
  }
  app.store.rememberChannelMeta({ channelId: '45', subject: '전날 안건', scheduled: true, at: '2026-10-13T08:00:00Z' });
  app.store.rememberChannelSource('45', source);
  app.store.ingest(raw(2, '이전 DB에서 이어받은 기록'), source, at);

  const dates = await (await fetch(`${base}/api/playback`)).json();
  assert.deepEqual(dates.dates, [day, '2026-10-13']);
  const selection = await (await fetch(`${base}/api/playback?date=${day}`)).json();
  assert.deepEqual(selection.channels, [{ id: '45', name: '행안위', count: 2, subjects: ['오전 안건', '오후 안건'] }]);
  const older = await (await fetch(`${base}/api/playback?date=2026-10-13`)).json();
  assert.deepEqual(older.channels, [{ id: '25', name: '25', count: 1, subjects: [] }]);
  const committees = await (await fetch(`${base}/api/playback?group=channel`)).json();
  assert.deepEqual(committees.channels, [{ id: '25', name: '25' }, { id: '45', name: '행안위' }]);
  const committeeDates = await (await fetch(`${base}/api/playback?channel=45`)).json();
  assert.deepEqual(committeeDates.dates, [{ day, subjects: ['오전 안건', '오후 안건'] }]);
  const history = await fetch(`${base}/api/captions?channel=45&date=${day}`);
  assert.equal(history.status, 200);
  assert.equal((await history.json()).rows.length, 2);
  assert.equal((await fetch(`${base}/api/export?channel=45&date=${day}`)).status, 200);
  assert.equal((await fetch(`${base}/api/events?channel=45&date=${day}`)).status, 404);
});

test('단일 채널 Playback도 안건 목록을 반환한다', async t => {
  const { app, base } = await start(t);
  app.store.ingest(raw(1, '단일 채널 기록'), source, at);
  const response = await fetch(`${base}/api/playback?date=${day}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    day,
    channels: [{ id: 'default', name: '방송', count: 1, subjects: [] }],
  });
  const committees = await (await fetch(`${base}/api/playback?group=channel`)).json();
  assert.deepEqual(committees.channels, [{ id: 'default', name: '방송' }]);
  const dates = await (await fetch(`${base}/api/playback?channel=default`)).json();
  assert.deepEqual(dates.dates, [{ day, subjects: [] }]);
});

test('Playback은 3시간 미만의 자정 이후 자막을 회의 시작일에만 표시한다', async t => {
  const { app, base } = await start(t, { liveListUrl: 'https://example.test/live-list' });
  const meetingDay = '2026-10-20', nextDay = '2026-10-21';
  const save = (id, date, time, text, segment = 1) =>
    app.store.ingest(raw(segment, text), source, `${date}T${time}+09:00`, id);
  app.store.rememberChannelSource('45', source);
  save('45', meetingDay, '23:50:00', '전날');
  save('', nextDay, '02:49:59.999', '자정 이후');
  save('45', nextDay, '05:40:00', '계속', 2);
  save('45', nextDay, '08:40:00', '정확히 3시간 뒤', 3);
  save('58', meetingDay, '22:30:00', '간격 확인 전');
  save('58', nextDay, '01:30:00', '간격 확인 후');
  save('25', meetingDay, '23:55:00', '이전 안건');
  save('25', nextDay, '00:10:00', '이전 안건 연장');
  save('25', nextDay, '00:40:00', '새 안건', 2);
  app.store.rememberChannelMeta({ channelId: '25', scheduleCode: 'old', subject: '이전 안건',
    scheduled: true, at: `${meetingDay}T22:00:00+09:00` });
  app.store.rememberChannelMeta({ channelId: '25', scheduleCode: 'old', subject: '이전 안건',
    scheduled: true, at: `${nextDay}T00:00:00+09:00` });
  app.store.rememberChannelMeta({ channelId: '25', scheduleCode: 'new', subject: '새 안건',
    scheduled: true, at: `${nextDay}T00:30:00+09:00` });
  save('65', meetingDay, '23:50:00', '이어지는 회의');
  save('65', nextDay, '00:10:00', '이어지는 자막');

  const get = async path => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const counts = async day => Object.fromEntries((await get('/api/playback?date='+day)).channels.map(c => [c.id, c.count]));
  assert.deepEqual(await counts(meetingDay), { 25: 2, 45: 3, 58: 1, 65: 2 });
  assert.deepEqual(await counts(nextDay), { 25: 1, 45: 1, 58: 1 });
  assert.deepEqual((await get('/api/playback?channel=25')).dates, [
    { day: nextDay, subjects: ['새 안건'] }, { day: meetingDay, subjects: ['이전 안건'] },
  ]);
  assert.deepEqual((await get('/api/playback?channel=65')).dates, [{ day: meetingDay, subjects: [] }]);
  const path = '/api/captions?channel=45&date='+meetingDay+'&playback=1&limit=2';
  const first = await get(path);
  const second = await get(path+'&after='+first.next);
  assert.equal(first.hasMore, true);
  assert.deepEqual([...first.rows, ...second.rows].map(row => row.text), ['전날', '자정 이후', '계속']);
  assert.equal(second.hasMore, false);
  assert.equal(first.rows[1].at, nextDay+'T02:49:59.999+09:00');
  const rawDay = await get('/api/captions?channel=65&date='+nextDay);
  assert.deepEqual(rawDay.rows.map(row => row.text), ['이어지는 자막']);
  const txt = await (await fetch(base+'/api/export?channel=45&date='+meetingDay+'&playback=1')).text();
  assert.match(txt, /2026-10-21 02:49/);
  assert.match(txt, /계속/);
  assert.doesNotMatch(txt, /정확히 3시간 뒤/);
});

test('이어진 자막만 있는 다음 날을 단일 채널 Playback 날짜 목록에서 제외한다', async t => {
  const { app, base } = await start(t);
  const get = async path => (await fetch(base + path)).json();
  app.store.ingest(raw(1, '자정 전'), source, '2026-10-20T23:55:00+09:00');
  assert.equal((await get('/api/playback?date=2026-10-20')).channels[0].count, 1);
  app.store.ingest(raw(1, '자정 후'), source, '2026-10-21T00:05:00+09:00');
  assert.deepEqual((await get('/api/playback')).dates, ['2026-10-20']);
  assert.equal((await get('/api/playback?date=2026-10-20')).channels[0].count, 2);
  assert.equal((await get('/api/captions?date=2026-10-20&playback=1')).rows.length, 2);
  app.store.ingest(raw(2, '3시간 뒤 자막'), source, '2026-10-21T03:05:00+09:00');
  assert.deepEqual((await get('/api/playback')).dates, ['2026-10-21', '2026-10-20']);
  assert.equal((await get('/api/playback?date=2026-10-21')).channels[0].count, 1);
});

test('GA는 ID가 없으면 삽입하지 않고 설정한 운영 도메인에서만 실행한다', async t => {
  const disabled = await start(t);
  const enabled = await start(t, { gaMeasurementId: 'G-59FNBCPP6F', gaHostname: 'captions.example.test' });
  for (const path of ['/', '/captions.html']) {
    const disabledHtml = await (await fetch(disabled.base + path)).text();
    assert.ok(!disabledHtml.includes('googletagmanager.com'));
    const html = await (await fetch(enabled.base + path)).text();
    const tags = [...html.matchAll(/<!-- Google tag \(gtag\.js\) -->\s*<script>([\s\S]*?)<\/script>/g)];
    assert.equal(tags.length, 1);
    for (const hostname of ['captions.example.test', 'soju.day', 'localhost', '127.0.0.1', 'fork.example.test']) {
      const scripts = [];
      const context = { location: { hostname }, document: {
        createElement: () => ({}), head: { appendChild: script => scripts.push(script) },
      } };
      context.window = context;
      runInNewContext(tags[0][1], context);
      if (hostname === 'captions.example.test') {
        assert.equal(scripts.length, 1);
        assert.equal(scripts[0].async, true);
        assert.equal(scripts[0].src, 'https://www.googletagmanager.com/gtag/js?id=G-59FNBCPP6F');
        assert.equal(context.dataLayer[1][0], 'config');
        assert.equal(context.dataLayer[1][1], 'G-59FNBCPP6F');
      } else {
        assert.equal(scripts.length, 0);
        assert.equal(context.dataLayer, undefined);
      }
    }
  }
});

test('GA 설정의 잘못된 값은 HTML에 삽입하기 전에 거부한다', () => {
  assert.throws(() => createApp({ filename: ':memory:', collect: false,
    gaMeasurementId: "G-X</script><script>alert(1)</script>" }), /GA_MEASUREMENT_ID/);
  assert.throws(() => createApp({ filename: ':memory:', collect: false,
    gaMeasurementId: 'G-59FNBCPP6F', gaHostname: 'https://soju.day/' }), /GA_HOSTNAME/);
});
