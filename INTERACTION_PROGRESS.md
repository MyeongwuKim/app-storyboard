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
