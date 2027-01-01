# 다중 프로젝트 평가 기록

기준은 PR #6 d9dc7ac이다. 제품 코드, 프롬프트, 스키마, 채점 기준은 변경하지 않았다. 분석 대상과 정답표는 별도 경로에 두고 독립 원본 검토자가 신규 실행 전에 SHA-256과 시각을 고정했다. 기존 대상은 최초 생성 당시의 블라인드 실험으로 해석할 수 없다.

## 실행

Node 24, Chromium 156.0.8078.4, 오프라인·외부 요청 차단. 분석은 로그인한 Codex, 프로젝트마다 한 번만 실행했다. 분석 세션 한도를 소진하면 제품의 추가 AI QA가 실행되지 않는다. 별도 원본·브라우저 평가와 제품의 검증 완료 표시는 다르다.

```sh
APP_STORYBOARD_DIRECT_SECONDS=900 APP_STORYBOARD_MAX_AI_CALLS=1 node packages/cli/bin/app-storyboard.js direct --project "$PROJECT"
APP_STORYBOARD_MAX_AI_CALLS=0 node packages/cli/bin/app-storyboard.js benchmark --project "$PROJECT" --board "$BOARD" --truth "$TRUTH" --output "$NEW_OUTPUT"
node examples/accuracy/multi-project-views.mjs "$LOCAL_CASE"
```

저장된 사례의 입력에 따라 기존 --map, --cases, --usage, --baseline 옵션도 사용했다. 마지막 명령은 신뢰할 수 있는 로컬 평가 폴더에서 실행한다. storyboard.html, storyboard.json과 사전 동결 표본의 대응표 route-comparison.json이 필요하다. 대응표의 edges는 from, to 상태 ID, recorded.element 및 recorded.transition.binding을 담고 journeys는 name과 0부터 시작하는 steps 인덱스 배열을 담는다. views가 이미 있는 폴더는 덮어쓰지 않는다. 출력 observed.json은 DOM 관측이며 의미 판정과 분리한다.

## 결과 및 한계

- 저장본 3개는 제품 AI 호출 없이 평가했다. 기존 원판과 과거 보완본을 구분했다. 한 표본에서는 상세 화면 도달과 검색 조건 보존이 달랐고, 다른 표본에서는 근거 패널 확인 전후의 결과가 달랐다. 사설 자료는 로컬에만 남겼다.
- React Router examples/modal 최초 실행은 146.441초, 입력 381017 (캐시 356470, 비캐시 24547), 출력 5893 토큰이다. 보드 생성 성공. 원본 9단계와 3개 여정, 그래프 9/9 및 3/3, 실제 직접 클릭 6/9 및 2/3, 분기 선택과 확인 포함 9/9 및 3/3이다. 두 뷰어에서 동일했다. 입력·출력은 제공자 세션 집계다.
- 동일 URL 모달과 단독 상세, 중첩 와일드카드 표기로 화면 TP/FP/FN은 3/2/1이다. 부모·자식은 12/0/0, 표본 밖 4개다. 같은 ID의 모달 폭은 351/500px로 일치했다. 픽셀 차이는 32.75%/14.27%이고 문구, 이미지 대체, 기본 여백과 글꼴 차이를 포함한다.
- 개인 Next.js 신규 대상은 900.283초 후 실패로 끝났다. 11개 단위가 남았으나 최종 보드와 사용 토큰은 없었다. 재시도, 수동 보완 또는 재조립 없이 미검증으로 남겼다. 최초 생성 1/2와 기존 저장본을 합산하지 않는다.
- 네 보드의 네 가지 보기, 대표 화면 선택, 연결선 그룹과 실제 목적지 선택을 검사했다. 연결선 전체의 정확도, 앱 전체 픽셀 일치, 모든 상태·Props의 의미는 미확인이다. 전체 자료는 로컬 전용이며 평가 스크립트만으로 비공개 사례를 재현할 수 없다.

## 후속 판단

시간 한도에서 재조립 없이 종료되는 문제와 상태 근거가 있어도 클릭으로 이어지지 않는 문제를 우선 분리해 확인한다. CSS 초기화와 기존 분석 데이터에 이미 들어간 대체 표현도 구분한다. 관측 규칙은 원점수를 보존하며 인스턴스 중복과 경로 표기 차이를 별도 설명하는 방식으로 검토한다.
