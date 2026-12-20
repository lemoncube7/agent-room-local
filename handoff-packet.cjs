'use strict';

const MAX_LENGTH = 2000;

function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').replaceAll('[[', '［［').trim();
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function createHandoffPacketBuilder({ one, all, unitItems, readReview }) {
  return function buildHandoffPacket(room, rootSeq, fromMember) {
    if (!room || !rootSeq || !fromMember) return '';
    const unit = one('SELECT * FROM work_units WHERE room=? AND seq=?', room, rootSeq);
    const tasks = all(`SELECT t.id,t.status,t.next,m.name AS ownerName
      FROM handoff_tasks t LEFT JOIN members m ON m.id=t.owner AND m.room=t.room
      WHERE t.room=? AND t.job_seq=? ORDER BY (t.status IN ('open','offered','verifying')) DESC,t.id LIMIT 7`, room, rootSeq);
    const progress = all(`SELECT m.seq,m.body FROM messages m WHERE m.room=? AND m.author=? AND m.seq>?
      AND m.recipient IS NULL AND m.retracted=0 AND m.request NOT LIKE 'receipt:%'
      AND (m.relay_root=? OR m.relay_root IN (SELECT t.execution_seq FROM handoff_tasks t WHERE t.room=? AND t.job_seq=?))
      ORDER BY m.seq DESC LIMIT 3`, room, fromMember, rootSeq, rootSeq, room, rootSeq);
    const sections = [];
    const items = unitItems(unit).map((item, i) => `- ${i + 1}. [${clip(item.state, 16)}] ${clip(item.text, 100)}` +
      (item.evidence ? ` / 근거 ${clip(item.evidence, 75)}` : item.reason ? ` / 사유 ${clip(item.reason, 75)}` : ''));
    if (items.length) sections.push('체크리스트\n' + clipSection(items, 600));
    // unitChange scans git asynchronously. These queue paths are synchronous;
    // omit unverified filenames rather than blocking or listing another task's files.
    if (progress.length) sections.push('관련 최근 진행\n' + progress.map(row => `- #${row.seq} ${clip(row.body, 155)}`).join('\n'));
    if (tasks.length) sections.push('딸린 작업\n' + clipSection(tasks.map(task =>
      `- #${task.id} [${clip(task.status, 16)}] ${clip(task.ownerName, 26)} ${clip(task.next, 95)}`.trimEnd()), 680));
    const review = readReview(unit);
    if (review?.state) sections.push(`교차 검토 ${clip(review.state, 24)}`);
    return sections.length ? clipSection(['[인계 꾸러미]', ...sections], MAX_LENGTH) : '';
  };
}

function clipSection(lines, max) {
  const text = lines.join('\n');
  return text.length <= max ? text : text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

module.exports = { createHandoffPacketBuilder, MAX_LENGTH };
