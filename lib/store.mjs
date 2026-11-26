import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseCaption, segmentKey, seoulDay, captionSlot } from './caption-format.mjs';
import { groupPlaybackDays } from './playback-calendar.mjs';

const captionTime = "ROUND(unixepoch(first_at, 'subsec') * 1000)";

function captionRow(row) {
  if (!row) return null;
  return {
    id: row.id, key: row.segment_key, day: row.day, text: row.text,
    final: true, at: row.first_at,
  };
}

function shortSegmentKey(rawKey) {
  if (!rawKey) return null;
  if (rawKey.startsWith('[')) {
    try {
      const parts = JSON.parse(rawKey);
      if (!Array.isArray(parts) || parts.length < 4 || parts.at(-2) === 'message') return null;
      return segmentKey(parts.at(-2), parts.at(-1));
    } catch {
      return null;
    }
  }
  const sep = rawKey.indexOf('|');
  if (sep === -1) return null;
  const key = rawKey.slice(sep + 1);
  return key.startsWith('m:') ? null : key;
}

function snapshotCaptionRow(row, includeKey) {
  const item = { id: row.id, text: row.text, at: row.first_at };
  if (includeKey) {
    const k = shortSegmentKey(row.segment_key);
    if (k) item.k = k;
  }
  return item;
}

function snapshotRecordRow(row) {
  return { id: row.id, at: row.first_at, text: row.text };
}

function normalizeSubject(value) {
  return String(value || '').replace(/\s*\[\d{1,2}:\d{2}\]\s*$/, '').trim();
}

function compactSegmentKey(rawKey, sourceId, channelId, id) {
  const scope = channelId || `s${sourceId}`;
  if (rawKey && !rawKey.startsWith('[')) {
    const sep = rawKey.indexOf('|');
    if (sep !== -1) return `${scope}|${rawKey.slice(sep + 1)}`;
  }
  try {
    const parts = JSON.parse(rawKey);
    if (Array.isArray(parts) && parts.length >= 4 && parts.at(-2) !== 'message') {
      return `${scope}|${segmentKey(parts.at(-2), parts.at(-1))}`;
    }
  } catch {}
  return `${scope}|m:${id}`;
}

