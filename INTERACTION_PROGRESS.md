# PR #6 입력과 스타일 안정화

2027-01-01 KST. 1d63b37에서 분기했다. 제품 AI 분석과 재시도는 0회다. 기존 JSON의 105개 상태, 613개 전환, 12개 여정을 재사용했다. 제품 AI 입력·출력 토큰은 0이며 개발과 독립 검토 세션의 토큰은 미측정이다. 원본이나 정답표를 수정하지 않았다.

## 근거와 판정

Redux f4b3ab9ac5370c5520d08383c5fc88e1e1c64587 examples/todomvc. PR #5의 accuracy-offline.zip에서 원본 비교 이미지, evidence의 truth, verdicts, results, EVIDENCE, ACCURACY_PROGRESS와 todo의 board, report를 확인했다. 경로 정답의 SHA-256은 9242dfeb537a87c3e78fd70f8921648e0bdf8671c816cc9e05e99a4281c04b74다.

독립 QA가 격리한 원본 React 앱을 Playwright에서 실행했다. 원본의 두 크기 24회 경로 결과는 PR #5 원본 로그와 바이트 단위로 같았다. 보드는 오프라인 Chromium의 1440×900 창에서 390×844 또는 1440×900 프레임을 선택했다. 모든 경로를 초기 상태부터 실행하고 확인이 필요한 분기는 상태 시뮬레이션을 선택했다. 기기별 결과가 같았다.

|측정|원본 앱|PR #5|동일 JSON 재렌더|로컬 CSS 포함|
|---|---|---|---|---|
|390 동결 경로|12/12|6/12|8/12|9/12|
|1440 동결 경로|12/12|6/12|8/12|9/12|
|편집란 별도 관찰, 각 폭|12/12|6/12|11/12|12/12|

1–6은 Completed, All, 행 완료, Active, Completed 재선택, 완료 행 제거다. 모두 유지됐다. 아래 표에서 유형은 INTERACTION_PLAN.md에 적은 최초 실패 유형이다.

|번호|원인과 수정|최종 결과|
|---|---|---|
|7|유형 3. 입력란 일괄 잠금과 키 이벤트 누락. 새 항목 입력을 저장된 초안과 연결|Read book 추가, 입력 초기화|
|8|유형 3. 같은 문제로 후속 완료·필터 불가. 중간 확인 버튼이 숨은 채 남는 문제도 제거|두 번째 항목만 표시|
|9|유형 2. doubleClick 저장 후 DOM 연결 누락|Plan walk 편집 진입|
|10|유형 2. 편집 진입 불가|Visit park로 변경하고 Enter 저장|
|11|유형 2. 편집 진입 불가|빈 값 Enter 후 항목과 푸터 제거|
|12|유형 4·5. 빈 label의 폭 0, JS에서 인용된 패키지 CSS 누락|전체 완료 후 복귀|

9–11은 편집 상태의 중간 단계에서 동결 검증에 실패한다. 원본 TodoItem.js의 편집 분기에는 표시용 label과 checkbox가 없다. 원본 기록은 편집 중인 li를 한 행으로 세지만 기존 보드 관측기는 li label을 센다. 별도 검사는 이 단계에서만 실제 행 수, 편집 input 값, 표시용 레이블과 체크박스가 없는지 확인한다. 유형 6에 해당하는 이 차이를 공식 점수에서 보정하지 않았다. 편집 후 최종 상태도 비교했다.

## 구현 및 제약

