# Visual Storyboard 사용법

대상 프로젝트 디렉터리에서 `app-storyboard analyze` 또는 `app-storyboard wireframe`을 실행한다. Codex 에이전트가 파일과 사용자 동선을 검토하고, CLI가 React Router와 원본 JSX에서 화면, 탭, 반복 템플릿, 조건부 콘텐츠를 추출한다. 기본 실행에 필요한 입력은 프로젝트 소스와 에이전트 설정이다.

배포 패키지는 소스 저장소에서 다음 명령으로 만들고 설치할 수 있다. 선택적인 앱 캡처에는 Playwright Chromium이 필요하다.

```bash
npm run pack:cli
npm install -g .app-storyboard/package/app-storyboard-0.1.0.tgz
```

발견, 캡처, 뷰어를 따로 실행할 수도 있다.

```bash
app-storyboard discover --project /path/to/web
app-storyboard wireframe --plan /path/to/discovery/plan.json
app-storyboard capture --plan /path/to/discovery/plan.json --server-url http://127.0.0.1:5173
app-storyboard view --result /path/to/saved/run
```

`discover`는 기본적으로 모든 분석 대상 소스를 검토한다. 큰 소스는 원본 줄 번호를 유지한 채 나누고, 누락된 검토는 더 작은 묶음으로 재시도한다. 파일 검토가 끝나면 실행 방법이 빠진 화면과 상위 화면의 소스 근거를 모아 진입 시나리오를 한 번 더 계획한다. 검토한 파일의 해시와 근거를 묶음마다 체크포인트에 저장한다. `--resume <plan.json>`을 주면 해시가 일치하고 근거가 검증된 부분을 재사용한다. `--jobs`는 동시에 처리할 묶음 수이며 기본값은 4다. `--max-batches`를 명시하면 검토 범위를 제한해 부분 계획을 만들 수 있다.

**Source discovery**에서 파일 검토와 화면 간 관계 검토를 각각 확인할 수 있다. 관계 검토는 진입점에서 자식 컴포넌트, 콜백, 상태 변경, 요청과 목적지 조건을 따라간다. `structure.relationshipAnalysis`에 검토한 진입점의 원문 인용과 검토가 남은 진입점을 기록한다. `structure.transitions`의 동일한 화면 전환 ID에 원문 근거와 실행 결과를 연결한다. 재생 단계와 조회 요건은 캡처를 요청할 때 계획한다.

기본 보드는 읽기 전용 와이어프레임이다. 반복 목록은 원본의 아이템 JSX를 템플릿으로 표시한다. JSX에서 읽은 문구는 화면에, 동적 값은 필드 표현으로 표시한다. 화면 카드는 전체 코드 흐름을 열고, 카드나 버튼을 선택하면 그 요소의 핸들러와 후속 화면, 소스 위치를 연다. 직접 선언된 링크와 코드에서 추론한 전환은 상세에 구분해서 표시한다. 원본을 해석하지 못한 요소는 화면 상세의 **Information**에서 확인한다.

## 선택적인 앱 캡처

`analyze --with-capture`는 같은 화면 ID에 프리뷰와 앱 재생 결과를 따로 저장한다. 이미 실행한 테스트 서버는 `--server-url`로 지정한다. 주소를 생략하면 대상 프로젝트에 설치된 Vite를 사용한다. 프리뷰는 소스에서 import 가능한 컴포넌트, 부모의 props, Context/Provider, React Router, TanStack Query, 공개 `getState/setState` 저장소, CSS와 조회 Mock을 조합한다. 독립 렌더링이 어려운 상세는 import 가능한 상위 컴포넌트에서 원본 클릭을 재생할 수 있다. 프리뷰에서만 지원하는 입력 단계는 합성 값으로 네이티브 입력과 선택을 수행한다. Vite가 임시 진입 모듈을 제공하며 대상 프로젝트의 원본 파일은 읽기 전용이다. 프리뷰가 실패하면 브라우저 오류, 읽기 요청과 표시 검증 실패를 다음 분석에 넘긴다.

