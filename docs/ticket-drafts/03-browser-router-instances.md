# 03. 동적 라우트의 Instance 펼쳐 보기

**구현 단계** 1단계

**상태** 완료

**선행 티켓** [02. 복수 시작 URL과 내부 링크 전이 보기](02-seed-and-link-flow.md)

## 구현할 동작

BrowserRouter 어댑터가 확인한 라우트 패턴 아래에서 실제 URL별 캡처를 고를 수 있다.

## 실행 완료 기준

- [x] `/places/42`와 `/places/73`을 방문하면 하나의 `/places/:id` Screen 아래에 두 Instance가 생긴다. 각 Instance를 열어 원본 URL, 경로 파라미터, 초기 State와 캡처를 확인한다.
- [x] 라우트 선언이 소스에서 확인되지 않는 두 경로를 실행하면 패턴을 추측해 병합하지 않으며, 결과에서 미확인 이유를 볼 수 있다.

[티켓 목록](index.md) · [MVP 기술 명세](../mvp-spec.md)