- c170d2a, b568b4e. renderer/interaction.js가 입력 예시의 값, 요소 종류, 컴포넌트·클래스·id와 반복 행을 대조한다. 일치하는 초안이 하나인 경우에만 후속 키와 blur 동작을 연결한다. JS, 조건 문자열, 사용자 함수를 평가하지 않는다. 확인이 필요한 분기는 기존 근거 패널을 거친다. 명시적 읽기 전용·비활성 제약을 유지하며 클릭 전용 입력 컨트롤은 클릭할 수 있다.
- 원본 TodoTextInput.js:17–35에는 Escape로 편집을 취소하는 동작이 없다. Escape 후 편집값을 유지했다. 명시적 Escape 취소는 별도 렌더러 테스트에서만 확인했다. blur는 공백 두 칸을 그대로 저장하고 Enter는 공백 편집을 삭제하거나 새 입력을 비웠다. 신규 입력 blur는 초안을 유지했다. 추가 조작은 양 폭 각각 6/8이다. 저장 예시 밖의 문자열로 추가·수정한 두 경로는 원본만 성공했다. contentEditable, 임의 문자열 변환·검증, 전체 폼 제출이나 비동기 서버 처리는 지원하지 않는다.
- 8525230. MainSection.js의 전체 선택은 읽기 전용 input 옆의 독립적인 onClick label이다. htmlFor를 만들어 붙이지 않았다. 인접 형제 규칙으로 60×34와 회전이 복구됐다. 실제 htmlFor와 id가 있는 일반 사례는 카드별 id로 native 연결했다. 가상 요소 장식과 실제 span을 구분했다.
- 최초 분석 경로에는 설치된 CSS가 없었다. 검증 사본에 격리된 원본 실행에 사용했던 로컬 todomvc-app-css 2.2.0만 복사했다. 설치 스크립트, 원격 다운로드, 수동 CSS 입력은 없었다. 기존 sheet 인용이 CSS 파일 대신 src/index.js:7을 가리킨 것도 문제였다. 정적 import와 패키지 진입점을 따라 읽고 본문 스타일을 선택 필드로 보존했다. 안전 스타일 검사와 이전 계약 지문을 유지했다. 수집기는 로컬 의존성 없음, 외부 URL 필요, 미지원 import 및 런타임 확인 필요를 실패 근거로 남긴다. CSS 해시 94a3fa4ef46ba6b6fcab95df31798a422f0a0e30d241ef76952c9ed3ac53e57a.
- 스타일 갱신은 사본에서 prepareVisuals, progress, validate를 호출했다. 최상위 metadata, elements, design만 달라졌다. 누락 전환을 생성하거나 최초 자동 분석 성공으로 집계하지 않았다.

## 디자인 비교

동일 데이터 검사는 원본 앱에서 편집으로 첫 항목을 Plan walk로 맞췄다. 초기 전체 프레임에서 다른 픽셀 비율이며 수치가 낮을수록 차이가 작다.

|조건|390 전 → 후|1440 전 → 후|
|---|---|---|
|기존 데이터 차이 포함|8.940% → 2.111%|3.824% → 0.635%|
|동일 문구|8.924% → 1.996%|3.819% → 0.606%|
|위치·크기 차이|13 → 5|13 → 6|
|스타일 차이|13 → 6|13 → 6|

배경 SVG 데이터 URI, 동적 hover, placeholder, 필터 링크가 button으로 저장된 부분과 간격, 테두리 및 글꼴 차이가 남았다. 스타일 완전 일치나 화면 전체 정확도로 일반화할 수 없다.

## 회귀 검사와 재현

기존 9개 입력 Wearroom, Daylo, RouteOne, Memos, TakeNote, developerFolio, Jira Clone, RealWorld, Calculator의 평가 키·점수·단계·손실·시각 지표가 이전과 같았다. 별도 결함 5개는 모두 regression이다. Calculator는 저장본 2/8, 개발용 보완본 8/8을 각각 유지했다. Wearroom 36개 화면 DOM 측정값, 모바일 기본과 전환, 탭·필터·빠른 보기·레이어 양방향 선택·근거 확인을 검사했다. 기존 9개와 과거 회귀 사본에서 두 폭의 네 보기까지 20개 구성을 확인했다. 제품 수정 중 회귀본을 먼저 실행했고 이후 리뷰로 수정한 입력은 별도 검사했다.

