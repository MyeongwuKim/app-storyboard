# Benchmark 실행 기록

기준 89411ac, 별도 feature/benchmark-regression 브랜치, Draft PR #4. 제품 분석기, 프롬프트, 저장 형식, 네 보기와 기존 QA 승격 기준은 변경하지 않았다. 이번 판정은 **부분 완료**다. 회귀 검출은 재현했고 전체 제품 정확도는 검증하지 않았다.

## 재실행

Node 24.22.3, Playwright 1.64.0, Chromium 156.0.8078.4에서 실행했다. 저장본 검사에 모델 인증은 필요 없다. 기존 npm run benchmark는 이전 React 탐색기용으로 그대로 유지한다.

```sh
npm ci
npx playwright install chromium
npm run build
CLI=packages/cli/bin/app-storyboard.js
node "$CLI" benchmark --board ./storyboard.json --output ./inventory
node "$CLI" benchmark --board ./storyboard.json --project ./app \
  --truth ./truth.json --cases ./cases.json --map ./map.json \
  --version v1 --output ./first
node "$CLI" benchmark --board ./next.json --project ./app \
  --truth ./truth.json --cases ./cases.json --map ./map.json \
  --version v2 --baseline ./first/report.json --output ./second --gate
node "$CLI" benchmark --show ./second/report.json
```

항상 새 디렉터리를 지정한다. index.html과 board.html을 오프라인에서 연다. map.json은 선택 사항이다. --usage에는 해당 세션의 실제 usage.ndjson만 전달한다. 다른 실행의 파일을 섞지 않는다. 기록이 없으면 미측정이다. 기본은 현재 렌더러로 재생한다. --version은 라벨이며 과거 렌더러를 설치하지 않는다. 과거 버전 비교는 해당 worktree의 보존 HTML을 compareBrowser에 전달한 별도 실험이다.

평가 입력은 모델이 접근하지 않는 별도 폴더에 보관한다. 예를 들어 다음은 전체 화면 경로와 하나의 이동을 독립 평가하는 truth.json 형식이다. 아래 값은 형식 설명용이다.

```json
{
  "sourceCommit":"abc1234",
  "conditions":"one synthetic item, logged out, initial state",
  "sourceRefs":["src/App.jsx:8-32"],
  "samples":{
    "screens":{"expected":[["/"],["/detail"]]},
    "actions":{"scope":[["/","List","Open"]],"expected":[["/","List","Open","/detail","Detail"]]},
    "device":{"expected":[["mobile"]]}
  }
}
```

- expected는 중복 없는 튜플이다. scope는 포함할 접두사 배열이다. 생략하면 해당 분류 전체가 분모다. 범위 밖 예측 수는 outside에 기록한다. 양성 사례만 지정한 관계 검사는 다른 오탐을 검출하지 못한다. 이름이 다른 같은 관계도 불일치할 수 있다.
- routes는 리디렉트 포함 경로, screens는 페이지 경로, states는 경로와 상태명, children은 부모명과 자식명이다. components는 선언명, props는 컴포넌트와 선언명, passed는 사용처 컴포넌트와 전달 키다. bindings는 컴포넌트와 태그, repeated는 여기에 반복 참조를 붙인다. 실제 Props 값의 의미나 전체 DOM 연결을 보증하지 않는다.
- actions는 출발 경로·상태·라벨·도착 경로·상태다. paths는 도착 상태가 없는 경로 이동이다. unknown은 unresolved로 기록하며 정답을 충족하지 못하면 FN이 남는다. groups는 그룹명·경로, links는 출발 그룹·라벨·도착 그룹, journeys는 시작 경로·상태, 순서대로 라벨, 마지막 경로·상태다. 다중 출발을 펼친 튜플 수는 원본 동작 또는 여정 개수와 다르다. serviceMap은 순서와 참조만 검증한다.
- device, type, supported는 명시된 기기 또는 유형, viewport는 문자열 너비와 높이다. 기기 근거가 없는 레거시 보드는 크기만 측정한다. 추론과 소스 판정은 모두 저장된 예측이며 런타임 결과가 아니다.

cases.json 예시

