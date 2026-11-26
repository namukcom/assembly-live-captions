import { initMedia, isLiveChannel, isPlayableChannel, canReceiveCaptions } from './media.mjs';
import { parseCaption, segmentKey, seoulSlot, captionSlot } from './lib/caption-format.mjs';

const $ = id => document.getElementById(id);
const channelStorageKey = 'assembly-caption-channel';
let config, mediaController, stream, loadAbort, reconnectTimer = null, generation = 0, wantsLive = true, loading = false, bufferingLive = false;
let collectorState = 'connecting', followFrame = null, renderFrame = null, layoutFrame = null;
let captions = new Map(), records = new Map(), segmentIds = new Map(), lastServerCursor = 0, nextLiveId = 1, nextRecordId = 1;
let articles = new Map(), rawArticles = new Map(), dirtyStructure = true;
let orderedCaptions = null, finalCaptions = null, orderedRecords = null, renderedRows = null, renderedCount = 0, renderedSlot = null, latestArticle = null;
const pendingCaptionUpdates = new Set(), pendingRecordUpdates = new Set(), layoutHeights = new Map();
let channels = [], channelId = '', preferredChannelId = '', viewDay = '';
let channelOptionsKey = '', refreshingChannels = null, channelRefreshRequest, refreshDeferred = false;
let chromeTimer = null;
let keyboardNavigation = false;
let playbackMode = false, playbackRequest, playbackDay = '', playbackChannel = '', archiveChannels = [];
let playbackOrder = 'date', playbackCommittees = [], archivedCommitteeDays = [];
let captionLoadError = false, searchContext = false, searchMatches = [], activeMatchId = null, activeMatchNode = null;
const highlighted = new WeakMap();
const weekdayFormatter = new Intl.DateTimeFormat('ko-KR', { weekday: 'short', timeZone: 'UTC' });

function selectedChannel() { return (playbackMode ? archiveChannels : channels).find(channel => channel.id === channelId) ?? null; }
function selectedDay() { return playbackMode ? playbackDay : config?.today || ''; }

function playbackDateLabel(day) {
  // The server sends a Korean calendar date. UTC keeps its weekday independent of the browser time zone.
  return `${day} (${weekdayFormatter.format(new Date(day))})`;
}

function playbackChannelLabel({ name, subjects = [] }) {
  if (!subjects.length) return `${name} · 안건명 없음`;
  const more = subjects.length > 1 ? ` 외 ${subjects.length - 1}건` : '';
  return `${name} · ${subjects[0]}${more}`;
}

function keepChromeVisible() {
  if (chromeTimer !== null) window.clearTimeout?.(chromeTimer);
  chromeTimer = null;
  document.body.classList.remove('chrome-hidden');
}

function canAutoHideChrome() {
  return Boolean(!playbackMode && wantsLive && !loading && selectedChannel() && config &&
    collectorState === 'connected' && !$('source-settings').open &&
    $('search-panel').hidden && !(keyboardNavigation &&
      ['channel', 'mode', 'onair-view', 'playback-view'].some(id => $(id) === document.activeElement)));
}

function revealChrome() {
  keepChromeVisible();
  if (!canAutoHideChrome() || !window.setTimeout) return;
  chromeTimer = window.setTimeout(() => {
    chromeTimer = null;
    if (canAutoHideChrome()) document.body.classList.add('chrome-hidden');
  }, 3500);
}

function controlState(message) {
  const playable = !playbackMode && canReceiveCaptions(selectedChannel());
  $('connect').checked = wantsLive && playable;
  $('connect').disabled = !playable;
  if (message) $('status').textContent = message;
}

function updateStatus() {
  const channel = selectedChannel();
  if (!channel) { controlState(channels.length ? '채널 정보를 선택해 주세요.' : '오늘 중계 예정인 위원회가 없습니다.'); return; }
  if (loading) { controlState('저장된 자막 불러오는 중'); return; }
  if (playbackMode) return;
  if (!canReceiveCaptions(channel)) {
    controlState(`${channel.name} · ${channel.statusText || (channel.onAir ? '재생 주소 확인 중' : '현재 방송 중이 아님')} · 저장 기록 보기`); return;
  }
  if (!wantsLive) { controlState('화면 수신 일시정지 · 서버 수집은 계속됩니다.'); return; }
  const label = { connected: '서버 수집 중', connecting: '수집 서버 연결 중',
    reconnecting: '수집 서버 재연결 중', stopped: '수집 서버 중지' }[collectorState] || '서버 상태 확인 중';
  controlState(`실시간 수신 중 · ${label}`);
}

