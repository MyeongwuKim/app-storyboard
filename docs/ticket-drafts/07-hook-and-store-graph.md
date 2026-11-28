# 07. Custom Hook과 Zustand 액션까지 추적하기

**구현 단계** 2단계

**상태** 완료

**선행 티켓** [06. 이벤트 핸들러의 다단계 호출 그래프 보기](06-recursive-handler-graph.md)

## 구현할 동작

핸들러에서 Custom Hook과 Zustand를 거치는 상태 로직을 호출 유형으로 구별한다.

## 실행 완료 기준

- [x] 테스트 화면에서 Custom Hook을 통해 Zustand 액션을 호출하는 요소를 선택하면 Hook, Store 액션, 확인 가능한 상태 갱신과 각 소스 위치를 표시한다.
- [x] 해석할 수 없는 Store 참조는 경계로 남고 그 뒤의 호출을 임의로 추가하지 않는다.

[티켓 목록](index.md) · [MVP 기술 명세](../mvp-spec.md)