export class CaptionStore {
  constructor(filename) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS channel_sources (
        channel_id TEXT NOT NULL,
        source_id INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(channel_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS captions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        segment_key TEXT NOT NULL,
        source_id INTEGER NOT NULL DEFAULT 0,
        channel_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        first_at TEXT NOT NULL,
        UNIQUE(day, segment_key)
      );
    `);
    this.insertSourceStmt = this.db.prepare('INSERT INTO sources(url) VALUES (?) RETURNING id');
    this.findSourceStmt = this.db.prepare('SELECT id FROM sources WHERE url=?');
    this.sourceIds = new Map();
    this.migrateLegacySchema(filename);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('PRAGMA table_info(captions)').all().some(column => column.name === 'change_cursor')) {
        this.db.exec('ALTER TABLE captions ADD COLUMN change_cursor INTEGER');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS captions_change_cursor ON captions(change_cursor) WHERE change_cursor IS NOT NULL;
        COMMIT;
      `);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS captions_day_id ON captions(day, id);
      CREATE INDEX IF NOT EXISTS captions_day_source_id ON captions(day, source_id, id);
      CREATE INDEX IF NOT EXISTS captions_day_channel_id ON captions(day, channel_id, id);
      CREATE TABLE IF NOT EXISTS channels (
        channel_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        full_name TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_meetings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        schedule_code TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        first_at TEXT NOT NULL,
        last_at TEXT NOT NULL,
        UNIQUE(day, channel_id, schedule_code, subject)
      );
      CREATE INDEX IF NOT EXISTS channel_meetings_day_channel ON channel_meetings(day, channel_id, id);
    `);
    this.upsertCaption = this.db.prepare(`
      INSERT INTO captions(day, segment_key, source_id, channel_id, text, first_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, segment_key) DO UPDATE SET text=excluded.text,
        source_id=excluded.source_id, channel_id=excluded.channel_id
      RETURNING *
    `);
    this.markChangeStmt = this.db.prepare('UPDATE captions SET change_cursor=? WHERE id=?');
    this.cursorStmt = this.db.prepare(`
      SELECT MAX(COALESCE((SELECT MAX(id) FROM captions), 0),
        COALESCE((SELECT MAX(change_cursor) FROM captions WHERE change_cursor IS NOT NULL), 0)) AS id
    `);
    this.rememberSourceStmt = this.db.prepare(`
      INSERT INTO channel_sources(channel_id, source_id, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(channel_id, source_id) DO UPDATE SET updated_at=excluded.updated_at
    `);
    this.sourcesStmt = this.db.prepare(`
      SELECT s.url AS source FROM channel_sources cs
      JOIN sources s ON s.id = cs.source_id
      WHERE cs.channel_id=?
      ORDER BY cs.updated_at, s.url
    `);
    this.datesStmt = this.db.prepare('SELECT day, COUNT(*) AS count FROM captions GROUP BY day ORDER BY day DESC');
    this.recordsStmt = this.db.prepare('SELECT id, first_at, day, text FROM captions WHERE day=? AND id<=? ORDER BY id');
    this.hasEmptyChannelId = Boolean(this.db.prepare("SELECT EXISTS(SELECT 1 FROM captions WHERE channel_id='') AS has").get().has);
    this.upsertChannelStmt = this.db.prepare(`
      INSERT INTO channels(channel_id, name, full_name, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET name=excluded.name,
        full_name=CASE WHEN excluded.full_name != '' THEN excluded.full_name ELSE channels.full_name END,
        updated_at=excluded.updated_at
    `);
    this.upsertMeetingStmt = this.db.prepare(`
      INSERT INTO channel_meetings(day, channel_id, schedule_code, subject, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, channel_id, schedule_code, subject) DO UPDATE SET last_at=excluded.last_at
    `);
    this.statements = new Map();
    this.channelSources = new Map();
    this.channelMetaCache = new Map();
    this.meetingMetaCache = new Map();
    this.playbackCalendars = new Map();
    this.playbackSummaries = new Map();
  }

  migrateLegacySchema(filename) {
    const hasMessagesTable = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get());
    const channelSourceColumns = this.db.prepare('PRAGMA table_info(channel_sources)').all();
    const hasLegacyChannelSources = channelSourceColumns.some(column => column.name === 'source');
    const captionColumns = this.db.prepare('PRAGMA table_info(captions)').all();
    const hasLegacyCaptions = !captionColumns.some(column => column.name === 'source_id') ||
      captionColumns.some(column => ['source', 'final', 'last_at', 'last_message_id'].includes(column.name));
    if (!hasMessagesTable && !hasLegacyChannelSources && !hasLegacyCaptions) return;

    if (filename !== ':memory:') {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = `${filename}.bak-${stamp}`;
      this.db.prepare('VACUUM INTO ?').run(backupPath);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasMessagesTable) {
        this.db.exec('DROP TABLE messages');
      }
      if (hasLegacyChannelSources) {
        const legacyMappings = this.db.prepare('SELECT channel_id, source, updated_at FROM channel_sources').all();
        this.db.exec(`
          DROP TABLE channel_sources;
          CREATE TABLE channel_sources (
            channel_id TEXT NOT NULL,
            source_id INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(channel_id, source_id)
          );
        `);
        const insertMapping = this.db.prepare(`
          INSERT INTO channel_sources(channel_id, source_id, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(channel_id, source_id) DO UPDATE SET updated_at=excluded.updated_at
        `);
        for (const row of legacyMappings) {
          if (row.channel_id && row.source) {
            insertMapping.run(row.channel_id, this.ensureSourceId(row.source), row.updated_at);
          }
        }
      }
      if (hasLegacyCaptions) {
        const uniqueSourceChannel = new Map();
        const ambiguousSources = new Set();
        for (const mapping of this.db.prepare('SELECT channel_id, source_id FROM channel_sources').all()) {
          if (ambiguousSources.has(mapping.source_id)) continue;
          const prev = uniqueSourceChannel.get(mapping.source_id);
          if (prev && prev !== mapping.channel_id) {
            uniqueSourceChannel.delete(mapping.source_id);
            ambiguousSources.add(mapping.source_id);
          } else {
            uniqueSourceChannel.set(mapping.source_id, mapping.channel_id);
          }
        }
        const hasSourceCol = captionColumns.some(column => column.name === 'source');
        const hasSourceIdCol = captionColumns.some(column => column.name === 'source_id');
        const hasChannelIdCol = captionColumns.some(column => column.name === 'channel_id');
        const hasFinalCol = captionColumns.some(column => column.name === 'final');
        const whereFinal = hasFinalCol ? 'WHERE final IS NULL OR final != 0' : '';
        const legacyRows = this.db.prepare(`SELECT * FROM captions ${whereFinal} ORDER BY id`).all();
        this.db.exec(`
          DROP TABLE captions;
          CREATE TABLE captions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            day TEXT NOT NULL,
            segment_key TEXT NOT NULL,
            source_id INTEGER NOT NULL DEFAULT 0,
            channel_id TEXT NOT NULL DEFAULT '',
            text TEXT NOT NULL,
            first_at TEXT NOT NULL,
            UNIQUE(day, segment_key)
          );
        `);
        const insertCaption = this.db.prepare(`
          INSERT INTO captions(id, day, segment_key, source_id, channel_id, text, first_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(day, segment_key) DO UPDATE SET text=excluded.text,
            source_id=excluded.source_id, channel_id=excluded.channel_id
        `);
        for (const row of legacyRows) {
          if (!row.text?.trim()) continue;
          let sourceId = hasSourceIdCol && row.source_id ? Number(row.source_id) : 0;
          if (!sourceId) {
            let url = hasSourceCol && row.source ? row.source : null;
            if (!url) {
              try {
                const parts = JSON.parse(row.segment_key);
                url = parts.find(item => typeof item === 'string' && item.includes('://')) ||
                  (typeof parts[0] === 'string' ? parts[0] : null);
              } catch {}
            }
            if (url) sourceId = this.ensureSourceId(url);
          }
          let channelId = hasChannelIdCol && row.channel_id ? String(row.channel_id) : '';
          if (!channelId && sourceId) channelId = uniqueSourceChannel.get(sourceId) || '';
          const key = compactSegmentKey(row.segment_key, sourceId, channelId, row.id);
          insertCaption.run(row.id, row.day, key, sourceId, channelId, row.text, row.first_at);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (filename !== ':memory:') {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
      } catch {}
    }
  }

  ensureSourceId(source) {
    if (!source) return 0;
    let id = this.sourceIds.get(source);
    if (!id) {
      const existing = this.findSourceStmt.get(source);
      id = existing ? Number(existing.id) : Number(this.insertSourceStmt.get(source).id);
      this.sourceIds.set(source, id);
    }
    return id;
  }

  findSourceId(source) {
    if (!source) return 0;
    let id = this.sourceIds.get(source);
    if (!id) {
      const row = this.findSourceStmt.get(source);
      if (!row) return 0;
      id = Number(row.id);
      this.sourceIds.set(source, id);
    }
    return id;
  }

  statement(sql) {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      if (this.statements.size >= 64) this.statements.clear();
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  ingest(raw, source, at = new Date().toISOString(), channelId = '') {
    const day = seoulDay(at);
    const parsed = parseCaption(raw);
    if (!parsed || parsed.final === false) {
      return { cursor: this.cursor(), day, caption: null, record: null };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sourceId = this.ensureSourceId(source);
      if (!channelId) this.hasEmptyChannelId = true;
      const scope = channelId || `s${sourceId}`;
      const nextCursor = this.cursor() + 1;
      const seg = parsed.segment === null ? `m:${nextCursor}` : segmentKey(parsed.offset, parsed.segment);
      const key = `${scope}|${seg}`;
      const caption = captionRow(this.upsertCaption.get(day, key, sourceId, channelId, parsed.text, at));
      // A correction keeps the caption ID but advances the replay cursor.
      const cursor = Math.max(caption.id, nextCursor);
      if (cursor !== caption.id) this.markChangeStmt.run(cursor, caption.id);
      this.db.exec('COMMIT');
      for (const summary of this.playbackSummaries.values()) summary.changedDays.add(day);
      return { cursor, day, caption, record: { id: caption.id, at, day, text: parsed.text } };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cursor() { return this.cursorStmt.get().id; }

  rememberChannelSource(channelId, source, at = new Date().toISOString()) {
    if (!channelId || !source) return;
    const sourceId = this.ensureSourceId(source);
    const archive = this.playbackSummaries.get(null);
    if (archive && this.hasEmptyChannelId) {
      const linked = this.statement('SELECT 1 FROM channel_sources WHERE channel_id=? AND source_id=?').get(channelId, sourceId);
      if (!linked) this.playbackSummaries.delete(null);
    }
    this.rememberSourceStmt.run(channelId, sourceId, at);
    this.channelSources.delete(String(channelId));
  }

  sourcesForChannel(channelId) {
    const key = String(channelId);
    let cached = this.channelSources.get(key);
    if (!cached) {
      cached = this.sourcesStmt.all(channelId).map(row => row.source);
      this.channelSources.set(key, cached);
    }
    return [...cached];
  }

  rememberChannelMeta({ channelId, name = '', fullName = '', subject = '', scheduleCode = '', scheduled = false, at = new Date().toISOString() }) {
    if (!channelId) return;
    const id = String(channelId);
    const cleanName = String(name || '').trim();
    const cleanFullName = String(fullName || '').trim();
    if (cleanName) {
      const cached = this.channelMetaCache.get(id);
      if (!cached || cached.name !== cleanName || (cleanFullName && cached.fullName !== cleanFullName)) {
        this.upsertChannelStmt.run(id, cleanName, cleanFullName, at);
        this.channelMetaCache.set(id, { name: cleanName, fullName: cleanFullName || cached?.fullName || '' });
      }
    }
    if (!scheduled) return;
    const cleanSubject = normalizeSubject(subject);
    const cleanSchedule = String(scheduleCode || '').trim();
    if (!cleanSubject && !cleanSchedule) return;
    const day = seoulDay(at);
    const meetingKey = `${day}|${id}|${cleanSchedule}|${cleanSubject}`;
    const nowMs = Date.parse(at);
    const lastMs = this.meetingMetaCache.get(meetingKey);
    if (lastMs !== undefined && (!Number.isFinite(nowMs) || nowMs - lastMs < 5 * 60 * 1000)) return;
    this.upsertMeetingStmt.run(day, id, cleanSchedule, cleanSubject, at, at);
    if (this.meetingMetaCache.size > 200) this.meetingMetaCache.clear();
    this.meetingMetaCache.set(meetingKey, Number.isFinite(nowMs) ? nowMs : Date.now());
  }

  dates() {
    return this.datesStmt.all();
  }

  playbackCalendar(source = null) {
    const revision = this.statement('SELECT total_changes() AS value').get().value;
    const { data_version: version } = this.statement('PRAGMA data_version').get();
    if (version !== this.playbackVersion) this.playbackSummaries.clear();
    if (revision !== this.playbackRevision || version !== this.playbackVersion) {
      this.playbackCalendars.clear();
      this.playbackRevision = revision;
      this.playbackVersion = version;
    }
    const sourceId = source === null ? null : this.findSourceId(source);
    const key = source === null ? null : sourceId || 0;
    if (this.playbackCalendars.has(key)) return this.playbackCalendars.get(key);

    this.db.exec('BEGIN');
    try {
      const calendar = this.buildPlaybackCalendar(source, key);
      this.db.exec('COMMIT');
      this.playbackCalendars.set(key, calendar);
      return calendar;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.playbackSummaries.delete(key);
      throw error;
    }
  }

  playbackDaySummaries(key, day = null) {
    const aggregate = `count(*) AS count, count(${captionTime}) AS valid,
      min(${captionTime}) AS first, max(${captionTime}) AS last`;
    const date = day === null ? '' : ' AND day=?';
    const args = day === null ? [] : [day];
    return key === null ? this.statement(`
      WITH scopes AS (
        SELECT channel_id, day, ${aggregate} FROM captions WHERE channel_id<>''${date} GROUP BY channel_id, day
        UNION ALL
        SELECT cs.channel_id, day, ${aggregate} FROM captions
          JOIN channel_sources cs USING(source_id) WHERE captions.channel_id=''${date} GROUP BY cs.channel_id, day
      )
      SELECT channel_id, day, sum(count) AS count, sum(valid) AS valid, min(first) AS first, max(last) AS last
      FROM scopes GROUP BY channel_id, day ORDER BY channel_id, day
    `).all(...args, ...args) : key ? this.statement(`
      SELECT 'default' AS channel_id, day, ${aggregate} FROM captions WHERE source_id=?${date} GROUP BY day ORDER BY day
    `).all(key, ...args) : [];
  }

  buildPlaybackCalendar(source, key) {
    let summaries = this.playbackSummaries.get(key);
    if (!summaries) {
      const byDay = new Map();
      for (const row of this.playbackDaySummaries(key)) {
        if (!byDay.has(row.day)) byDay.set(row.day, []);
        byDay.get(row.day).push(row);
      }
      summaries = { byDay, changedDays: new Set() };
      this.playbackSummaries.set(key, summaries);
    }
    for (const day of summaries.changedDays) summaries.byDay.set(day, this.playbackDaySummaries(key, day));
    summaries.changedDays.clear();

    const meetings = new Map();
    if (source === null) {
      const rows = this.statement(`SELECT channel_id, day, subject, schedule_code, first_at
        FROM channel_meetings ORDER BY id`).all();
      for (const row of rows) {
        if (!meetings.has(row.channel_id)) meetings.set(row.channel_id, new Map());
        const days = meetings.get(row.channel_id);
        if (!days.has(row.day)) days.set(row.day, []);
        days.get(row.day).push({ ...row, time: Date.parse(row.first_at) });
      }
    }
    const channels = new Map();
    for (const day of [...summaries.byDay.keys()].sort()) {
      for (const row of summaries.byDay.get(day)) {
        if (!channels.has(row.channel_id)) channels.set(row.channel_id, []);
        channels.get(row.channel_id).push(row);
      }
    }
    const calendar = new Map();
    for (const [id, days] of channels) {
      const metadata = meetings.get(id) ?? new Map();
      const groups = groupPlaybackDays(days, metadata, day => this.queryScoped({
        columns: `${captionTime} AS time`, source, channelId: source === null ? id : null,
        ranges: [{ day }], sort: 'time',
      }).map(row => row.time));
      calendar.set(id, { groups, metadata });
    }
    return calendar;
  }

  playbackDates(source = null) {
    const dates = new Set();
    for (const { groups } of this.playbackCalendar(source).values()) {
      for (const day of groups.keys()) dates.add(day);
    }
    return [...dates].sort().reverse();
  }

  playbackChannels(day) {
    const calendar = this.playbackCalendar();
    return this.playbackCommittees().flatMap(committee => {
      const archive = calendar.get(committee.id);
      const group = archive?.groups.get(day);
      return group ? [{ ...committee, count: group.count, subjects: this.playbackSubjects(archive, day) }] : [];
    });
  }

  playbackCommittees() {
    const legacy = `UNION
      SELECT cs.channel_id FROM (SELECT DISTINCT source_id FROM captions WHERE channel_id='') c
      JOIN channel_sources cs ON cs.source_id=c.source_id`;
    const sql = `WITH available AS (
      SELECT DISTINCT channel_id FROM captions WHERE channel_id<>'' ${legacy}
    ) SELECT a.channel_id AS id, COALESCE(c.name, a.channel_id) AS name
      FROM available a LEFT JOIN channels c ON c.channel_id=a.channel_id ORDER BY name, id`;
    return this.statement(sql).all();
  }

  playbackCommitteeDates(channelId) {
    const committee = this.playbackCalendar().get(channelId);
    return committee ? [...committee.groups.keys()].sort().reverse()
      .map(day => ({ day, subjects: this.playbackSubjects(committee, day) })) : [];
  }

  playbackSubjects(committee, day) {
    const subjects = new Set();
    for (const range of committee.groups.get(day)?.ranges ?? []) {
      for (const { subject, time } of committee.metadata.get(range.day) ?? []) {
        if (subject && (range.from === undefined || time >= range.from) &&
            (range.until === undefined || time < range.until)) subjects.add(subject);
      }
    }
    return [...subjects];
  }

  playbackGroup(day, channelId, source) {
    return this.playbackCalendar(channelId ? null : source).get(channelId || 'default')?.groups.get(day);
  }

  hasChannelCaptions(day, channelId, playback) {
    return playback ? Boolean(this.playbackGroup(day, channelId)) : Boolean(this.queryScoped({
      columns: 'id', ranges: [{ day }], channelId, limit: 1,
    }).length);
  }

  queryScoped({ columns, day, ranges, after = null, limit = null, source = null, channelId = null,
    historySources = [], changes = false, sort = changes ? 'cursor' : 'id' }) {
    if (ranges?.length === 0) return [];
    const scopes = [];
    if (channelId) {
      scopes.push({ filter: ' AND channel_id=?', args: [channelId] });
      if (ranges) scopes.push({
        filter: " AND channel_id='' AND source_id IN (SELECT source_id FROM channel_sources WHERE channel_id=?)",
        args: [channelId],
      });
      const sourceIds = !ranges && this.hasEmptyChannelId
        ? [...new Set([source, ...historySources].filter(Boolean).map(url => this.findSourceId(url)).filter(Boolean))]
        : [];
      if (sourceIds.length) scopes.push({
        filter: ` AND channel_id='' AND source_id IN (${sourceIds.map(() => '?').join(',')})`, args: sourceIds,
      });
    } else if (source !== null) {
      const sourceId = this.findSourceId(source);
      if (!sourceId) return [];
      scopes.push({ filter: ' AND source_id=?', args: [sourceId] });
    } else {
      scopes.push({ filter: '', args: [] });
    }

    // Each caption appears once in the change feed, at its latest cursor.
    const feeds = changes ? [
      { key: 'id', filter: ' AND change_cursor IS NULL' },
      { key: 'change_cursor', filter: ' AND change_cursor IS NOT NULL' },
    ] : [{ key: 'id', filter: '' }];
    const args = [];
    const dayArgs = [];
    const dayFilter = (ranges ?? [{ day }]).map(range => {
      dayArgs.push(range.day);
      let filter = 'day=?';
      if (range.from !== undefined) { filter += ` AND ${captionTime}>=?`; dayArgs.push(range.from); }
      if (range.until !== undefined) { filter += ` AND ${captionTime}<?`; dayArgs.push(range.until); }
      return `(${filter})`;
    }).join(' OR ');
    const queries = feeds.flatMap(feed => scopes.map(scope => {
      args.push(...dayArgs, ...scope.args);
      if (after !== null) args.push(after);
      const projection = changes ? `${columns}, ${feed.key} AS cursor` : columns;
      const afterFilter = after === null ? '' : ` AND ${feed.key}>?`;
      return `SELECT ${projection} FROM captions WHERE (${dayFilter})${scope.filter}${feed.filter}${afterFilter}`;
    }));
    const sql = `${queries.join(' UNION ALL ')} ORDER BY ${sort}${limit === null ? '' : ' LIMIT ?'}`;
    return this.statement(sql).all(...args, ...(limit === null ? [] : [limit]));
  }

  rows({ day, mode = 'clean', after = 0, limit = 1000, source = null, channelId = null, historySources = [], playback = false }) {
    const columns = mode === 'raw' ? 'id, first_at, text' : 'id, segment_key, text, first_at';
    const ranges = playback ? this.playbackGroup(day, channelId, source)?.ranges ?? [] : undefined;
    const list = this.queryScoped({ columns, day, ranges, after, limit, source, channelId, historySources });
    if (mode === 'raw') return list.map(snapshotRecordRow);
    const tailStart = Math.max(0, list.length - 20);
    return list.map((row, index) => snapshotCaptionRow(row, after > 0 || index >= tailStart));
  }

  changedRows({ day, mode, since, limit, source, channelId, historySources, playback = false }) {
    const ranges = playback ? this.playbackGroup(day, channelId, source)?.ranges ?? [] : undefined;
    const rows = this.queryScoped({ columns: 'id, segment_key, text, first_at', day, ranges, after: since,
      limit, source, channelId, historySources, changes: true });
    return {
      rows: rows.map(row => mode === 'raw' ? snapshotRecordRow(row) : snapshotCaptionRow(row, true)),
      next: rows.at(-1)?.cursor ?? since,
    };
  }

  *records(day) {
    const end = this.cursor();
    for (const row of this.recordsStmt.iterate(day, end)) {
      yield { id: row.id, at: row.first_at, day: row.day, text: row.text };
    }
  }

  *textRows(day, _mode, source = null, channelId = null, historySources = [], playback = false) {
    let prevSlot = null;
    const ranges = playback ? this.playbackGroup(day, channelId, source)?.ranges ?? [] : undefined;
    const columns = playback ? `id, text, first_at, ${captionTime} AS time` : 'id, text, first_at';
    for (const row of this.queryScoped({ columns, day, ranges, source, channelId, historySources,
      sort: playback ? 'time, id' : 'id' })) {
      const slot = captionSlot(row.first_at, playback ? day : null);
      if (slot && slot !== prevSlot && (prevSlot || slot.length > 5)) yield `─── ${slot} ───`;
      if (slot) prevSlot = slot;
      yield row.text;
    }
  }

  eventsAfter(cursor, day, source = null, limit = 5001, channelId = null, historySources = []) {
    const rows = this.queryScoped({ columns: 'id, day, segment_key, text, first_at', day, after: cursor,
      limit, source, channelId, historySources, changes: true });
    return rows.map(row => {
      const caption = captionRow(row);
      return {
        cursor: row.cursor,
        day,
        record: { id: row.id, at: row.first_at, day: row.day, text: row.text },
        caption,
      };
    });
  }

  close() { this.db.close(); }
}