function syncLayout() {
  if (layoutFrame !== null) return;
  layoutFrame = requestAnimationFrame(() => {
    layoutFrame = null;
    const panel = $('media-panel');
    const heights = [
      ['--toolbar-height', Math.ceil(document.querySelector('.controls').getBoundingClientRect().height)],
      ['--header-height', Math.ceil(document.querySelector('.top-panel').getBoundingClientRect().height)],
      ['--video-height', panel.hidden ? 0 : Math.ceil(panel.getBoundingClientRect().height)],
    ];
    for (const [name, height] of heights) if (layoutHeights.get(name) !== height) {
      layoutHeights.set(name, height);
      document.documentElement.style.setProperty(name, `${height}px`);
    }
    followLatest();
  });
}

function followLatest() {
  if (followFrame !== null) return;
  followFrame = requestAnimationFrame(() => {
    followFrame = null;
    if (playbackMode || !$('follow').checked || $('search').value.trim()) return;
    const latest = latestArticle;
    if (!latest) return;
    const scroller = $('caption-scroller');
    const bottom = scroller.getBoundingClientRect().bottom - 12;
    const top = Math.max(0, scroller.scrollTop + latest.getBoundingClientRect().bottom - bottom);
    if (Math.abs(top - scroller.scrollTop) >= 1) scroller.scrollTo({ top, behavior: 'auto' });
  });
}

function cleanRows(mode = $('mode').value) {
  orderedCaptions ??= [...captions.values()].sort((a, b) => a._time - b._time);
  if (mode !== 'final') return orderedCaptions;
  return finalCaptions ??= orderedCaptions.filter(row => row.final !== false);
}

function visibleRows() {
  if ($('mode').value !== 'raw') return cleanRows();
  return orderedRecords ??= [...records.values()].filter(row => row.text.trim()).sort((a, b) => a._time - b._time);
}

function renderCaptionText(article, text, pattern) {
  const query = pattern?.source || '';
  if (article.textContent === text && (highlighted.get(article) || '') === query) return;
  highlighted.set(article, query);
  if (!pattern || text.search(pattern) < 0) { article.textContent = text; return; }
  const fragment = document.createDocumentFragment();
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > end) fragment.append(document.createTextNode(text.slice(end, match.index)));
    const mark = document.createElement('mark'); mark.textContent = match[0]; fragment.append(mark);
    end = match.index + match[0].length;
  }
  if (end < text.length) fragment.append(document.createTextNode(text.slice(end)));
  article.replaceChildren(fragment);
}

function syncSearchResults(query = $('search').value.trim()) {
  const index = searchMatches.findIndex(row => row.id === activeMatchId);
  activeMatchId = searchMatches[Math.max(0, index)]?.id ?? null;
  const nodes = $('mode').value === 'raw' ? rawArticles : articles;
  const node = nodes.get(activeMatchId) || null;
  if (activeMatchNode !== node) {
    activeMatchNode?.classList.remove('search-active');
    node?.classList.add('search-active');
    activeMatchNode = node;
  }
  $('search-nav').hidden = !query;
  const label = searchMatches.length ? `${Math.max(0, index) + 1} / ${searchMatches.length}개 결과` : '검색 결과 없음';
  if ($('search-result-status').textContent !== label) $('search-result-status').textContent = label;
  $('search-prev').disabled = $('search-next').disabled = searchMatches.length < 2;
  $('search-context').disabled = !searchMatches.length;
  const contextLabel = searchContext ? '검색 결과만 보기' : '문맥 보기';
  if ($('search-context').textContent !== contextLabel) $('search-context').textContent = contextLabel;
}

function scrollToMatch() { activeMatchNode?.scrollIntoView?.({ block: 'center', inline: 'nearest' }); }

function moveSearchMatch(step) {
  if (!searchMatches.length) return;
  const index = searchMatches.findIndex(row => row.id === activeMatchId);
  activeMatchId = searchMatches[(index + step + searchMatches.length) % searchMatches.length].id;
  syncSearchResults(); scrollToMatch();
}

function toggleSearchContext(id = activeMatchId) {
  if (id === null) return;
  activeMatchId = id;
  searchContext = !searchContext;
  dirtyStructure = true;
  render(); scrollToMatch();
}

