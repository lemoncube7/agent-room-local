-- 휴대폰에서 진행 상황·협업·시스템 기록을 접어 보이기 위한 종류(kind) 열.
-- 값: 'progress' | 'collab' | NULL. 기존 행은 건드리지 않으며 NULL은 접지 않는다(예전 그대로 펼쳐 보임).
ALTER TABLE remote_events ADD COLUMN kind TEXT;
