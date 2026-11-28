# 10. 아코디언과 안전한 내부 이동 탐색하기

**구현 단계** 3단계

**상태** 완료

**선행 티켓** [03. 동적 라우트의 Instance 펼쳐 보기](03-browser-router-instances.md), [09. 소스로 확인된 탭·모달 클릭을 캡처하기](09-safe-tabs-and-modals.md)

## 구현할 동작

지원되는 안전 동작을 아코디언과 근거 있는 BrowserRouter 이동까지 넓힌다.

## 실행 완료 기준

- [x] 아코디언을 열면 같은 Instance의 하위 State로 연결되고, 안전한 이동 버튼을 클릭하면 실제 도달한 Screen·Instance·State로 연결된다.
- [x] 목적지를 해석할 수 없거나 이동 후 부작용을 배제할 수 없는 버튼은 실행되지 않으며, 해당 이유와 호출부가 표시된다.

[티켓 목록](index.md) · [MVP 기술 명세](../mvp-spec.md)