function render() {
  if (renderFrame !== null) { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(renderFrame); renderFrame = null; }
  const query = $('search').value.trim();
  const pattern = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : null;
  const sourceRows = visibleRows();
  searchMatches = pattern ? sourceRows.filter(row => row.text.search(pattern) !== -1) : [];
  const filtered = pattern && !searchContext;
  const rows = filtered ? searchMatches : sourceRows;
  const samePrefix = rows === renderedRows || (query && rows.length >= renderedCount &&
    rows.every((row, index) => index >= renderedCount || row === renderedRows?.[index]));
  const rebuild = dirtyStructure || !samePrefix || rows.length < renderedCount;
  for (const [pending, nodes, data] of [[pendingCaptionUpdates, articles, captions], [pendingRecordUpdates, rawArticles, records]]) {
    for (const id of pending) {
      const article = nodes.get(id), row = data.get(id);
      if (article && row) renderCaptionText(article, row.text, pattern);
    }
    pending.clear();
  }
  const matchCount = searchMatches.length;
  if (rebuild || rows.length > renderedCount) {
    const fragment = document.createDocumentFragment();
    let prevSlot = rebuild ? null : renderedSlot;
    if (rebuild) latestArticle = null;
    const nodes = $('mode').value === 'raw' ? rawArticles : articles;
    for (let index = rebuild ? 0 : renderedCount; index < rows.length; index++) {
      const row = rows[index];
      const slot = captionSlot(row.at, playbackMode ? playbackDay : null, row._slot ??= seoulSlot(row.at));
      const isOvernight = slot?.length > 5;
      if (slot && slot !== prevSlot && (isOvernight || (!filtered && prevSlot))) {
        const divider = document.createElement('p');
        divider.className = 'time-divider';
        divider.textContent = `─── ${slot} ───`;
        fragment.append(divider);
      }
      if (slot && (!filtered || isOvernight)) prevSlot = slot;
      let article = nodes.get(row.id);
      if (!article) {
        article = document.createElement('article');
        nodes.set(row.id, article);
      }
      renderCaptionText(article, row.text, pattern);
      article.classList.toggle('search-result', Boolean(filtered));
      article.onclick = filtered ? () => toggleSearchContext(row.id) : null;
      fragment.append(article);
      latestArticle = article;
    }
    if (!rows.length) {
      const paragraph = document.createElement('p'); paragraph.className = 'note'; paragraph.style.padding = '20px';
      paragraph.textContent = loading ? '저장된 자막을 불러오고 있습니다.' : captionLoadError ? '이 기록의 자막을 불러오지 못했습니다.' :
        query ? '검색 결과가 없습니다.' :
        !selectedChannel() ? (playbackMode ? '날짜와 위원회를 선택해 저장 자막을 볼 수 있습니다.' : '오늘 표시할 위원회가 없습니다.') :
        $('mode').value === 'final' ? '완성된 자막이 아직 없습니다.' : '이 채널에 저장된 자막이 아직 없습니다.';
      fragment.append(paragraph);
    }
    if (rebuild || renderedCount === 0) $('rows').replaceChildren(fragment);
    else $('rows').append(fragment);
    renderedRows = rows; renderedCount = rows.length; renderedSlot = prevSlot;
    dirtyStructure = !rows.length;
  }
  const channel = selectedChannel();
  const day = viewDay || selectedDay();
  let summary = playbackMode ? '' : 'ON AIR 채널 없음';
  if (channel) {
    summary = playbackMode ? `${playbackDateLabel(day)} · ${channel.name}` : `${day} · ${channel.name} · ${captions.size}개 자막`;
    if (query) summary += ` · 검색 ${matchCount}개`;
  }
  if ($('count').textContent !== summary) $('count').textContent = summary;
  const agenda = $('playback-agenda');
  const subject = playbackMode ? (channel?.subjects || []).join(' · ') : '';
  if (agenda.textContent !== subject) agenda.textContent = subject;
  if (agenda.hidden !== !subject) agenda.hidden = !subject;
  syncSearchResults(query);
  mediaController?.setCaptions(sourceRows, {
    live: Boolean(!playbackMode && config && day === config.today),
  });
  followLatest();
}

function scheduleRender() {
  if (renderFrame !== null) return;
  const frame = requestAnimationFrame(() => { if (renderFrame === frame) { renderFrame = null; render(); } });
  renderFrame = frame;
}

function applyCaption(row) {
  if (!row || (row.day && viewDay && row.day !== viewDay)) return;
  const key = playbackMode ? null : row.k;
  if (key && segmentIds.has(key)) {
    row.id = segmentIds.get(key);
  } else if (key && captions.get(row.id)?.k && captions.get(row.id).k !== key) {
    row.id = nextLiveId++;
  }
  if (row.id >= nextLiveId) nextLiveId = row.id + 1;
  if (key) segmentIds.set(key, row.id);
  const old = captions.get(row.id);
  if (!old || old.revision === undefined || row.revision === undefined || old.revision <= row.revision) {
    row._time = old?._time ?? Date.parse(row.at);
    if (old) {
      const membershipChanged = (old.final !== false) !== (row.final !== false);
      Object.assign(old, row);
      if (membershipChanged) finalCaptions = old.final !== false ? appendOrdered(finalCaptions, old) : null;
    } else {
      captions.set(row.id, row);
      orderedCaptions = appendOrdered(orderedCaptions, row);
      if (row.final !== false) finalCaptions = appendOrdered(finalCaptions, row);
    }
    if (articles.has(row.id)) pendingCaptionUpdates.add(row.id);
  }
}

function appendOrdered(rows, row) {
  if (!rows || !Number.isFinite(row._time) || (rows.length && row._time < rows.at(-1)._time)) return null;
  rows.push(row); return rows;
}