```json
[{
  "id":"open","width":390,"height":844,"viewer":{"width":1440,"height":900},
  "page":"home","reference":"original/open.png",
  "steps":[{"board":".chosen button.open","expect":".chosen [role=dialog]"}],
  "elements":[{"id":"dialog","board":"[role=dialog]","expected":{"x":0,"width":390,"styles":{"display":"flex"}}}],
  "excluded":["server image unavailable"]
}]
```

기본 기기는 device를 생략하고 검사한다. 강제 전환은 mobile 또는 desktop을 지정한다. PNG는 원본에서 별도 측정한 동일 상태 이미지와 수치를 제공한다. 기록된 원본 동작은 재실행하지 않는다. 검토한 독립 실행 HTML만 --trusted-html로 허용한다. 이때 elements의 source, steps의 source와 sourceExpect로 원본도 조작한다. 파일은 cases.json 하위에 있어야 한다. 실행 가능한 입력은 신뢰 가능한 테스트 자료로 한정한다. 오프라인 요청 차단과 CSP는 악성 코드를 위한 OS 격리가 아니다. 원본 앱 실행, 백엔드 및 인증은 자동 구성하지 않는다.

시각 검사는 첫 일치 요소의 위치·크기·스크롤 최대값 오차 1 CSS px 초과, 개수 및 지정 computed style 차이, RGBA 한 채널이라도 12/255 초과한 픽셀 비율을 별도 집계한다. 마스크 없음. 제외 메모는 실제 픽셀을 삭제하지 않는다. 다른 프레임 크기는 픽셀 비교 불가다. 클릭 판정은 이전에 안 보이던 목표의 표시 여부다. 실행 불가 및 불명확한 후속 동작은 별도 집계하고, 틀린 결과는 FP와 FN, 없는 조작은 FN이다. 조작 단계 수와 독립 경로 수를 혼동하지 않는다.

기준선은 샘플·조건·기준 파일·환경·브라우저가 일치하고 공통 인용 파일 해시가 충돌하지 않을 때 비교한다. --project는 보드가 기록한 입력 파일 해시를 대조한다. 원본 커밋 전체와 미인용 파일, 제출한 PNG의 진위는 평가자가 따로 고정해야 한다. --gate는 정답 누락, 미검증 표본, 비교 불가, 회귀 또는 기준선 없는 차이에서 실패한다. 생략한 분류는 검증하지 않는다. 공개 CI는 소스 검사·빌드와 공개 테스트 자료만 사용한다. 프롬프트 변경은 영향 단위와 고정 보드부터 확인하고, 비용이 드는 신규 검사는 별도 로컬 direct 실행으로 제한한다.

## 실행 및 판정

로컬 .app-storyboard/bench/ 아래 final/index.html, wear/verified, fresh/EVIDENCE.md, fresh/independent.json, regression.log에 보존했다. 동일 로컬 환경에서 node serve.cjs로 다시 제공한다. 비공개 소스·보드·정답표는 GitHub에 포함하지 않았다. 기존 표본은 보정용이며 새로운 독립 평가로 세지 않는다.

|자료|원본 기준|화면 TP/FP/FN|부모·자식 TP/FP/FN|상태 수|정적·시각 평가 ms|
|---|---|---|---|---:|---:|
|Wearroom 보완|5c42ac8 기반 사본|18/0/0|3/0/0|182|9271|
|Daylo|ab871bd|14/1/0|4/0/7|480|703|
|RouteOne|local, 인용 71개 일치|18/0/0|3/1/7|51|261|
|Memos|953676f|23/0/0|7/0/9|323|411|
|TakeNote|e0eddbb|2/0/0|미측정|51|262|
|developerFolio|fc69340|1/0/0|미측정|42|225|
|Jira Clone|26a9e77|6/0/0|미측정|134|279|
|RealWorld|ee72eba|9/0/0|미측정|61|221|
|공개 계산기|135f211|1/0/0|단일 컴포넌트|33|2181|

Daylo의 /login은 보존 정답표 밖의 예측이다. 실제 오류 여부는 독립 재판정이 필요하다. 관계는 이전 QA에서 선정한 쌍의 문자열 일치이며 호출부 중복, 경유 컴포넌트 및 명칭 차이가 영향을 준다. TakeNote는 원본 App.tsx 61–67행을 사후 대조했다. Wearroom 외 기존 7개는 이번에 원본 런타임을 재실행하지 않았다. 사용자 여정 연결 검사는 Wearroom, developerFolio, RealWorld, 계산기에서 수행했다. 의미 정확도는 미판정이다.

