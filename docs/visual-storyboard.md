# Visual Storyboard 사용법

대상 프로젝트에서 `app-storyboard analyze`를 실행한다. Codex가 화면과 동선의 근거를 찾고, CLI가 로컬 앱에서 원본 UI를 열어 확인한 화면과 전환을 저장한다. 모노레포에서는 package.json과 워크스페이스 선언에서 프론트엔드를 찾는다. 후보가 여러 개면 `--app <패키지명|상대경로>`로 고른다. 분석 근거와 저장된 계획은 워크스페이스 기준 경로를 계속 사용한다.

배포 패키지는 다음과 같이 만들고 설치한다. 기본 분석에는 Playwright Chromium이 필요하다. 관리 실행에서는 앱의 Vite를 사용한다. 다른 프레임워크에서는 별도로 시작한 테스트 서버의 루프백 주소를 `--server-url` 또는 설정의 `serverUrl`로 전달한다.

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

`analyze`는 같은 워크스페이스의 체크포인트에서 해시와 인용을 검증한 파일 검토를 재사용한다. 검토와 관계 통합 중 미완료된 항목을 이어서 처리하며, 브라우저 캡처 뒤에는 실제 클릭과 데이터 요청을 바탕으로 다음 시나리오를 검토한다. 완료된 계획은 `--plan` 또는 `analysis.plan`으로 전달할 수 있다. 미완료 계획은 체크포인트로 재개하며, 다른 결과 디렉터리의 체크포인트는 `--resume` 또는 `analysis.checkpoint`로 선택할 수 있다. `analysis.reuseResult`를 지정할 경우 동일한 테스트 데이터와 세션으로 생성한 저장 실행을 사용한다. 모노레포는 워크스페이스를 기준으로 실행하고 `--app`으로 웹 앱을 선택할 수 있다.

**Source discovery**에서 파일 검토와 화면 간 관계 검토를 각각 확인할 수 있다. 관계 검토는 진입점에서 자식 컴포넌트, 콜백, 상태 변경, 요청과 목적지 조건을 따라간다. `structure.relationshipAnalysis`에 검토한 진입점의 원문 인용과 검토가 남은 진입점을 기록한다. `structure.transitions`의 동일한 화면 전환 ID에 원문 근거와 실행 결과를 연결한다. 재생 단계와 조회 요건은 캡처를 요청할 때 계획한다.

`wireframe`은 브라우저 없이 읽기 전용 JSX 보드를 만든다. 반복 목록은 원본의 아이템 JSX를 템플릿으로 표시한다. 카드나 버튼을 선택하면 코드 흐름, 요소의 핸들러, 후속 화면과 소스 위치를 볼 수 있다.

## 원본 앱 탐색과 컴포넌트 프리뷰

`analyze`는 앱 캡처를 저장한다. `analyze --with-capture`는 같은 화면 ID에 독립 컴포넌트 프리뷰도 저장한다. 프리뷰는 소스에서 import 가능한 컴포넌트, 부모의 props, Context/Provider, React Router, TanStack Query, 공개 `getState/setState` 저장소, CSS와 조회 Mock을 조합한다. 독립 렌더링이 어려운 상세는 import 가능한 상위 컴포넌트에서 원본 클릭을 재생할 수 있다. Vite가 임시 진입 모듈을 제공한다. 검증된 화면이 하나도 생성되지 않으면 CLI가 저장된 진단 위치와 앱 시작·라우팅·인증·준비 조건에 대한 조치를 출력하고 실패 코드로 종료한다.

보드는 프리뷰 캡처를 우선 표시한다. 같은 화면에 캡처가 둘 다 있으면 화면 상세에서 **Component preview**와 **App capture**를 전환한다. 프리뷰가 있는 보호 화면의 앱 재생에는 기존 테스트 세션이 필요하며, 두 결과는 상세 패널에서 각각 표시한다. `--preview-only`와 `--app-only`로 실행 범위를 선택한다. `--preview-for`에 경로나 화면 ID를 지정하면 해당 분기에 프리뷰 시도를 한정한다. `--preview-limit`는 시도할 화면 수, `--preview-attempts`는 프리뷰 계획·렌더링 시도 수를 제어한다. 기본 프리뷰 시도 수는 3이다.