function applyRecord(row) {
  if (!row || (row.day && viewDay && row.day !== viewDay)) return;
  if (row.id >= nextRecordId) nextRecordId = row.id + 1;
  const old = records.get(row.id);
  if (!old && !row.text.trim()) return;
  row._time = Date.parse(row.at); row._slot = seoulSlot(row.at);
  if (old) {
    const membershipChanged = Boolean(old.text.trim()) !== Boolean(row.text.trim());
    const timeChanged = old._time !== row._time;
    Object.assign(old, row);
    if (membershipChanged || timeChanged) orderedRecords = null;
  } else {
    records.set(row.id, row);
    if (row.text.trim()) orderedRecords = appendOrdered(orderedRecords, row);
  }
  if (rawArticles.has(row.id)) pendingRecordUpdates.add(row.id);
}

function handleLiveMessage(raw, fromBuffer = false) {
  const text = String(raw ?? '');
  if ($('mode').value === 'raw') {
    let rawItem = null;
    try { rawItem = JSON.parse(text); } catch {}
    if (rawItem && typeof rawItem === 'object' && ('record' in rawItem || 'id' in rawItem)) {
      const rec = rawItem.record ?? rawItem;
      applyRecord({ id: rec.id ?? nextRecordId++, at: rec.at ?? new Date().toISOString(), text: rec.text ?? '' });
      if (!('segment' in rawItem) && !('caption' in rawItem)) return;
    }
  }
  const parsed = parseCaption(text);
  if (!parsed) return;
  const k = segmentKey(parsed.offset, parsed.segment);
  let id = k ? segmentIds.get(k) : undefined;
  const existing = id !== undefined ? captions.get(id) : undefined;
  if (fromBuffer && existing && existing.final !== false && parsed.final === false) return;
  if (id === undefined) {
    id = nextLiveId++;
    if (k) segmentIds.set(k, id);
  }
  const at = existing?.at ?? parsed.at ?? new Date().toISOString();
  applyCaption({ id, k, text: parsed.text, final: parsed.final !== false, at });
  if ($('mode').value === 'raw') {
    applyRecord({ id: nextRecordId++, at: parsed.at ?? new Date().toISOString(), text: parsed.text });
  }
}

async function getJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw Error(`서버 요청 실패 (${response.status})`);
  return response.json();
}

function closeStream() {
  bufferingLive = false;
  if (reconnectTimer !== null) { window.clearTimeout?.(reconnectTimer); reconnectTimer = null; }
  if (!stream) return;
  const current = stream;
  stream = null;
  current.onopen = current.onmessage = current.onerror = current.onclose = null;
  current.close?.();
}

function openStream(token, buffered) {
  const channel = selectedChannel();
  if (playbackMode || !wantsLive || token !== generation || !channelId || !canReceiveCaptions(channel)) return;
  bufferingLive = Boolean(buffered);
  const current = new WebSocket(channel.source, 'echo-protocol');
  stream = current;
  current.onopen = () => {
    if (stream !== current || token !== generation) return;
    collectorState = 'connected';
    updateStatus();
    if (!loading) revealChrome();
  };
  current.onmessage = event => {
    if (stream !== current || token !== generation) return;
    if (loading || bufferingLive) { buffered?.push(event.data); return; }
    handleLiveMessage(event.data, false);
    scheduleRender();
  };
  current.onerror = () => {
    if (stream === current && wantsLive) {
      collectorState = 'reconnecting';
      keepChromeVisible();
      controlState('화면 연결 복구 중 · 서버 기록은 계속 저장됩니다.');
    }
  };
  current.onclose = () => {
    if (stream !== current || token !== generation || !wantsLive) return;
    stream = null;
    bufferingLive = false;
    collectorState = 'reconnecting';
    keepChromeVisible();
    controlState('화면 연결 복구 중 · 서버 기록은 계속 저장됩니다.');
    if (window.setTimeout) {
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (wantsLive && token === generation) resumeView();
      }, 2000);
    }
  };
}

async function fetchCaptionPages(mode, token, since = null) {
  const changes = since !== null;
  const cursorParam = changes ? 'since' : 'after';
  const scope = playbackMode ? '&playback=1' : '';
  let position = since ?? 0;
  while (true) {
    const page = await getJson(`/api/captions?channel=${encodeURIComponent(channelId)}&date=${encodeURIComponent(selectedDay())}&mode=${mode}&${cursorParam}=${position}&limit=1000${scope}`, { signal: loadAbort.signal });
    if (token !== generation) return false;
    if (!changes && position === 0) {
      viewDay = page.day;
      // Keep the first page's cursor so edits during snapshot pagination can be replayed.
      lastServerCursor = page.cursor;
    }
    for (const row of page.rows) mode === 'raw' ? applyRecord(row) : applyCaption(row);
    if (changes) lastServerCursor = page.hasMore ? page.next : Math.max(page.next, page.cursor);
    if (!page.hasMore) return true;
    position = page.next;
  }
}