### 회귀 및 변이

- 모바일 이전본은 현재 원본과 인용 4건이 불일치해 직접 비교하지 않았다. 같은 최근 JSON을 a727b2c(호환 사본), 0230143, 5c35e5c, e0322d0, 89411ac에서 렌더링한 HTML을 교차 평가했다. 모두 모바일 기본 기기 실패, 데스크톱 옷장 픽셀 차이 7.7946%였다. 버전별 새 분석의 속도와 토큰은 미측정이다.
- 보완본은 같은 합성 원피스, 모바일 390×844와 데스크톱 1440×900에서 옷장 픽셀 차이 1.7964%와 0.5045%, 필터 2.2515%와 0.7313%였다. 회귀본의 모바일은 1440×900이므로 개선율을 계산하지 않는다. 모바일 높이와 브랜드 글꼴이 남았다. 필터 열기·닫기 반복 6단계 성공과 전체 동작 정확도는 구분한다. 이전에 측정할 수 없던 지표가 있어 전체 기준선 비교는 unverified다.
- 격리 사본의 탭바 누락, 카드 폭 변경, 글자 스타일 누락, 잘못된 이동, 필터 상태 삭제 모두 regression이다. 잘못된 이동은 고정 관계 3건 중 TP 2, FP 1, FN 1이었다. 필터 상태 삭제는 상태 표본 4개 중 1개를 놓쳤다. 두 경우 모두 서비스 그래프의 손상도 감지했다.

### 신규 표본과 비용

[MIT 공개 계산기](https://github.com/ikuzweelisa/javascipt-calculator/tree/135f21155975c3d6b97298c496ea5182a96f06c4) React 18.3.1, Vite, Bootstrap 5.3.3. 최초 정답 SHA256 2318704a248ce0a6d5e9dccdc9d5229648d642dbb95219975d281356c70c248e. 분석 후 보드 선택자만 별도 연결했다.

```sh
APP_STORYBOARD_DIRECT_SECONDS=600 APP_STORYBOARD_MAX_AI_CALLS=1 node packages/cli/bin/app-storyboard.js direct --project /absolute/path/to/source
```

제품 1회, 전체 118722ms, 제공자 118179ms, 입력 327798, 캐시 306743, 비캐시 21055, 출력 4787. 한도 때문에 내장 AI 리뷰는 실행되지 않았다. 별도 독립 QA는 평가 기준을 먼저 확정하고 원본을 네트워크 차단 환경에서 실행했다. 평가 CLI는 AI 호출 0회다. 개발 및 독립 검토 세션 토큰은 미측정이다.

키 18개를 확인했다. 모바일 초기와 1 입력은 픽셀 차이 0, 19개 요소의 font-family 선언 차이가 있었다. 데스크톱 보드는 960×800으로 원본 기준 1440×900과 달라 픽셀 미판정이다. 숫자 입력과 시뮬레이션 확인은 두 환경 4단계 성공했다. 독립 표본은 고정 경로 8개 중 2개만 연결됐다. 1 다음 +가 누락됐고 후속 경로도 막혔다. 빈 수식의 = 오류는 소스로만 판정했다. 원본 eval은 차단했다. 이 표본으로 대형 SPA, WebView나 Next.js의 범용성을 판단할 수 없다.

### 검사

PC 1440×900, 모바일 390×844에서 로컬 보고서 16개씩 열고 상세 패널, 이미지 디코딩, 두 보드의 이동을 확인했다. 콘솔 오류 0. 타입 검사, 빌드 및 CI와 같은 관련 검사 124건 통과. 전체 브라우저 탐색 엔진과 무관한 테스트는 생략했고 lint 명령은 없다. 독립 리뷰에서 출처 충돌, 미검증 판정, 집계 상쇄, HTML 신뢰 경계 문제를 확인해 보완했다. 실제 검증 범위가 제한된 프로젝트는 별도 후속 평가가 필요하다.