보드는 프리뷰 캡처를 우선 표시한다. 같은 화면에 캡처가 둘 다 있으면 화면 상세에서 **Component preview**와 **App capture**를 전환한다. 프리뷰가 있는 보호 화면의 앱 재생에는 기존 테스트 세션이 필요하며, 두 결과는 상세 패널에서 각각 표시한다. `--preview-only`와 `--app-only`로 실행 범위를 선택한다. `--preview-for`에 경로나 화면 ID를 지정하면 해당 분기에 프리뷰 시도를 한정한다. `--preview-limit`는 시도할 화면 수, `--preview-attempts`는 프리뷰 계획·렌더링 시도 수를 제어한다. 기본 프리뷰 시도 수는 3이다.

앱 재생은 관찰한 제어 요소, 읽기 요청과 검증 실패를 다시 분석한다. 새 화면에 도달하면 검증된 선행 클릭을 재사용해 후속 단계로 이어간다. 같은 출처에서 관찰한 읽기 경로와 소스의 타입 계약이 확인되면 Mock을 시도한다. 변화가 멈추거나 `--max-passes`에 도달하면 실행을 끝내고 각 패스의 결과 위치와 종료 사유를 저장한다.

`capture --plan … --repair`는 실행에 실패한 시나리오를 한 번 보정한다. `--plan-only`는 그래프의 진입점과 시나리오만 검증한다. 평소에는 계획 전환을 먼저 재생하고 브라우저에서 확인한 링크와 클릭을 추가로 탐색한다. `--no-view`는 결과를 저장하고 종료한다.

설정 또는 DOM 기반 탐색으로 바로 캡처하려면 `capture`를 사용한다. 대상 서버가 Vite 플러그인 `storyboard()`를 사용하면 DOM 요소와 원본 JSX를 연결한다. CLI가 Vite를 시작할 때는 이 플러그인을 실행 중에 붙인다.

```bash
npx app-storyboard capture --project /path/to/web --server-url http://127.0.0.1:5173 --config ./app-storyboard.config.json
npx app-storyboard view --result /path/to/saved/run
```

캡처 보드는 사용자 동선과 관찰된 화면을 표시한다. 소스가 새 콘텐츠나 작업 단계로 분류한 상세 팝업과 모달은 주소가 유지되어도 출발 화면과 화살표로 연결한다. 로딩, 오류, 필터 등 보조 상태는 화면 상세의 **States**에서 연다. 요소를 선택하면 저장된 코드, 핸들러, 호출 관계와 관찰된 목적지를 확인할 수 있다.

## 테스트 데이터와 화면 준비 조건

`viewport: "mobile"`은 390×844 크기로 캡처한다. `readiness.screens`에 `content`, `visible`, `hidden`, `text`를 지정해 실제 본문, 결과 목록, 에러 메시지를 기준으로 준비 상태를 확인할 수 있다. `failOnBlockedData`를 켜면 해당 경로의 차단된 같은 출처 데이터 요청도 미완료 원인으로 표시한다. `network.requiredReads`는 필수 GET의 성공 응답을 요구한다.

`network.mocks`는 지정한 GET에 로컬 JSON을 돌려준다. `network.allowReads`와 `network.allowGraphqlReads`는 정확히 일치하는 로컬 테스트 읽기만 허용한다. GraphQL에는 작업 이름과 쿼리 문서 원문을 제공한다. 계정이 필요한 화면은 테스트 서버의 접근 조건을 준비하고 로그인 안내와 본문을 구별하는 준비 조건을 설정한다.

## 명시적 사용자 시나리오

자동 판단만으로 실행하기 어려운 동작은 테스트 데이터를 준비한 뒤 `scenarios`에 추가한다. 각 단계의 `selector`는 사용자가 누를 컨트롤 하나에 대응하며 `expect`는 클릭 결과를 확인한다. 같은 URL의 팝업은 `visible` 또는 `text` 같은 결과 조건을 사용한다. 문서가 새로 열리는 이동에는 정확한 로컬 `url`을 지정한다.