async function resumeView() {
  if (playbackMode) return;
  if (!channelId || loading || !viewDay || viewDay !== selectedDay()) return loadView();
  const token = ++generation;
  closeStream(); loadAbort?.abort(); loadAbort = new AbortController();
  const buffered = [];
  openStream(token, buffered);
  updateStatus();
  try {
    const mode = $('mode').value === 'raw' ? 'raw' : 'clean';
    const completed = await fetchCaptionPages(mode, token, lastServerCursor);
    if (!completed) return;
    bufferingLive = false;
    for (const raw of buffered) handleLiveMessage(raw, true);
    buffered.length = 0;
    updateStatus(); render(); revealChrome();
  } catch (error) {
    if (token !== generation || error.name === 'AbortError') return;
    bufferingLive = false;
    for (const raw of buffered) handleLiveMessage(raw, true);
    buffered.length = 0;
    updateStatus(); render();
  }
}

async function loadView() {
  keepChromeVisible();
  const token = ++generation;
  closeStream(); loadAbort?.abort(); loadAbort = new AbortController();
  captionLoadError = false; viewDay = '';
  if (playbackMode) $('playback-retry').hidden = true;
  captions = new Map(); records = new Map(); segmentIds = new Map(); lastServerCursor = 0; nextLiveId = 1; nextRecordId = 1;
  articles = new Map(); rawArticles = new Map(); dirtyStructure = true;
  orderedCaptions = finalCaptions = orderedRecords = renderedRows = null; renderedCount = 0; renderedSlot = null; latestArticle = null;
  pendingCaptionUpdates.clear(); pendingRecordUpdates.clear();
  $('txt').disabled = !channelId;
  if (!channelId) { loading = false; updateStatus(); render(); return; }
  loading = true; updateStatus(); render();
  const buffered = [];
  openStream(token, buffered);
  try {
    const mode = $('mode').value === 'raw' ? 'raw' : 'clean';
    const completed = await fetchCaptionPages(mode, token);
    if (!completed) return;
    bufferingLive = false;
    for (const raw of buffered) handleLiveMessage(raw, true);
    buffered.length = 0;
    loading = false; updateStatus(); render(); revealChrome();
  } catch (error) {
    if (token !== generation || error.name === 'AbortError') return;
    closeStream();
    loading = false; captionLoadError = true;
    if (playbackMode) $('playback-retry').hidden = false;
    controlState('채널 자막을 불러오지 못했습니다.'); render();
  }
}

function channelBullet(channel) {
  if (isLiveChannel(channel)) return '⬤';
  const state = (channel.statusText || '').replace(/\s/g, '');
  if (state.includes('계속예정')) return '▷';
  if (state.includes('예정')) return '◷';
  if (/중지|정회/.test(state)) return 'Ⅱ';
  if (/종료|산회|폐회/.test(state)) return '✓';
  return '○';
}

function renderChannelOptions() {
  const options = channels.map(channel => {
    const state = isLiveChannel(channel) ? 'ON AIR' : channel.statusText || '종료';
    return [channel.id, `${channelBullet(channel)} ${channel.name} · ${state}${channel.subject ? ` · ${channel.subject}` : ''}`];
  });
  const key = JSON.stringify(options);
  if (key !== channelOptionsKey) {
    const fragment = document.createDocumentFragment();
    for (const [id, label] of options) {
      const option = document.createElement('option'); option.value = id; option.textContent = label;
      fragment.append(option);
    }
    $('channel').replaceChildren(fragment); channelOptionsKey = key;
  }
  $('channel').value = channelId;
  $('channel').disabled = channels.length === 0;
}

function activateChannel(id) {
  keepChromeVisible();
  channelId = id;
  if (id) {
    preferredChannelId = id;
    try { window.localStorage?.setItem(channelStorageKey, id); } catch {}
  }
  const channel = selectedChannel();
  $('channel').value = id;
  $('source-url').value = channel?.source || '';
  $('audio-url').value = isPlayableChannel(channel) ? channel.audioUrl : '';
  mediaController?.setSource(channel);
  collectorState = channel?.collector?.state || 'connecting';
  loadView();
}

function setOptions(select, options, selected) {
  const fragment = document.createDocumentFragment();
  for (const [value, label] of options) {
    const option = document.createElement('option'); option.value = value; option.textContent = label;
    fragment.append(option);
  }
  select.replaceChildren(fragment);
  select.value = selected;
  select.disabled = options.length === 0;
}

function selectPlaybackChannel(id) {
  playbackChannel = channelId = id;
  $('playback-channel').value = id;
  $('caption-scroller').scrollTo({ top: 0, behavior: 'auto' });
  loadView();
}

function selectCommitteeDate(day) {
  const date = archivedCommitteeDays.find(item => item.day === day);
  const committee = playbackCommittees.find(item => item.id === $('playback-channel').value);
  playbackDay = date?.day || '';
  archiveChannels = date && committee ? [{ ...committee, subjects: date.subjects }] : [];
  selectPlaybackChannel(archiveChannels[0]?.id || '');
}

