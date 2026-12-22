'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const providerNames = { codex: 'Codex CLI', claude: 'Claude Code CLI', agy: 'Antigravity' };

const normalizeEffort = value => {
  if (!value) return null;
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(value)) throw Error('Unsupported reasoning effort.');
  return value;
};

const normalizePermission = value => {
  if (value === undefined || value === null || value === '') return 'dev';
  if (!['edit', 'dev', 'dev_net', 'full'].includes(value)) throw Error('Unsupported permission level.');
  return value;
};

function initDb(rootDir) {
  const local = path.join(rootDir, 'local');
  const outbox = path.join(local, 'outbox');
  const spool = path.join(local, 'spool');
  const uploads = path.join(local, 'uploads');
  const updateLog = path.join(local, 'update.log');
  fs.mkdirSync(local, { recursive: true });
  fs.mkdirSync(outbox, { recursive: true });
  fs.mkdirSync(spool, { recursive: true });
  fs.mkdirSync(uploads, { recursive: true });

  const db = new DatabaseSync(path.join(local, 'rooms.db'));
  // 다른 프로세스(설치 점검 도구·시험·외부 스크립트)가 잠깐 쓰는 동안 바로 "database is locked"로 실패하지 않고 최대 5초 기다린다.
  // 이 설정이 없어서 허브가 잠금 오류를 받고 스스로 종료하던 일이 있었다(job-flow-test "fetch failed", v1.0.87).
  db.exec('PRAGMA busy_timeout=5000');
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS shared_room_cursors(room TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS shared_room_events(room TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(room,seq), UNIQUE(room,event_id));
    CREATE TABLE IF NOT EXISTS shared_room_outbox(room TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(room,request_id));
    CREATE TABLE IF NOT EXISTS shared_room_outbox_failed(room TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, status INTEGER, error TEXT NOT NULL, failed_at TEXT NOT NULL, PRIMARY KEY(room,request_id));
    CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY,room TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL,since INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY, room TEXT NOT NULL,author TEXT NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,created TEXT NOT NULL, UNIQUE(author,request));
    CREATE TABLE IF NOT EXISTS room_codes(code TEXT PRIMARY KEY,room TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS invites(token TEXT PRIMARY KEY,parent TEXT NOT NULL,room TEXT NOT NULL,name TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS deliveries(seq INTEGER NOT NULL,member TEXT NOT NULL,state TEXT NOT NULL, PRIMARY KEY(seq,member));
    CREATE INDEX IF NOT EXISTS messages_room_seq ON messages(room,seq);
    CREATE INDEX IF NOT EXISTS deliveries_member_state ON deliveries(member,state);
  `);

  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const hasCol = (table, name) => all(`PRAGMA table_info(${table})`).some(col => col.name === name);

  if (!hasCol('rooms', 'memo')) db.exec("ALTER TABLE rooms ADD COLUMN memo TEXT NOT NULL DEFAULT ''");
  if (!hasCol('rooms', 'folder')) db.exec("ALTER TABLE rooms ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
  if (!hasCol('rooms', 'work_mode')) db.exec("ALTER TABLE rooms ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'dev'");
  if (!hasCol('rooms', 'project')) db.exec("ALTER TABLE rooms ADD COLUMN project TEXT NOT NULL DEFAULT ''");
  // arch_docs: NULL = follow the app-wide setting, 0/1 = per-room override.
  if (!hasCol('rooms', 'arch_docs')) db.exec('ALTER TABLE rooms ADD COLUMN arch_docs INTEGER');
  if (!hasCol('rooms', 'project_horizon')) db.exec('ALTER TABLE rooms ADD COLUMN project_horizon TEXT');
  if (!hasCol('members', 'parent')) db.exec('ALTER TABLE members ADD COLUMN parent TEXT');
  if (!hasCol('members', 'paused')) db.exec('ALTER TABLE members ADD COLUMN paused INTEGER NOT NULL DEFAULT 0');
  if (!hasCol('members', 'role')) db.exec("ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT ''");
  // Subagent kind: 'resident' (stays under its parent) or 'task' (one delegated job, removed when done).
  if (!hasCol('members', 'sub_kind')) db.exec("ALTER TABLE members ADD COLUMN sub_kind TEXT NOT NULL DEFAULT 'resident'");
  if (!hasCol('members', 'user_locked')) db.exec('ALTER TABLE members ADD COLUMN user_locked INTEGER NOT NULL DEFAULT 0');
  if (!hasCol('members', 'temp_wake_json')) db.exec('ALTER TABLE members ADD COLUMN temp_wake_json TEXT');
  if (!hasCol('messages', 'recipient')) db.exec('ALTER TABLE messages ADD COLUMN recipient TEXT');
  if (!hasCol('messages', 'remote_source')) db.exec('ALTER TABLE messages ADD COLUMN remote_source TEXT');
  if (!hasCol('messages', 'relay_root')) db.exec('ALTER TABLE messages ADD COLUMN relay_root INTEGER');
  // Work cards, follow-up limits and unit activity look messages up by relay_root; without this index each lookup scanned
  // the whole table (~8 ms on 7k messages) and /state did it for up to 200 cards: 2.2 s → 0.07 s (user seq 7502, slow rooms).
  db.exec('CREATE INDEX IF NOT EXISTS messages_relay_root ON messages(relay_root)');
  if (!hasCol('messages', 'retracted')) db.exec('ALTER TABLE messages ADD COLUMN retracted INTEGER NOT NULL DEFAULT 0');
  if (!hasCol('deliveries', 'priority')) db.exec('ALTER TABLE deliveries ADD COLUMN priority INTEGER');
  // How many older unseen messages this turn skipped (only the newest 10 are replayed), and their seq range.
  if (!hasCol('deliveries', 'skipped')) db.exec('ALTER TABLE deliveries ADD COLUMN skipped INTEGER');
  if (!hasCol('deliveries', 'skipped_from')) db.exec('ALTER TABLE deliveries ADD COLUMN skipped_from INTEGER');

  db.exec('CREATE TABLE IF NOT EXISTS cli_sessions(member TEXT PRIMARY KEY, project TEXT NOT NULL, thread TEXT)');
  for (const [column, def] of [
    ['provider', "TEXT NOT NULL DEFAULT 'codex'"],
    ['prepared', 'INTEGER NOT NULL DEFAULT 0'],
    ['model', 'TEXT'],
    ['effort', 'TEXT'],
    ['last_cli_error', 'TEXT'],
    ['permission_profile', "TEXT NOT NULL DEFAULT 'dev'"],
    ['turns', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_usage', 'TEXT'],
    ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['cost_usd', 'REAL NOT NULL DEFAULT 0'],
    ['policy_version', 'INTEGER NOT NULL DEFAULT 0'],
    ['auto_effort', 'INTEGER NOT NULL DEFAULT 1'],
    ['effort_min', "TEXT NOT NULL DEFAULT 'low'"],
    ['effort_max', "TEXT NOT NULL DEFAULT 'high'"],
    ['temp_effort', 'TEXT'],
    ['temp_effort_reason', 'TEXT'],
    ['temp_effort_scope', 'TEXT'],
    ['temp_effort_root', 'INTEGER'],
    ['temp_effort_changes', 'INTEGER NOT NULL DEFAULT 0'],
    ['session_rotations', 'INTEGER NOT NULL DEFAULT 0'],
    ['session_rotate_root', 'INTEGER'],
    ['pending_handoff', 'TEXT'],
    ['rollback_thread', 'TEXT'],
    ['rollback_history_id', 'INTEGER']
  ]) {
    if (!hasCol('cli_sessions', column)) db.exec(`ALTER TABLE cli_sessions ADD COLUMN ${column} ${def}`);
  }
  db.exec('CREATE TABLE IF NOT EXISTS effort_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, member TEXT NOT NULL, from_effort TEXT, to_effort TEXT NOT NULL, reason TEXT NOT NULL, scope TEXT NOT NULL, root INTEGER, at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS effort_logs_room ON effort_logs(room, id DESC);');
  db.exec('CREATE TABLE IF NOT EXISTS session_history(id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, room TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, thread TEXT NOT NULL, reason TEXT, handoff_json TEXT, root INTEGER, turns INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT \'archived\', created_at TEXT NOT NULL, archived_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS session_history_member ON session_history(member, id DESC);');
  db.exec('CREATE TABLE IF NOT EXISTS important_notices(id TEXT PRIMARY KEY, room TEXT NOT NULL, member TEXT NOT NULL, seq INTEGER, summary TEXT NOT NULL, created TEXT NOT NULL, acked_at TEXT, notified_pc INTEGER NOT NULL DEFAULT 0, notified_remote INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS important_notices_room ON important_notices(room, created DESC);');

  db.exec('CREATE TABLE IF NOT EXISTS approval_rules(member TEXT NOT NULL,rule TEXT NOT NULL,PRIMARY KEY(member,rule))');
  db.exec('CREATE TABLE IF NOT EXISTS approval_logs(id TEXT PRIMARY KEY,room TEXT NOT NULL,member TEXT NOT NULL,name TEXT NOT NULL,tool TEXT NOT NULL,input TEXT NOT NULL,rule TEXT,decision TEXT NOT NULL,created TEXT NOT NULL,decided TEXT); CREATE INDEX IF NOT EXISTS approval_logs_room ON approval_logs(room,created DESC);');
  for (const column of ['by_source', 'by_device']) if (!hasCol('approval_logs', column)) db.exec(`ALTER TABLE approval_logs ADD COLUMN ${column} TEXT`);
  db.exec('CREATE TABLE IF NOT EXISTS remote_devices(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,ua TEXT,name TEXT,created INTEGER NOT NULL,last_seen INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS desktop_bindings(member TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE, pipe TEXT, since INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS remote_rooms (room TEXT PRIMARY KEY, since INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS remote_options (enabled INTEGER NOT NULL)');
  // Rooms are private by default: only the one-time legacy migration shares existing rooms,
  // and new rooms are shared explicitly (remote_share) or when created from the Site.
  db.exec("BEGIN; INSERT OR IGNORE INTO remote_rooms(room,since) SELECT id,(SELECT COALESCE(MAX(seq),0) FROM messages WHERE messages.room=rooms.id) FROM rooms WHERE NOT EXISTS(SELECT 1 FROM remote_options); INSERT INTO remote_options(enabled) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM remote_options); DROP TRIGGER IF EXISTS enroll_new_remote_room; COMMIT;");
  // "Always share" option: when on, every room created afterwards (UI, Site, copy) is shared too.
  if (!all('PRAGMA table_info(remote_options)').some(column => column.name === 'share_all')) db.exec('ALTER TABLE remote_options ADD COLUMN share_all INTEGER NOT NULL DEFAULT 0');
  // 혼자 쓰는 앱이라 방마다 원격 노출을 고르는 것은 번거롭다. 기본값을 "모든 방 공유"로 하고, 빼고 싶은 방만 remote_excluded에 남긴다.
  // 기존 설치는 이 표가 처음 생길 때 한 번만 옮긴다: 이미 공유에서 빠져 있던 방은 제외 목록으로 보존하고(설정 도우미 방은 예외로 공유), 항상 공유를 켠다.
  const hadExcluded = Boolean(one("SELECT name FROM sqlite_master WHERE type='table' AND name='remote_excluded'"));
  db.exec('CREATE TABLE IF NOT EXISTS remote_excluded (room TEXT PRIMARY KEY)');
  if (!hadExcluded) {
    db.exec("BEGIN; INSERT OR IGNORE INTO remote_rooms(room,since) SELECT id,0 FROM rooms WHERE memo LIKE '[설정 도우미 방]%'; INSERT OR IGNORE INTO remote_excluded(room) SELECT id FROM rooms WHERE id NOT IN (SELECT room FROM remote_rooms); UPDATE remote_options SET share_all=1; COMMIT;");
  }
  db.exec("CREATE TRIGGER IF NOT EXISTS share_new_room_when_always AFTER INSERT ON rooms WHEN (SELECT share_all FROM remote_options LIMIT 1)=1 BEGIN INSERT OR IGNORE INTO remote_rooms(room,since) VALUES(NEW.id,0); END;");

  db.exec('CREATE TABLE IF NOT EXISTS room_ranking(room TEXT PRIMARY KEY,enabled INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS reply_plans(seq INTEGER PRIMARY KEY,room TEXT NOT NULL,state TEXT NOT NULL,coordinate_mode TEXT,round INTEGER NOT NULL DEFAULT 1,max_rounds INTEGER NOT NULL DEFAULT 3)');
  const replyPlanColumns = new Set(all('PRAGMA table_info(reply_plans)').map(column => column.name));
  if (!replyPlanColumns.has('coordinate_mode')) db.exec('ALTER TABLE reply_plans ADD COLUMN coordinate_mode TEXT');
  if (!replyPlanColumns.has('round')) db.exec('ALTER TABLE reply_plans ADD COLUMN round INTEGER NOT NULL DEFAULT 1');
  if (!replyPlanColumns.has('max_rounds')) db.exec('ALTER TABLE reply_plans ADD COLUMN max_rounds INTEGER NOT NULL DEFAULT 3');
  if (!replyPlanColumns.has('judge_ms')) db.exec('ALTER TABLE reply_plans ADD COLUMN judge_ms INTEGER');
  if (!replyPlanColumns.has('wrap_up')) db.exec('ALTER TABLE reply_plans ADD COLUMN wrap_up INTEGER NOT NULL DEFAULT 1');
  if (!replyPlanColumns.has('judge_note')) db.exec('ALTER TABLE reply_plans ADD COLUMN judge_note TEXT');
  if (!replyPlanColumns.has('instructions')) db.exec("ALTER TABLE reply_plans ADD COLUMN instructions TEXT NOT NULL DEFAULT '[]'");
  db.exec(`CREATE TABLE IF NOT EXISTS coordination_turns (
    seq INTEGER NOT NULL, member TEXT NOT NULL, position INTEGER NOT NULL,
    state TEXT NOT NULL, note TEXT, PRIMARY KEY(seq,member)
  ); UPDATE coordination_turns SET state='pending' WHERE state='working';
  UPDATE deliveries SET state='coordination_wait' WHERE state='coordination_speaking';`);
  const rankingColumns = new Set(all('PRAGMA table_info(room_ranking)').map(column => column.name));
  for (const [column, def] of [
    ['judge_provider', 'TEXT'],
    ['judge_model', 'TEXT'],
    ['judge_effort', 'TEXT'],
    ['judge_prompt', 'TEXT'],
    ['mode', 'TEXT'],
    ['main_member', 'TEXT'],
    ['exec_supervisor', 'TEXT'],
    ['decision_lead', 'TEXT']
  ]) {
    if (!rankingColumns.has(column)) db.exec(`ALTER TABLE room_ranking ADD COLUMN ${column} ${def}`);
  }
  run("UPDATE room_ranking SET mode=CASE WHEN enabled=1 THEN 'ranking' ELSE 'broadcast' END WHERE mode IS NULL");
  const memberColumns = new Set(all('PRAGMA table_info(members)').map(column => column.name));
  if (!memberColumns.has('position')) db.exec('ALTER TABLE members ADD COLUMN position INTEGER');

  db.exec('CREATE TABLE IF NOT EXISTS handoff_alerts (seq INTEGER PRIMARY KEY, task INTEGER NOT NULL, revision INTEGER NOT NULL)');

  run("UPDATE members SET state='start_failed' WHERE state IN ('starting','approved') AND id IN (SELECT member FROM cli_sessions WHERE thread IS NULL AND prepared=0)");
  run("UPDATE deliveries SET state='uncertain' WHERE state IN ('submitting','working') AND member IN (SELECT member FROM cli_sessions)");
  run("UPDATE deliveries SET state='uncertain' WHERE state='submitting' AND member IN (SELECT member FROM desktop_bindings)");

  const selectedRemoteRooms = () => all('SELECT room,since FROM remote_rooms');
  const remoteConfigured = () => Boolean(one('SELECT enabled FROM remote_options'));

  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_history(id INTEGER PRIMARY KEY,seq INTEGER NOT NULL,member TEXT NOT NULL,state TEXT NOT NULL,at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS delivery_history_seq ON delivery_history(seq,id);
    CREATE TRIGGER IF NOT EXISTS delivery_history_insert AFTER INSERT ON deliveries BEGIN
      INSERT INTO delivery_history(seq,member,state,at) VALUES(NEW.seq,NEW.member,NEW.state,strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
    CREATE TRIGGER IF NOT EXISTS delivery_history_update AFTER UPDATE OF state ON deliveries WHEN OLD.state<>NEW.state BEGIN
      INSERT INTO delivery_history(seq,member,state,at) VALUES(NEW.seq,NEW.member,NEW.state,strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
    CREATE TABLE IF NOT EXISTS mesh_message_copy(room TEXT,source TEXT,seq INTEGER,author TEXT,body TEXT,created TEXT,PRIMARY KEY(room,source,seq));
  `);
  ensureMessageSearch(db);
  return {
    db, all, one, run,
    local, outbox, spool, uploads, updateLog,
    selectedRemoteRooms, remoteConfigured
  };
}


// 방 글 전문 검색(search_messages). FTS5 trigram 색인(rowid = messages.seq). 색인이 없거나 만들 수 없으면 LIKE로 대신한다.
const SEARCH_TOOL_DESCRIPTION = '예전 방 글을 짐작하지 말고 원문을 검색해 확인하세요. 기억이나 요약만 믿고 답하면 틀리기 쉬워서, 이 방에서 내가 볼 수 있는 글 안에서 낱말·번호·파일명을 찾아 seq와 발췌를 돌려줍니다. 결과 seq는 read_messages {"seq":N,"full":true}로 전문을 읽을 수 있습니다.';
function ensureMessageSearch(db) {
  try {
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(room UNINDEXED, body, tokenize="trigram")');
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS message_search_insert AFTER INSERT ON messages WHEN NEW.retracted=0 BEGIN
        INSERT INTO message_search(rowid,room,body) VALUES(NEW.seq,NEW.room,NEW.body); END;
      CREATE TRIGGER IF NOT EXISTS message_search_retract AFTER UPDATE OF retracted ON messages WHEN NEW.retracted<>0 BEGIN
        DELETE FROM message_search WHERE rowid=NEW.seq; END;
      CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON messages BEGIN
        DELETE FROM message_search WHERE rowid=OLD.seq; END;`);
    // 되풀이해도 안전한 채우기: 색인에 없는 글만 넣는다.
    db.exec("INSERT INTO message_search(rowid,room,body) SELECT m.seq,m.room,m.body FROM messages m WHERE m.retracted=0 AND m.seq NOT IN (SELECT rowid FROM message_search)");
    return true;
  } catch { return false; }
}
function searchMessages({ db, room, participant, query, limit, before }) {
  const q = String(query ?? '').trim();
  if (q.length < 1 || q.length > 200) return { ok: false, error: 'query는 1~200자여야 해요.' };
  const lim = limit === undefined ? 20 : limit;
  if (!Number.isSafeInteger(lim) || lim < 1 || lim > 50) return { ok: false, error: 'limit은 1~50 사이 정수여야 해요.' };
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) return { ok: false, error: 'before는 양의 정수 seq여야 해요.' };
  const visible = "m.room=? AND m.retracted=0 AND (m.recipient IS NULL OR m.recipient=? OR m.author=?) AND m.request NOT LIKE 'interim:%' AND m.request NOT LIKE 'receipt:%'";
  const head = 'SELECT m.seq,u.name AS author,m.body,m.created FROM messages m JOIN members u ON u.id=m.author WHERE ';
  const tail = ' AND (? IS NULL OR m.seq<?) ORDER BY m.seq DESC LIMIT ?';
  const b = before ?? null;
  let rows;
  if ([...q].length >= 3) {
    try {
      rows = db.prepare(head + 'm.seq IN (SELECT rowid FROM message_search WHERE message_search MATCH ?) AND ' + visible + tail)
        .all('"' + q.replace(/"/g, '""') + '"', room, participant, participant, b, b, lim);
    } catch { rows = null; }
  }
  if (!rows) {
    const like = '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';
    rows = db.prepare(head + "m.body LIKE ? ESCAPE '\\' AND " + visible + tail).all(like, room, participant, participant, b, b, lim);
  }
  const lowered = q.toLowerCase();
  const results = rows.map(row => {
    const body = String(row.body ?? '');
    const at = Math.max(0, body.toLowerCase().indexOf(lowered));
    const start = Math.max(0, at - 50);
    const snippet = (start ? '…' : '') + body.slice(start, start + 160).replace(/\s+/g, ' ') + (start + 160 < body.length ? '…' : '');
    return { seq: row.seq, author: row.author, created: row.created, snippet };
  });
  return { ok: true, results, count: results.length, nextBefore: results.length === lim ? results[results.length - 1].seq : null };
}

module.exports = { ensureMessageSearch, searchMessages, SEARCH_TOOL_DESCRIPTION, initDb, providerNames, normalizeEffort, normalizePermission };
