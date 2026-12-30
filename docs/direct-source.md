# Codex로 React 소스에서 스토리보드 만들기

`direct`는 Codex가 라우터, 컴포넌트 구현, 스타일과 핸들러를 읽어 화면을 HTML과 CSS로 재구성한다. 원본 앱을 실행하지 않는다. 보드에서 버튼을 누르면 기록된 조건과 상태를 시뮬레이션한다. 실제 서버 응답, 픽셀 일치, 로그인 성공이나 브라우저에서의 원본 앱 동작을 보증하지 않는다. 기존 `source`, `analyze`, `capture` 명령도 계속 쓸 수 있다.

## 처음 실행하기

Node.js 22.12 이상과 인증된 Codex CLI가 필요하다. 독립 검증에는 Codex의 로컬 설정에 `playwright`라는 이름으로 등록한 Playwright MCP와 격리된 테스트 브라우저가 필요하다. 이 작업에서는 Node 24.22.3, Codex CLI 0.180.0으로 확인했다. QA 세션은 사용자의 Codex 설정을 읽으므로 신뢰할 수 있는 Playwright MCP만 연결한 전용 프로필을 권한다.

```sh
npm ci
npm run build
codex login
codex login status
codex mcp list
node packages/cli/bin/app-storyboard.js direct --project /path/to/react-project
```

패키지를 설치했다면 마지막 줄에서 `node packages/cli/bin/app-storyboard.js` 대신 `app-storyboard`를 쓴다. 대상 앱의 개발 서버, 별도 API 모킹, 테스트 계정이나 경로 목록은 필요 없다. 분석은 프로젝트 폴더를 읽을 권한과 선택한 파일을 Codex에 보낼 권한이 있는 환경에서만 실행한다. 숨김 파일과 일부 민감한 이름을 제외하지만 모든 개인 데이터와 비밀을 감지할 수 없다. 민감한 값이 섞인 프로젝트는 먼저 안전한 소스 사본을 준비한다.

1. 처음에는 별도의 Codex 프로세스가 PoC 1.1 지침에 따라 소스를 직접 읽고 단위별 JSON을 작성한다. 진행 중인 페이지와 단위는 표준 오류로 출력한다.
2. 스키마, 참조와 읽은 소스 근거가 일치하면 새 보드를 저장한다. 자동 갱신은 이 단계가 성공해야 새 폴더를 가리킨다. 이전 폴더는 보존한다.
3. 독립 Codex 세션이 원본 기준을 정리하고 Playwright MCP로 임시 루프백 주소의 보드를 대조한다. 데스크톱 1440×900, 모바일 390×844의 스크린샷과 판정은 작업 폴더의 `review-*` 안에 둔다. 사용자 설정, 브라우저 권한 또는 모델 동작에 따라 검증이 끝나지 않을 수 있다.
4. 출력 JSON의 `html` 경로를 브라우저로 연다. 화면 선택, 상태 펼치기, 동작 결과와 소스 근거를 확인한다. 선이 본문을 가리면 연결선을 끄거나 한 화면을 선택해 집중 보기로 전환한다.

## 원본 스타일과 아이콘

평소처럼 프로젝트 경로를 지정한다. 아이콘 패키지는 대상 프로젝트에 설치된 버전에서 읽는다. 리소스 수집기는 번들러 설정, 플러그인, React 컴포넌트나 이벤트를 실행하지 않는다. 분석자가 요소에 남긴 소스 참조와 실제 바인딩만 따라간다. 임의의 원격 파일을 내려받지 않는다.

- **스타일** — CSS, CSS Modules의 원래 클래스, 단순 SCSS 중첩과 변수, Tailwind 4의 기본 테마와 정적 유틸리티를 지원한다. 조건에 맞는 클래스, 조상, 테마, 화면 크기와 안전 여백을 이용해 선언을 계산한다. 각 화면에 허용된 속성만 인라인으로 적용한다. 고정 위치는 카드 안의 절대 위치로 바뀐다. 미디어 쿼리의 기준은 보드에 기록된 앱 크기다. 캔버스를 확대해도 앱의 중단점은 바뀌지 않는다.
- **아이콘** — 정적 JSX, 단순 로컬 SVG와 스프라이트, Lucide, React Icons, Heroicons, React Feather 및 일부 AnimateIcons 번들의 도형을 읽는다. 변형을 결정하는 리터럴과 로컬 디자인 JSON의 일부 필드를 지원한다. 원본 이벤트와 애니메이션은 포함하지 않는다. 패키지의 내보내기 방식이나 SVG 문법에 따라 추출에 실패할 수 있다.
- **이미지와 글꼴** — 배포가 허용된 프로젝트의 디자인 폴더에서 명시적으로 참조된 PNG·JPEG·WebP, WOFF·WOFF2를 내장할 수 있다. 상대 경로, public, 로컬 tsconfig 또는 jsconfig의 단순 경로 별칭을 지원한다. 바이너리당 2,200,000바이트를 초과하면 제외한다. 서비스에서 제공하는 사진은 원본 비율의 자리표시자로 남을 수 있다. 외부 공유 전 포함한 자산의 라이선스와 화면의 민감 정보를 확인한다.
- **지원 한계** — 실행 중 생성되는 styled-components·Emotion 및 라이브러리 테마는 확인할 수 있는 정적 값만 기록한다. 들여쓰기 Sass, 믹스인과 플러그인, 복잡한 선택자·가상 요소, CSS를 내장한 SVG, 임의의 마스크·필터, Phosphor·Material 전용 추출과 아이콘 폰트의 글리프 매핑은 보장하지 않는다. 미지원 선언은 생략될 수 있다. 리소스 확인 실패는 요소의 `computed.issue`와 해당 페이지 진행 상태에서 확인한다.