```json
{
  "viewport": "mobile",
  "startUrls": ["/home"],
  "readiness": {
    "screens": [{ "path": "/home", "content": "main h1" }]
  },
  "network": {
    "mocks": [{ "url": "/api/example", "json": { "items": [{ "name": "전망대" }] } }]
  },
  "scenarios": [
    {
      "name": "검색에서 장소까지",
      "startUrl": "/home",
      "steps": [
        {
          "selector": "button[aria-label='검색']",
          "label": "검색 열기",
          "expect": { "visible": ["[role='dialog'] [data-testid='result']"] }
        },
        {
          "selector": "[data-testid='result']",
          "label": "전망대 상세 보기",
          "expect": { "url": "/places/1", "text": ["전망대"] }
        }
      ]
    }
  ]
}
```

시나리오의 각 단계는 새 브라우저 컨텍스트에서 시작 화면부터 재생한다. 로컬 테스트용으로 등록한 읽기만 클릭 후에도 허용한다. 폼 제출, 팝업으로 열리는 문서, 등록되지 않은 데이터 요청은 제한한다. 확인 조건을 충족하면 관찰한 클릭 전이가 저장된다. 조건을 충족하지 못한 단계는 진단에 기록하고 이후 단계의 재생을 중단한다.

## 섹션 분류

스토리보드는 화면에 표시된 로컬 내비게이션 링크의 순서와 라벨을 사용한다. 화면 아래에 고정된 내비게이션을 먼저 확인하고, 일반 웹에서는 본문 바깥 내비게이션 또는 CLI 시작 URL을 사용한다. 내비게이션이 여러 개면 `navigation.selector`에 원하는 내비게이션의 CSS 선택자를 설정할 수 있다.

각 루트부터 관찰된 클릭과 본문의 내비게이션 링크를 여러 단계 따라간다. 다른 루트에 진입하면 해당 탭이 소유한 화면으로 간주한다. 여러 루트에서 도달한 화면은 **Shared/Common**에 하나만 표시한다. 외부 진입점이 확인된 로컬 경로는 `navigation.externalEntries`에 지정한다. 도달 관계나 외부 진입 근거가 아직 없는 화면은 **Unclassified**에 남는다. 캡처에 실패한 후보에는 관찰된 경로와 실패 사유가 표시된다. **Jump to section**은 선택한 그룹에 맞춰 캔버스를 확대한다.

## 탐색 한도

`app-storyboard.config.json`의 `maxNodes`는 고유한 캡처 프레임의 최대 개수다. 기본값은 250이다. 한 화면의 최초 상태는 1개로 차감하고, 같은 화면의 다른 인스턴스나 고유한 UI 상태는 각각 한 프레임으로 차감한다. 동일한 인스턴스에서 이미 저장한 상태로 돌아오면 전이만 기록한다.

시작 URL과 메인 내비게이션 루트를 먼저 저장한다. 각 루트의 직접 전이와 연결 화면, UI 상태, 더 깊은 동작 순으로 탐색한다. 같은 단계에서는 탭을 번갈아 탐색하고, 예산이 빠듯하면 아직 후속 프레임이 없는 탭을 우선한다. `maxStatesPerScreen`의 기본값은 50, 자동 UI 상태의 `maxStateDepth`는 2, 전체 `maxDurationMs`는 120000이다. 한도에 걸린 후보는 이유가 표시되고, **Exploration diagnostics**에서 사용한 프레임, 남은 예산, 제한으로 건너뛴 화면과 동작 수를 확인할 수 있다.

## 인증 세션과 응답 출처

`network.graphqlMocks`는 `url`, `operationName`, `document`, `json`을 받는다. URL, 작업 이름과 읽기 문서가 모두 일치하면 설정한 응답을 브라우저 안에서 반환한다. 실제 로컬 테스트 API에 보낼 읽기는 `network.allowGraphqlReads`에 등록한다. 뷰어에 **Mock data**와 **Test API**가 표시되며 요청 상세에서 작업 이름, HTTP 상태, 차단·인증 실패 사유를 확인할 수 있다. HTTP가 200이어도 GraphQL 오류는 별도로 기록된다. 반드시 성공해야 하는 읽기는 `readiness.screens[].requiredGraphql`에 이름을 설정한다. 자동 Mock은 타입과 요청 문서를 검증할 수 있는 읽기에 적용한다. 로그인 세션, 외부 SDK와 쓰기 동작은 각 실행의 미검증 사유에 남는다.

