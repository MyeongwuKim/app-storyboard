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