저장된 JSON은 원본 프로젝트 없이 렌더링할 수 있다. 저장소에서 아래 명령을 사용하면 Codex를 호출하지 않는다. 기존 JSON에 없는 아이콘 정보가 이 과정에서 새로 생기지는 않는다.

```sh
node experiments/ai-source-analysis/renderer/render.mjs /path/to/storyboard.json /tmp/storyboard-copy.html
```

같은 프로세스에서는 파일 해시로 스타일과 도형을 재사용한다. HTML에는 같은 리소스를 한 번만 저장한다. 지침·스키마가 바뀌면 기존 계약 검사에 따라 이전 작업이 재검토 대상으로 표시될 수 있다. 기존 작업을 보존하려면 저장한 HTML이나 JSON을 열어 본다.

## 재조회와 내보내기

```sh
app-storyboard direct --project /path/to/react-project --status
app-storyboard direct --project /path/to/react-project --export /tmp/my-board.html
app-storyboard direct --project /path/to/react-project --verify
```

- 같은 경로와 모델의 저장소는 기본적으로 `~/.app-storyboard/direct/<키>`에 있다. 다른 위치가 필요하면 원본 폴더 밖의 비어 있는 사용자 전용 디렉터리를 `--output`으로 지정하고 후속 명령에도 같은 값을 사용한다. POSIX에서는 최상위 폴더 권한을 0700으로 설정한다.
- `--status`는 AI를 부르지 않는다. `work`는 현재 보드의 작업 폴더다. `pages`는 경로별 단계와 문제, `stale`은 재분석 대상, `reuse`는 재사용 단위다. 소스 근거, 단위 의존성, 파일 목록, 모델 키와 1.1 계약으로 변경을 감지한다. 추적되지 않은 의존성은 감지하지 못할 수 있다.
- `draftHit`와 `htmlCurrent`가 참이면 그 입력에 맞게 조립한 HTML을 열 수 있다. `hit`는 모든 페이지의 독립 검증과 증거 확인까지 통과했을 때만 참이다. 검증에 실패해도 생성한 보드는 남는다. `incomplete`, `pages[].issues`와 검토 폴더의 `assessment.json`을 확인한다. 생성 명령의 종료 코드 0만으로 검증 완료를 판정하지 않는다.
- `--export`는 새 HTML 하나를 원본 및 캐시 밖에 저장한다. 기존 파일을 덮어쓰지 않는다. 변경된 소스의 오래된 결과는 내보낼 수 없다. 내보낸 HTML은 네트워크 없이 볼 수 있고 소스 경로와 예시 데이터를 포함한다.
- 변경이 없는 재실행과 내보내기는 Codex를 부르지 않는다. 검토를 다시 요청하려면 `--verify`를 쓴다. 이전 인증을 보관한 뒤 새로 판정하며 미통과 시 종료 코드가 0이 아니다.
- 기본 신규 실행은 합산 30분 안에 분석과 독립 QA를 각각 최대 한 번 실행한다. 모델 내부의 여러 턴이나 요금에 대한 상한은 아니다. `APP_STORYBOARD_MAX_AI_CALLS=0`으로 새 프로세스를 차단할 수 있다. `STORYBOARD_MODEL`을 지정하면 해당 Codex 모델 ID를 사용한다. 미지정 시 Codex 기본 모델을 사용하며 기본 모델 변경을 자동 감지하지 않는다. 프로세스별 사용량은 공급자가 제공한 경우에만 `store/usage.ndjson`에 남는다.
- 강제 종료 뒤 `writer.lock`이 남으면 안에 적힌 PID와 실행 중인 프로세스를 확인한다. 다른 작성자가 없을 때만 잠금 파일을 별도 경로로 옮긴다. 실패 당시의 작성본은 `author-*`에 남으며 자동 승인되지 않는다.

## 이미 열린 Codex 세션에서 수행하기

`--prepare`는 세션을 초기화하고 `work`, `runner`, `instructions`를 알려 준다. 직접 분석이나 유료 호출은 시작하지 않는다. 인증된 Codex에 아래 작업을 요청한다.

> 출력된 네 지침을 읽고 runner의 files.mjs로만 원본을 탐색해 주세요. 프로젝트의 코드나 명령을 실행하지 말고 각 페이지와 공통 구성의 근거를 work/units에 기록해 주세요. check.mjs로 단위를 확인하고 변경한 단위를 session.mjs stage로 저장하세요. 미확인 항목을 표시하고 기존 정답표나 분석 엔진을 참조하지 마세요.

이후 `direct --project /path/to/react-project --assemble`로 저장한 단위를 조립하고 `--verify`로 별도 검증한다. 기존 1.1 세션을 사용할 때는 원본과 모델 표시가 일치하는 개인용 사본을 사용한다. 임의의 외부 작업 폴더를 신뢰하지 않는다.
