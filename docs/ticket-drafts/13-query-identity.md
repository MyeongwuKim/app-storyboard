# 13. 쿼리 변화에 따른 State와 Screen 구분하기

**구현 단계** 3단계

**상태** 완료

**선행 티켓** [03. 동적 라우트의 Instance 펼쳐 보기](03-browser-router-instances.md), [11. 안전한 두 단계 분기를 재현하고 중복 State 합치기](11-replay-and-state-dedup.md)

## 구현할 동작

쿼리 값의 역할을 설정하고 원본 URL을 보존한다.

## 실행 완료 기준

- [x] 같은 경로에서 `tab`이 내용을 바꾸면 기본 설정에서 같은 Instance의 State로 표시된다. 쿼리 순서만 달라 같은 화면으로 도달하면 중복 State가 생기지 않는다.
- [x] 화면을 구분하는 키에 `q`를 지정해 두 검색어로 실행하면 별도 Screen이 열린다. 각 결과에서 실제 원본 URL과 파라미터를 확인할 수 있다.

[티켓 목록](index.md) · [MVP 기술 명세](../mvp-spec.md)