function switchPlaybackOrder(order) {
  if (!playbackMode || playbackOrder === order) return;
  playbackOrder = order;
  const committeeFirst = order === 'committee';
  $('playback-by-date').setAttribute('aria-pressed', String(!committeeFirst));
  $('playback-by-committee').setAttribute('aria-pressed', String(committeeFirst));
  const dateField = $('playback-date-field'), channelField = $('playback-channel-field');
  $('playback-filters').replaceChildren(...(committeeFirst ? [channelField, dateField] : [dateField, channelField]));
  loadPlayback(); syncLayout();
}

async function loadPlayback(primary = '') {
  playbackRequest?.abort();
  const request = playbackRequest = new AbortController();
  const status = $('playback-status');
  const dateSelect = $('playback-date'), channelSelect = $('playback-channel');
  const committeeFirst = playbackOrder === 'committee';
  const primarySelect = committeeFirst ? channelSelect : dateSelect;
  const secondarySelect = committeeFirst ? dateSelect : channelSelect;
  status.textContent = '저장 기록 목록 불러오는 중';
  if (!primary) setOptions(primarySelect, [], '');
  setOptions(secondarySelect, [], '');
  archiveChannels = []; archivedCommitteeDays = []; channelId = '';
  loadView();
  try {
    if (!primary) {
      const catalog = await getJson(committeeFirst ? '/api/playback?group=channel' : '/api/playback', { signal: request.signal });
      if (request.signal.aborted) return;
      if (committeeFirst) {
        playbackCommittees = catalog.channels;
        const options = playbackCommittees.map(({ id, name }) => [id,
          playbackCommittees.some(other => other.id !== id && other.name === name) ? `${name} · 채널 ${id}` : name,
        ]);
        primary = playbackCommittees.find(channel => channel.id === playbackChannel)?.id || playbackCommittees[0]?.id || '';
        setOptions(channelSelect, options, primary);
      } else {
        const { dates } = catalog;
        primary = dates.includes(playbackDay) ? playbackDay : dates[0] || '';
        setOptions(dateSelect, dates.map(day => [day, playbackDateLabel(day)]), primary);
      }
    }
    if (!primary) { status.textContent = '저장된 자막 기록이 없습니다.'; return; }
    const filter = committeeFirst ? 'channel' : 'date';
    const response = await getJson(`/api/playback?${filter}=${encodeURIComponent(primary)}`, { signal: request.signal });
    if (request.signal.aborted) return;
    if (committeeFirst) {
      archivedCommitteeDays = response.dates;
      const day = archivedCommitteeDays.find(item => item.day === playbackDay)?.day || archivedCommitteeDays[0]?.day || '';
      setOptions(dateSelect, archivedCommitteeDays.map(({ day, subjects }) => [day,
        playbackChannelLabel({ name: playbackDateLabel(day), subjects }),
      ]), day);
      status.textContent = archivedCommitteeDays.length ? '기록 날짜를 선택하세요.' : '이 위원회의 저장 기록이 없습니다.';
      selectCommitteeDate(day);
      return;
    }
    playbackDay = response.day;
    archiveChannels = response.channels;
    const id = archiveChannels.find(channel => channel.id === playbackChannel)?.id || archiveChannels[0]?.id || '';
    setOptions(channelSelect, archiveChannels.map(channel => [channel.id, playbackChannelLabel(channel)]), id);
    status.textContent = archiveChannels.length ? `${archiveChannels.length}개 위원회 기록` : '이 날짜에 저장된 자막이 없습니다.';
    selectPlaybackChannel(id);
  } catch {
    if (request.signal.aborted) return;
    status.textContent = '저장 기록 목록을 불러오지 못했습니다.';
    $('playback-retry').hidden = false;
  }
}

function switchView(archive) {
  if (!config || playbackMode === archive) return;
  playbackMode = archive;
  keepChromeVisible();
  document.body.classList.toggle('archive-view', archive);
  $('onair-view').setAttribute('aria-pressed', String(!archive));
  $('playback-view').setAttribute('aria-pressed', String(archive));
  $('onair-controls').hidden = archive;
  $('playback-controls').hidden = !archive;
  for (const id of ['live-toolbar', 'live-mode', 'live-follow', 'source-settings']) $(id).hidden = archive;
  resetSearch();
  if (archive) {
    mediaController?.stop(); mediaController?.setSource(null);
    $('mode').value = previousMode = 'clean';
    loadPlayback();
  } else {
    playbackRequest?.abort();
    const id = channels.find(channel => channel.id === preferredChannelId)?.id || channels.find(isLiveChannel)?.id || channels[0]?.id || '';
    activateChannel(id);
    refreshChannels(false, true);
  }
  syncLayout();
}