- Jira Clone은 toolbar, xyz를 입력해 결과 및 빈 상태, TakeNote는 Seed 입력 후 조건 확인을 거쳐 필터 상태로 이동했다. developerFolio는 레이블 내부 슬라이더를 클릭한 뒤 테마 전환을 확인했다. 기존 저장본의 동작이며 원본 앱과 다시 대조한 결과는 아니다.
- 독립 코드 및 보안 검토 후 클릭 전용 필드, 불명확한 입력 매칭, 오래된 확인 버튼을 수정했다. 파일 접근 경계, CSP 및 원격 리소스 제한을 확인했다. 원본 프로젝트별 예외 규칙은 추가하지 않았다.
- npm run build, npm run typecheck 통과. node --test tests/direct-viewer.test.mjs 23건 통과. node scripts/pack-cli.mjs로 패키징하고 interaction.js 포함을 확인했다. 루트 lint 명령은 없다.
- 실행 증거는 .app-storyboard/int6 아래 qa/REPORT.md, qa/final, qa/finalAligned, qa/finalRaw, regress/comparison.json, regress/EVIDENCE.md, viewer.log에 보관한다. 이 디렉터리에서 node serve.cjs로 127.0.0.1:4198을 열 수 있다. 원본과 사본은 외부 저장소에 올리지 않는다.

```sh
cd .app-storyboard/int6/qa
sh run.sh replay ../styled.json
node extras.cjs replay
node summary.cjs replay
sh aligned.sh ../styled.json replayAligned
```

기존 증거 보존을 위해 새 출력 이름을 사용한다. 독립 신규 프로젝트 분석은 하지 않았다. 동결 기준과 임의 입력 한계 때문에 부분 완료다.

## 검사 기록

10:33–10:45 KST 사이의 구현 및 검증이다. b568b4e의 GitHub Offline benchmark는 통과했다. 최종 코드로 다시 평가한 16개 보고서의 CLI evaluationMs 합은 85.387초이며 실제 소요 시간과 다르다. 제품 분석 시간은 신규 실행이 없어 해당하지 않는다.