앱 재생은 관찰한 제어 요소, 읽기 요청과 검증 실패를 다시 분석한다. 검증된 선행 클릭과 캡처를 재사용하고, 새 실행 조건이 생긴 진입점·시나리오·Mock만 다시 검증한다. 동적 라우트는 같은 출처에서 실제 관찰한 링크로 파라미터를 채운다. 같은 실행 조건이 반복되면 종료한다. `--max-passes` 예산을 다 쓰면 마지막 캡처와 검토 상태를 저장하고, 다음 `analyze`에서 미완료 검토를 이어갈 수 있다.

`capture --plan … --repair`는 실행에 실패한 시나리오를 한 번 보정한다. `--plan-only`는 그래프의 진입점과 시나리오만 검증한다. 평소에는 계획 전환을 먼저 재생하고 브라우저에서 확인한 링크와 클릭을 추가로 탐색한다. `--no-view`는 결과를 저장하고 종료한다.

설정 또는 DOM 기반 탐색으로 바로 캡처하려면 `capture`를 사용한다. 대상 서버가 Vite 플러그인 `storyboard()`를 사용하면 DOM 요소와 원본 JSX를 연결한다. CLI가 Vite를 시작할 때는 이 플러그인을 실행 중에 붙인다.

```bash
npx app-storyboard capture --project /path/to/web --server-url http://127.0.0.1:5173 --config ./app-storyboard.config.json
npx app-storyboard view --result /path/to/saved/run
```

캡처 보드는 사용자 동선과 관찰된 화면을 표시한다. 소스가 새 콘텐츠나 작업 단계로 분류한 상세 팝업과 모달은 주소가 유지되어도 출발 화면과 화살표로 연결한다. 로딩, 오류, 필터와 같은 보조 상태와 동일한 라우트의 다른 파라미터는 화면 상세의 **States**에서 연다. 미렌더링 카드의 실제 실패 사유와 진입 조건은 **Information**에서 확인한다. 요소를 선택하면 저장된 코드, 핸들러, 호출 관계와 관찰된 목적지를 확인할 수 있다.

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

`app-storyboard.config.json`의 `maxNodes`는 한 캡처 단계에서 처리하는 고유 프레임의 한도다. 기본값은 250이다. `analyze`의 후속 단계에서는 보존한 이전 프레임에 이 한도만큼 새 프레임을 더할 수 있다. 한 화면의 최초 상태는 1개로 차감하고, 같은 화면의 다른 인스턴스나 고유한 UI 상태는 각각 한 프레임으로 차감한다. 동일한 인스턴스에서 이미 저장한 상태로 돌아오면 전이만 기록한다.

시작 URL과 메인 내비게이션 루트를 먼저 저장한다. 각 루트의 직접 전이와 연결 화면, UI 상태, 더 깊은 동작 순으로 탐색한다. 같은 단계에서는 탭을 번갈아 탐색하고, 예산이 빠듯하면 아직 후속 프레임이 없는 탭을 우선한다. `maxStatesPerScreen`의 기본값은 50, 자동 UI 상태의 `maxStateDepth`는 2, 전체 `maxDurationMs`는 120000이다. 한도에 걸린 후보는 이유가 표시되고, **Exploration diagnostics**에서 사용한 프레임, 남은 예산, 제한으로 건너뛴 화면과 동작 수를 확인할 수 있다.

## 인증 세션과 응답 출처

`network.graphqlMocks`는 `url`, `operationName`, `document`, `json`을 받는다. URL, 작업 이름과 읽기 문서가 모두 일치하면 설정한 응답을 브라우저 안에서 반환한다. 실제 로컬 테스트 API에 보낼 읽기는 `network.allowGraphqlReads`에 등록한다. 뷰어에 **Mock data**와 **Test API**가 표시되며 요청 상세에서 작업 이름, HTTP 상태, 차단·인증 실패 사유를 확인할 수 있다. HTTP가 200이어도 GraphQL 오류는 별도로 기록된다. 반드시 성공해야 하는 읽기는 `readiness.screens[].requiredGraphql`에 이름을 설정한다. 자동 Mock은 타입과 요청 문서를 검증할 수 있는 읽기에 적용한다. 로그인 세션, 외부 SDK와 쓰기 동작은 각 실행의 미검증 사유에 남는다.

