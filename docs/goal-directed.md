# React 소스 기반 목표 검증

로컬 테스트 앱의 기존 설정에 `isolatedExploration: true`를 지정한다. UI 계측 플러그인이 JSX 위치를 제공해야 각 클릭을 목표에 연결할 수 있다. 서버와 로그인 상태는 테스트용으로 준비한다. 아래 명령에서 서버 주소와 프로젝트 경로는 실제 로컬 값으로 바꾼다.

```sh
npm run build
node packages/cli/bin/app-storyboard.js capture --project /path/to/app --server-url http://127.0.0.1:5173 --goal-directed --exploration-mode full
node packages/cli/bin/app-storyboard.js capture --project /path/to/app --server-url http://127.0.0.1:5173 --goal-directed --exploration-mode full --resume /path/to/run
node examples/accuracy/goal-evidence.mjs /path/to/run/result.json
```

설정 파일에서 `goalDirected`를 켜도 된다. 기본 탐색은 기존 방식을 유지한다. 목표 방식에서 모드를 생략하면 fast를 사용한다. 전체 모드의 재개는 같은 엔진과 소스, 세션, 서버, 설정 및 서명된 체크포인트를 요구한다. 중간 파일에는 정적 목표 목록을 생략하며 재개 시 다시 만든다. 완료 결과의 `goalGraph`는 선택 필드다.

## 실행과 판정

1. 라우터의 렌더 진입점과 React 루트를 따라가고 누락된 컴포넌트의 JSX도 찾는다. 선언과 호출 위치, 상태를 읽는 조건, 상태를 쓰는 동작, 읽기 의존성, 후보 경로를 연결한다. `unexpanded`는 미해결 참조 집계이며 누락 화면 수와 다르다. `truncated`가 참이면 정적 목록이 잘렸다.
2. `scenario`는 정적으로 연결한 선행 단계 후보 중 짧은 경로다. 빈 경로는 순환 등으로 시작점을 찾지 못한 경우다. 조건의 참·거짓과 모든 입력값을 푸는 기능은 없다. 실제로 렌더링된 안전한 조작만 대기열에 넣고, 브라우저에서 확인한 출발 상태와 복원 가능한 경로를 재사용한다. 후보 밖 동작도 대기열에 남는다.
3. 로그인과 권한은 테스트 세션을 따른다. 검색 등 기존에 허용한 입력만 실행한다. 확인할 수 없는 권한과 인증을 만들어 내지 않는다. 명시한 대역이 우선이다. 격리된 설정에서 고정 읽기와 명확한 응답 타입을 대조할 수 있을 때만 문자열과 숫자로 구성한 테스트 데이터를 사용한다. GraphQL은 실제 조회 문서와 타입의 필드 구조가 일치해야 한다. `generated-mock`은 생성한 값이라는 뜻이다. 사업 규칙이나 운영 응답의 정확성을 보증하지 않는다. `goal-unverified`는 자동 대역을 적용하지 못한 근거다.
4. `observations`의 `event`로 탐색 기록을 찾아 출발점과 실제 도착점을 확인한다. `confirmed`는 예측한 경로 또는 새 조건부 요소가 실제로 확인된 경우다. `observed`는 전환만 관찰한 경우, `different`는 예측한 목적지와 다른 경우, `unverified`는 실행 증거가 부족한 경우다. `via`는 소스에 연결할 수 있었던 선행 동작만 포함한다. 온전한 재생 경로는 해당 이벤트의 traversal에 있다.
5. `queries`는 같은 경로에서 서로 다른 쿼리로 실행한 대응 동작만 비교한다. 출발·도착 지문과 경로가 모두 맞아도 해당 동작에 한정된 관측이다. 쿼리별 상태를 합치지 않는다.
6. 선택 사항인 `--goal-ai`는 직접 capture 명령에 추가한다. 명시적인 비용 제한은 환경 변수 `APP_STORYBOARD_MAX_AI_CALLS=1`로 설정한다. 후보 ID, 동작 종류, 제한된 의도 단서와 의존 관계만 보내며 검증된 브라우저 결과와 제안은 분리한다. 응답에 없는 URL, 임의 코드나 클릭 명령을 만들어 실행하지 않는다. AI가 실패해도 기존 후보를 사용한다.

## 검증

```sh
npm run typecheck --workspaces
node --test tests/source-goals.test.mjs tests/goal-contracts.test.mjs tests/startup-final-render.test.mjs
npm test
node examples/accuracy/react-benchmark.mjs --independent --mode fast --output /path/to/new-control
node examples/accuracy/react-benchmark.mjs --independent --mode fast --goal-directed --output /path/to/new-goal
```

독립 벤치마크의 출력은 의존성을 찾을 수 있는 저장소 안의 새 경로를 사용한다. 두 실행의 truth.json 해시를 비교한다. 대조군과 목표군에 이전 결과를 채워 넣지 않는다. 실서비스 규모 평가에는 별도로 고정한 로컬 소스 사본, 모의 데이터, 세션 및 원본 정답표가 필요하다. 이 자료들은 저장소에 배포하지 않는다.

### 짧은 경로의 재사용 범위

같은 루트에서 같은 화면·인스턴스·상태에 도달한 경우 기존 접두어와 새 접두어의 출발 주소, 지문, 데이터 사용 여부, 현재 상태 깊이를 대조한다. 새 경로의 클릭 수와 데이터 깊이가 모두 줄고 기존 접두어가 일치해야 대기 중이거나 데이터 깊이로 막힌 경로를 갱신한다. 입력, 데이터 프로필, 별도 시나리오, 상세 조회 제약이 있는 경로는 적용 대상에서 제외한다.

교체된 경로는 열린 탭을 넘겨받지 않고 새로 재생한다. 중간 화면마다 URL과 지문을 검사하고 최종 클릭까지 실행해야 전환을 저장한다. 같은 지문이 브라우저 이력, 메모리 상태, 모의 쓰기 이후의 내부 상태까지 보증하지는 않는다. `shorterPaths`는 갱신 횟수이며 검증 성공 수와 구분한다.