전체 검사 명령은 node --test --test-concurrency=2 tests/*.test.mjs experiments/ai-source-analysis/runner/*.test.mjs였다. 410.374초, 606건 중 605건 통과, 신규 테스트 1건 실패, 건너뜀 0건이다. 실행 중 추가한 textarea/select/radio 예제에서 출발 요소는 컴포넌트 참조가 없고 도착 요소에만 note 선언을 사용해 같은 필드로 연결되지 않았다. 양쪽에 동일한 선언을 부여한 후 tests/direct-viewer.test.mjs 전체 23건이 통과했다. 기대 상태와 제품 매칭 조건은 그대로다. 606건 전체를 다시 실행하지 않았다.

최종 검증은 reviewed/comparison.json, reviewed/results.json, qa/final/summary.json, tests.log, viewer.log를 참조한다. 검사 수와 공식 12경로 판정은 별개다.

## 최종 인수 재검사 (2027-01-01)

위의 605/606과 편집 보조 검사는 당시 기록이다. 이번에는 acead9a와 426cded의 렌더러에 같은 저장 JSON과 로컬 스타일 지도를 전달했다. 제품 AI 분석과 정답 수정은 0회다.

### 관측 오류와 실제 결함

Redux f4b3ab9ac5370c5520d08383c5fc88e1e1c64587의 examples/todomvc/src/components/TodoItem.js 32–63행은 li를 유지하고 편집할 때 표시용 label과 checkbox를 TodoTextInput으로 교체한다. TodoTextInput.js 38–52행에서 자동 포커스도 선언한다. 기존 관측기는 li label을 행으로 세므로 편집 진입 시 0행으로 판정한다. 반면 기존 DOM 보조 검사는 fill 이전의 포커스 누락을 잡지 못했다. 독립 Playwright에서 원본은 INPUT, 수정 전 보드는 DIV였다.

9b18eb6에서 더블클릭 전환 뒤 대응하는 새 autoFocus 입력란이 하나일 때만 포커스를 복원했다. 전환 재진입을 막고 기존 입력란과 다른 카드에는 적용하지 않는다. 단위 테스트도 fill 전에 확인한다.

### 동결 경로 재실행

각 크기에서 1–8, 12번은 모든 보드 판정에서 통과했다. 표의 차이는 9–11번 편집 진입이다. 기존 qa.cjs와 verdicts.cjs는 그대로 재실행했다. PR #4 공통 점수 산식은 변경하지 않았다.

| 재구성 영역 | 원본 행 기준 | 이전 관측 수정 전 → 후 | 행과 포커스 기준 수정 전 → 후 |
|---|---|---|---|
| 390×844 | 12/12 | 9/12 → 9/12 | 9/12 → 12/12 |
| 1440×900 | 12/12 | 9/12 → 9/12 | 9/12 → 12/12 |

각 경로별 독립 Chromium 컨텍스트에서 네트워크를 차단했다. 보드 외부는 1440×900이고 내부 영역이 원본과 같다. 원본 Use Redux → Updated와 보드 Plan walk → Visit park는 종전 예시 대응을 유지했다. 각 단계에서 li 개수, 표시 행 텍스트와 체크 상태 또는 편집란 한 개의 표시·값·편집 가능 여부·포커스를 원본과 보드에서 같은 방식으로 확인한다. 10번은 Enter 후 바뀐 표시 행과 체크박스 복귀, 11번은 빈 값 제출 후 행과 footer 및 전체 선택 제거를 확인했다. 12경로는 상태 시뮬레이션 확인을 허용하며 픽셀 일치나 일반 입력 처리율을 뜻하지 않는다.

로컬 재실행은 node examples/accuracy/todomvc-acceptance.mjs .app-storyboard/int6/qa/final <새출력폴더>로 한다. 동결 truth.json, original.json, 검토된 reviewed.html의 해시가 일치해야 하며 같은 폴더에 storyboard.json과 map.json도 필요하다. 비공개 실행 자료는 커밋하지 않는다. .app-storyboard/accept6/{before,after}에 observations.json, 이전 verdicts.json과 스크린샷을 보존했다.

### 지원 한계와 회귀

독립 검사 independent/final에서 새 항목 및 편집 필드에 QA custom text를 입력하고 Enter를 눌렀다. 원본은 저장하고 보드는 값과 상태를 유지하며 “이 입력값의 결과는 분석되지 않았습니다.”를 표시한다. 자유 문자열을 저장하고 이후 목록과 비즈니스 규칙에 반영하는 기능은 별도 설계 대상이다.

기존 9개 프로젝트를 포함한 16개 CLI 보고서에서 PR #5 대비 평가 키, 점수, 단계, 손실, 수집된 시각 지표가 일치했다. 기존 미검증 항목은 그대로다. 탭 제거, 크기 변경, 스타일 삭제, 잘못된 이동, 조건부 콘텐츠 누락을 모두 회귀로 탐지했다. 비교용 회귀본 포함 10개 보드 × 두 크기에서 네 보기 전환과 선택 유지를 확인했다. Wearroom의 36개 화면 관측, 양방향 컴포넌트 선택, Calculator 경로 결과는 PR #6 이전 검사 파일과 동일했다. Calculator는 양쪽 모두 최초 2/8, 보완본 8/8이다. TodoMVC 시뮬레이터는 두 크기에서 base → showAActive → 두 화면 비교 → base 초기화가 동작했다.


### 전체 테스트

426cded0834d8e136935355e83482b9e44749880에서 `node --test --test-concurrency=2 tests/*.test.mjs experiments/ai-source-analysis/runner/*.test.mjs`를 실행했다. 406814.749167 ms, 606건 통과, 실패·취소·건너뜀 0건이다. 원본 로그는 .app-storyboard/accept6/full.log에 보존했다. GitHub Actions의 Offline benchmark는 전체 검사와 별도인 부분 검사다.
