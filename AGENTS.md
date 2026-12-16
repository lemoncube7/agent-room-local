# Agent Room 작업 지침

- **1.1.x 개발 시** [개발 기준서](docs/1.1/README.md)의 담당 영역, [공통 계약](docs/1.1/contracts/protocol.md), 해당 [인수 시험](docs/1.1/development/acceptance.md)을 먼저 확인한다. 목표를 구현 실적으로 보고하지 않는다. 1.0.x 운영 문서와 신규 명세는 해당 변경의 적용 버전에 맞게 갱신한다.

- 세션 맥락이 부족하거나 새로 합류했다면 먼저 [ARCHITECTURE.md](ARCHITECTURE.md) 목차를 보고 작업할 영역의 `docs/architecture/` 문서를 읽어 전체 구조·DB·제어 태그·원격/업데이트 원리를 파악하세요.
- **결정 기록 먼저 보기:** 기능·방식을 제안하기 전에 [docs/architecture/08-decisions.md](docs/architecture/08-decisions.md)의 방향성·"하지 않기로 한 것"·"예정"을 확인하고, 이미 하지 않기로 한 것은 사용자가 다시 꺼내기 전까지 제안하지 마세요. 사용자가 방향을 정하거나 어떤 것을 하지 않기로 하면 `[[DECISION: 안함|방향|예정|보류 | 제목 | 이유]]`로 남기거나 이 문서에 직접 적으세요.
- **"뭐 할까·뭐 개선할까"에 답할 때:** [docs/improvement-map.md](docs/improvement-map.md)의 분류(안정성·속도·협업 구조·한도·화면·원격·배포·검증·문서·보안)대로 분류마다 지금 남은 후보를 근거와 함께 보여 주고, 추천 순서를 붙인 선택지 카드로 물으세요. 작업이 끝나거나 새 후보가 생기면 같은 작업 안에서 그 표를 고치세요.
- **화면 용어는 용어집대로:** 화면 문구(버튼·창 제목·안내 문장)를 쓰거나 고칠 때는 [docs/architecture/09-glossary.md](docs/architecture/09-glossary.md)의 이름을 쓰고, "쓰지 않을 말"은 쓰지 마세요. 새 용어가 생기면 표에 줄을 더하세요. `node naming-test.cjs`가 검사합니다.
- 기능, API, DB 스키마, 제어 태그, UI 동작, 원격/푸시/업데이트 로직을 수정하거나 추가할 때는 **같은 작업 안에서 해당 영역의 `docs/architecture/*.md` 문서도 함께 최신화**하세요.
- **문서 신뢰성 원칙(SSOT):** 자주 바뀌는 세부 목록은 코드가 단일 진실 공급원이며, 문서에는 **설계 의도·제약·금지 규칙과 코드/테스트 앵커**를 간결히 남깁니다.
- 수정 후에는 관련 문법 검사, 문서-코드 동기화 검사(`node doc-sync-test.cjs`), 스모크 테스트(`smoke-test.cjs`, `remote-site/smoke-test.mjs` 등)를 실행해 결과를 확인하세요.