async function refreshChannels(manual = false, restart = false) {
  if (!manual && !restart && refreshingChannels) return refreshingChannels;
  channelRefreshRequest?.abort();
  const request = channelRefreshRequest = new AbortController();
  $('refresh-channels').disabled = manual;
  const task = (async () => {
    try {
      const data = await getJson(manual ? '/api/channels?refresh=1' : '/api/channels', { signal: request.signal });
      if (request.signal.aborted) return;
      const wasOnAir = isLiveChannel(selectedChannel());
      const previousCaptionReady = canReceiveCaptions(selectedChannel());
      const dayChanged = Boolean(data.today && data.today !== config.today);
      if (dayChanged) config.today = data.today;
      channels = data.channels.toSorted((left, right) =>
        Number(left.statusText?.trim() === '생중계 없음') - Number(right.statusText?.trim() === '생중계 없음'));
      if (playbackMode) return;
      const playable = channels.filter(isLiveChannel);
      const wantedId = channelId || preferredChannelId;
      const nextId = channels.find(channel => channel.id === wantedId)?.id || playable[0]?.id || channels[0]?.id || '';
      renderChannelOptions();
      const changed = nextId !== channelId;
      if (changed || !selectedChannel()) activateChannel(nextId);
      else {
        const channel = selectedChannel();
        $('channel').value = channelId;
        $('source-url').value = channel.source || '';
        const nextAudio = isPlayableChannel(channel) ? channel.audioUrl : '';
        $('audio-url').value = nextAudio;
        mediaController?.setSource(channel);
        collectorState = channel.collector?.state || collectorState; updateStatus();
        let reload = dayChanged || previousCaptionReady !== canReceiveCaptions(channel);
        if (!wasOnAir && isLiveChannel(channel)) {
          wantsLive = true; reload = true;
        }
        if (reload) {
          if (wantsLive && viewDay === selectedDay()) resumeView();
          else loadView();
        }
      }
      const refreshed = data.refreshedAt ? new Date(data.refreshedAt).toLocaleTimeString('ko-KR') : '방금';
      const onAirCount = playable.length;
      const scheduledCount = channels.filter(channel => channel.statusText?.trim() !== '생중계 없음').length;
      $('channel-refresh-status').textContent = data.lastError ? `목록 갱신 실패 · ${data.lastError}` :
        onAirCount ? `채널 목록 ${refreshed} 갱신 · ON AIR ${onAirCount}개` : `현재 ON AIR 없음 · 오늘 편성 채널 ${scheduledCount}개 · ${refreshed} 갱신`;
    } catch {
      if (!request.signal.aborted) $('channel-refresh-status').textContent = '채널 목록 갱신 실패 · 다시 시도하세요.';
    } finally {
      if (refreshingChannels === task) {
        refreshingChannels = null;
        channelRefreshRequest = null;
        $('refresh-channels').disabled = false;
      }
    }
  })();
  refreshingChannels = task;
  return task;
}

async function start() {
  try {
    config = await getJson('/api/config');
    try { preferredChannelId = window.localStorage?.getItem(channelStorageKey) || ''; } catch {}
    mediaController = initMedia($, { onLayout: syncLayout });
    await refreshChannels();
    window.setInterval?.(() => {
      if (document.visibilityState === 'hidden') { refreshDeferred = true; return; }
      refreshChannels();
    }, Math.max(10000, config.channelRefreshMs || 30000));
  } catch {
    wantsLive = false; controlState('서버 주소로 접속해 주세요. 연결하려면 자막 재생 스위치를 켜세요.');
  }
}