`app-storyboard analyze`는 로컬 브라우저와 소스에서 보호 화면을 확인한다. 대화형 터미널에서 유효한 세션이 없으면 테스트 ID·비밀번호, Chromium 직접 로그인, 기존 Playwright 상태 파일, 게스트 진행 중 하나를 선택한다. 기본 로그인 탐색은 실제 페이지의 입력과 제출 컨트롤을 사용하며, 시험 제출에서 확인한 로컬 인증 요청을 승인받아 한 번 전송한다. 컨트롤이 여러 개거나 인증 방식이 복잡하면 직접 로그인에서 앱 UI를 사용한다.

직접 로그인 동안 외부 인증 제공자는 사용자가 승인한 정확한 HTTPS origin만 접근할 수 있다. 터미널에 인증 요청 승인 안내가 나오면 `allow` 또는 `deny`를 입력하고, 브라우저에서 로그인을 끝낸 뒤 `done`을 입력한다. 보호 화면이 읽기 전용 컨텍스트에서 열리는 것을 확인한 뒤 캡처를 시작한다. 로그인 경로가 자동으로 발견되지 않으면 `auth.loginPath`와 `auth.protectedPaths`를 설정할 수 있다. 입력을 기다릴 수 없는 환경은 유효한 세션이 없으면 게스트로 진행한다.

관리 세션에는 대상 origin의 쿠키와 브라우저 저장소가 포함된다. 계정 별칭은 `--session <alias>`로 선택한다. `--reauth`는 세션을 다시 만들고, `--forget-session`은 해당 별칭의 로컬 상태 파일을 지우며, `--guest`는 비로그인 상태를 사용한다. 세션은 기본적으로 `~/.local/state/app-storyboard/sessions`의 비공개 경로에 저장된다. 비밀번호는 로컬 로그인 중에만 사용한다. 새 세션에서는 같은 소스 체크포인트로 분석을 이어가며, 캡처 캐시는 계정 세션과 분리해 확인한다.

설정에 `storageState`와 `serverUrl`을 두면 같은 `app-storyboard analyze` 명령으로 세션을 사용할 수 있다. 관리 Vite를 사용할 때는 `serverPort`를 세션을 만든 포트로 지정한다. `storageState`의 상대 경로는 설정 파일 기준이다. 별도 테스트 설정은 `APP_STORYBOARD_CONFIG`로 읽을 수 있다. `network`에는 읽기 Mock과 로컬 테스트 API 규칙을, `dataEndpoint`에는 소스 근거로 합성 데이터를 만들 로컬 읽기 경로를 설정한다.

```bash
npx playwright codegen --save-storage /private/path/test-storage.json http://127.0.0.1:5173/login
npx app-storyboard capture --project /path/to/web --server-url http://127.0.0.1:5173 \
  --start-url /me --storage-state /private/path/test-storage.json --config ./authenticated.config.json
```

로그인 후 본문까지 열린 테스트 브라우저를 닫으면 Playwright가 지정한 파일에 저장한다. 수동 상태 파일도 Git과 결과 폴더 밖에 둔다. `readiness.screens[].authGate`는 로그인 안내 요소의 선택자다. `privacy.mask`에 계정 표시 영역의 CSS 선택자를 등록하면 캡처 이미지와 연관 요소의 라벨을 가린다. 자동 마스킹은 모든 형태의 개인정보를 식별할 수 없으므로 합성 사용자와 테스트 데이터로 실행한다. 브라우저가 차단한 요청의 범위에는 로컬 백엔드의 운영 DB 연결이나 서버 측 프록시가 포함되지 않는다.

원본 앱에서 관찰한 차단·빈 응답과 타입 계약을 대조해 Mock을 만들 수 있다. REST 래퍼의 경로나 쿼리 값이 동적이어도 소스에서 URL 형식을 확인할 수 있으면 합성 값을 대입한 정확한 URL을 사용한다. 목록 ID와 상세 요청·응답 ID를 함께 검증한다. 런타임에서만 만들어지는 URL, 확인할 수 없는 요청 계약과 여러 단계의 외부 인증은 별도 테스트 설정이 필요할 수 있다.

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
