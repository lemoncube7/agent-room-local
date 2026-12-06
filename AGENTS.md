# Agent Room 작업 지침

- 세션 맥락이 부족하거나 새로 합류했다면 먼저 [ARCHITECTURE.md](ARCHITECTURE.md) 목차를 보고 작업할 영역의 `docs/architecture/` 문서를 읽어 전체 구조·DB·제어 태그·원격/업데이트 원리를 파악하세요.
- 기능, API, DB 스키마, 제어 태그, UI 동작, 원격/푸시/업데이트 로직을 수정하거나 추가할 때는 **같은 작업 안에서 해당 영역의 `docs/architecture/*.md` 문서도 함께 최신화**하세요.
- **문서 신뢰성 원칙(SSOT):** 자주 바뀌는 세부 목록은 코드가 단일 진실 공급원이며, 문서에는 **설계 의도·제약·금지 규칙과 코드/테스트 앵커**를 간결히 남깁니다.
- 수정 후에는 관련 문법 검사, 문서-코드 동기화 검사(`node doc-sync-test.cjs`), 스모크 테스트(`smoke-test.cjs`, `remote-site/smoke-test.mjs` 등)를 실행해 결과를 확인하세요.