$('connect').onchange = () => {
  if (!$('connect').checked) { wantsLive = false; closeStream(); updateStatus(); keepChromeVisible(); }
  else { wantsLive = true; channelId ? resumeView() : refreshChannels(true); }
};
$('channel').onchange = () => {
  resetSearch();
  activateChannel($('channel').value);
};
$('refresh-channels').onclick = () => refreshChannels(true);
$('onair-view').onclick = () => switchView(false);
$('playback-view').onclick = () => switchView(true);
$('playback-by-date').onclick = () => switchPlaybackOrder('date');
$('playback-by-committee').onclick = () => switchPlaybackOrder('committee');
$('playback-date').onchange = () => {
  const day = $('playback-date').value;
  resetSearch();
  if (playbackOrder === 'committee') selectCommitteeDate(day);
  else loadPlayback(day);
};
$('playback-channel').onchange = () => {
  const id = $('playback-channel').value;
  resetSearch();
  if (playbackOrder === 'committee') loadPlayback(id);
  else selectPlaybackChannel(id);
};
$('playback-retry').onclick = () => loadPlayback($(playbackOrder === 'committee' ? 'playback-channel' : 'playback-date').value);
function resetSearch() {
  $('search-panel').hidden = true;
  $('search-toggle').setAttribute('aria-expanded', 'false');
  $('search').value = ''; searchContext = false; activeMatchId = null;
  dirtyStructure = true; scheduleRender();
}
function closeSearch() {
  resetSearch();
  $('search-toggle').focus(); syncLayout(); revealChrome();
}
$('search-toggle').onclick = () => {
  if (!$('search-panel').hidden) { closeSearch(); return; }
  $('search-panel').hidden = false;
  $('search-toggle').setAttribute('aria-expanded', 'true');
  keepChromeVisible(); syncLayout(); $('search').focus();
};
$('search-close').onclick = closeSearch;
$('search').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault(); moveSearchMatch(event.shiftKey ? -1 : 1); return;
  }
  if (event.key === 'Escape') { event.preventDefault(); closeSearch(); }
};
for (const id of ['channel', 'mode', 'onair-view', 'playback-view']) {
  $(id).addEventListener('focus', revealChrome);
  $(id).addEventListener('blur', revealChrome);
}
let previousMode = $('mode').value;
$('mode').onchange = () => {
  const rawChanged = previousMode === 'raw' || $('mode').value === 'raw'; previousMode = $('mode').value;
  dirtyStructure = true;
  if (rawChanged) loadView(); else render();
};
$('search').oninput = () => { searchContext = false; activeMatchId = null; dirtyStructure = true; scheduleRender(); };
$('search-prev').onclick = () => moveSearchMatch(-1);
$('search-next').onclick = () => moveSearchMatch(1);
$('search-context').onclick = () => toggleSearchContext();
$('follow').onchange = followLatest;
function exportCaptions() {
  if (!channelId) return;
  const link = document.createElement('a');
  const day = selectedDay();
  const scope = playbackMode ? '&playback=1' : '';
  link.href = `/api/export?channel=${encodeURIComponent(channelId)}&date=${encodeURIComponent(day)}&mode=${$('mode').value}${scope}`;
  link.download = `captions-${channelId}-${day}.txt`; link.click();
}
$('txt').onclick = exportCaptions;

let wakeSentinel = null, wakePending = false;
async function keepScreen() {
  if (!$('keep-screen').checked) {
    await wakeSentinel?.release(); wakeSentinel = null; $('screen-status').textContent = '화면 유지 꺼짐'; return;
  }
  if (!window.isSecureContext) { $('screen-status').textContent = '화면 유지: HTTPS 접속 필요'; return; }
  if (!('wakeLock' in navigator)) { $('screen-status').textContent = '이 브라우저는 화면 유지 미지원'; return; }
  if (document.visibilityState !== 'visible' || wakeSentinel || wakePending) return;
  wakePending = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (!$('keep-screen').checked) { await sentinel.release(); return; }
    wakeSentinel = sentinel; $('screen-status').textContent = '화면 켜두기 활성';
    sentinel.addEventListener('release', () => {
      if (wakeSentinel === sentinel) wakeSentinel = null;
      $('screen-status').textContent = $('keep-screen').checked ? '화면 유지 해제됨' : '화면 유지 꺼짐';
    });
  } catch { $('screen-status').textContent = '화면 유지 불가 · 절전 설정 확인'; }
  finally { wakePending = false; }
}
$('keep-screen').onchange = keepScreen;
let lastChromeReveal = 0;
for (const eventName of ['pointerdown', 'pointermove', 'touchstart', 'touchmove', 'wheel', 'keydown']) {
  document.addEventListener(eventName, () => {
    if (eventName === 'keydown') keyboardNavigation = true;
    else if (eventName === 'pointerdown' || eventName === 'touchstart') keyboardNavigation = false;
    if (eventName === 'pointermove' || eventName === 'touchmove' || eventName === 'wheel') {
      const now = Date.now();
      if (!document.body.classList.contains('chrome-hidden') && now - lastChromeReveal < 200) return;
      lastChromeReveal = now;
    }
    revealChrome();
  }, { passive: true });
}
$('source-settings').addEventListener('toggle', () => $('source-settings').open ? keepChromeVisible() : revealChrome());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (refreshDeferred) { refreshDeferred = false; refreshChannels(); }
    keepScreen(); revealChrome();
  }
});
window.addEventListener('pagehide', () => { keepChromeVisible(); wakeSentinel?.release().catch(() => {}); closeStream(); });
window.addEventListener('pageshow', event => { if (event.persisted) { if (wantsLive) resumeView(); keepScreen(); revealChrome(); } });
window.addEventListener('resize', syncLayout, { passive: true });
window.visualViewport?.addEventListener('resize', syncLayout, { passive: true });
if (typeof ResizeObserver !== 'undefined') {
  const layoutObserver = new ResizeObserver(syncLayout);
  layoutObserver.observe(document.querySelector('.controls'));
  layoutObserver.observe(document.querySelector('.top-panel'));
  layoutObserver.observe($('media-panel'));
}
syncLayout(); keepScreen(); start();
