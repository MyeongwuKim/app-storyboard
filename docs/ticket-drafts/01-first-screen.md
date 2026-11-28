# 01. 시작 URL 하나를 분석해 첫 화면 열기

**구현 단계** 1단계

**상태** 완료

**선행 티켓** 없음

## 구현할 동작

실행 중인 로컬 React + Vite 테스트 앱에서 화면 하나를 캡처하고 저장 결과를 React Flow에서 연다.

## 실행 완료 기준

- [x] 테스트 앱을 실행하고 현재 디렉터리에서 `app-storyboard analyze`를 실행하면 Playwright 캡처와 Screen → Instance → 초기 State가 저장된다. 프로젝트 경로와 서버 URL은 CLI 옵션 또는 설정으로 지정할 수 있고, 충돌 시 옵션이 우선한다.
- [x] `app-storyboard view`에서 실제 캡처가 있는 Screen 노드를 선택해 큰 이미지를 연다. 대상 서버를 종료한 후에도 같은 결과를 다시 열 수 있다.
- [x] 종료된 서버를 대상으로 분석하면 URL과 접속 실패 원인이 표시된다. 테스트 페이지의 데이터 요청과 외부 요청이 차단되며 버튼 핸들러는 실행되지 않는다.

## 실행 및 검증

`npm ci`, `npx playwright install chromium`, `npm run build` 순서로 준비한다. 한 터미널에서 `npm run fixture`를 실행한다. 다른 터미널에서 아래 명령으로 캡처를 만들고, 출력된 결과 디렉터리를 뷰어에 전달한다.

```sh
npm exec -- app-storyboard analyze --project tests/fixtures/vite-app --server-url http://127.0.0.1:5173
npm exec -- app-storyboard view --result <결과-디렉터리>
```

실행은 시작 URL 하나를 대상으로 한다. 리디렉션이 필요한 화면은 최종 로컬 URL을 지정한다.

`npm run build`, `npm run typecheck`, `npm test`를 통과했다. Playwright 통합 테스트에서 요청 차단, 버튼 미실행, 접속 실패 안내, Vite 종료 후 캡처 열기와 데스크톱·모바일 뷰어를 확인했다.

[티켓 목록](index.md) · [MVP 기술 명세](../mvp-spec.md)