게스트 분석은 일반 명령으로 실행한다. 별도로 검증한 테스트 계정의 세션을 쓸 때는 같은 로컬 웹 주소에서 표준 로그인으로 Playwright 상태를 만든다. 상태 파일은 테스트 계정 전용이며 Git과 캡처 결과 폴더 밖의 비공개 경로에 둔다.

```bash
npx playwright codegen --save-storage /private/path/test-storage.json http://127.0.0.1:5173/login
npx app-storyboard capture --project /path/to/web --server-url http://127.0.0.1:5173 \
  --start-url /me --storage-state /private/path/test-storage.json --config ./authenticated.config.json
```

로그인 후 본문까지 열린 테스트 브라우저를 닫으면 Playwright가 지정한 파일에 저장한다. 분석기는 상태를 읽기만 하고 세션 원문, 헤더, 요청 본문, API 응답 본문을 결과에 포함하지 않는다. `readiness.screens[].authGate`는 로그인 안내 요소의 선택자다. 게스트 결과에는 안내 상태가 표시되고, 테스트 상태를 불러온 실행에서 같은 안내에 도달하면 미완료로 남는다. `privacy.mask`에 계정 표시 영역의 CSS 선택자를 등록하면 캡처 이미지와 연관 요소의 라벨을 가린다. 합성 사용자와 테스트 데이터로 실행한다.

두 결과를 한 주소에서 보려면 `--result`를 반복한다. 첫 결과가 기본으로 열리고 상단 **캡처 세션**에서 저장된 비로그인 화면과 로그인 화면을 전환할 수 있다.

```bash
npx app-storyboard view --result /path/to/guest/run --result /path/to/signed-in/run
```

HAR 기록·재생은 현재 지원 범위 밖이다. 저장된 응답이 필요하면 개인 정보가 제거된 읽기 응답을 Mock 설정에 사용한다.

## 마실 로그인 화면 미리보기

마실과 Storyboard의 의존성을 설치하고 Storyboard를 빌드한 뒤 같은 터미널에서 실행한다.

```bash
npm run build
node examples/masil-auth-preview.mjs ../routeone
```

소스에서 발견한 동작을 검증할 때는 예제의 기존 시나리오 대신 생성된 계획을 전달한다. 예제의 로그인과 합성 데이터 환경은 그대로 사용한다.

```bash
app-storyboard discover --project ../routeone/apps/web
node examples/masil-auth-preview.mjs ../routeone --plan /path/to/discovery/plan.json
```

이 예제는 루프백 Vite 서버에서 마실의 기존 로그인 폼을 연다. 인메모리 테스트 계정과 서버의 실제 로그인 resolver, 인증 context를 사용한다. `/my-route`와 `/me`에서 시작해 내비게이션이 가리키는 네 탭을 수집한다. 홈의 추천 코스에는 합성 Mock을 사용하고, 내 루트·공유 루트·내 정보는 로그인한 로컬 테스트 API에서 읽는다. 각 탭에서 언어 설정, 사용법 팝업, 기본 지역 설정으로 이어지는 읽기 전용 동작을 재생한다. 캡처는 표준 입력의 `--storage-state -`로 세션을 받아서 결과 폴더에 화면과 진단을 저장한다. 로그인 안내, 필수 GraphQL 응답 실패, 보호된 본문 누락은 실패로 처리한다. 사용자 정보 응답을 Mock으로 확인하려면 예제에 `--mock-profile`을 붙인다. 이 경우에도 루트 조회는 실제 테스트 서버에서 세션 확인을 거친다.

마실 웹의 로그인 상태는 같은 출처의 `localStorage`를 기반으로 한다. 브라우저의 주소와 포트를 바꾸면 그 저장소는 공유되지 않는다. 표준 Playwright 상태를 복원할 때 로그인 직후의 Zustand 사용자 캐시도 함께 들어가면, 내 정보 화면은 해당 캐시를 사용해 `Me`를 호출하지 않을 수 있다. 이렇게 캡처하는 설정은 계정 본문 표시를 확인하고, 서버까지 확인해야 할 때는 이 예제처럼 사용자 캐시 없이 검증한다. 앱이 시작하면서 요청하는 세션 갱신 Mutation은 캡처 정책에 따라 차단되므로 현재 유효한 테스트 세션을 사용한다.
