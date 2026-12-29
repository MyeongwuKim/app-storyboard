/** 오늘과 내일의 일정을 재현한다. 변경을 확정하는 버튼은 누르지 않고 확인창까지만 연다. */
const step = (label, selector, marker) => ({ label, selector, expect: { visible: [marker] } });
const flow = (...steps) => ({ name: steps.at(-1).label, startUrl: "/my-route", steps });
const detail = 'button[aria-label="일차 경로 닫기"]';
const open = step("오늘 일정 열기", 'main button:has-text("오늘 일정")', detail);
const edit = step("방문 시각 보기", 'button[aria-label="강릉 바다공원 도착 및 완료시간 수정"]', 'h3:text-is("방문시간 수정")');
const arrival = step("도착 인증 보기", 'button[aria-label="강릉 솔숲 도착 인증"]', 'button[aria-label="완료 방식 선택 닫기"]');
const start = step("내일 출발 확인", 'button:text-is("여행 시작")', 'text="여행을 오늘 시작할까요?"');
const deletion = 'text="일정을 삭제할까요?"';
const date = step("시작 날짜 고르기", 'button:text-is("다른 날짜 선택")', '#start-route-date-title');
const calendar = step("달력 열기", 'section[aria-labelledby="start-route-date-title"] button.text-left', 'button[aria-label="이전 달"]');
const manual = step("수동 인증 시간 보기", 'button:text-is("그냥 인증")', 'button[aria-label="머문 시간 늘리기"]');
const picker = '#start-route-date-title';

/** 선택한 시간의 강조 테두리와 복귀 상태를 모두 확인한다. */
export const timeSelectionFlow = flow(open, edit,
  step("완료시간 선택", 'button:has(span:text-is("완료시간"))', 'button.border-brand-500:has(span:text-is("완료시간"))'),
  step("도착시간 선택", 'button:has(span:text-is("도착시간"))', 'button.border-brand-500:has(span:text-is("도착시간"))'),
  step("방문 시각 취소", 'button:text-is("취소")', 'button[aria-label="강릉 바다공원 도착 및 완료시간 수정"]'));

/** 방문 시각과 인증, 일정 충돌, 시작일 달력을 각각 독립된 진입점에서 재생한다. */
export const tripFlows = [
  flow(open, edit, step("방문 시각 닫기", 'section:has(h3:text-is("방문시간 수정")) button[aria-label="닫기"]', detail)),
  flow(open, arrival, step("인증 방식 닫기", 'section:has-text("ARRIVAL CHECK") button[aria-label="닫기"]', detail)),
  flow(open, step("건너뛰기 확인", 'button[aria-label="강릉 솔숲 건너뛰기"]', 'text=/건너뛸까요/')),
  flow(open, step("여행 시작 시각 보기", 'button[aria-label="DAY 1 시작 시각 수정"]', 'button:text-is("취소")')),
  flow(step("오늘 여행 삭제 확인", 'article:has-text("오늘 일정") button[aria-label$="일정 삭제"]', deletion)),
  flow(step("추가 날짜 중복 확인", 'button:text-is("일정 추가")', 'text="다음 날짜에 이미 일정이 있어요"')),
  flow(step("내일 일정 열기", 'button:has-text("속초 해변")', detail)),
  flow(step("내일 여행 삭제 확인", 'article:has-text("속초 해변") button[aria-label$="일정 삭제"]', deletion)),
  flow(start, date, calendar,
    step("이전 달 보기", 'button[aria-label="이전 달"]', 'button[aria-label="다음 달"]'),
    step("다음 달 보기", 'button[aria-label="다음 달"]', 'button.bg-brand-600[aria-label]'),
    step("달력 닫기", '.center-modal-panel-enter button:text-is("취소")', picker),
    step("날짜 선택 취소", 'section[aria-labelledby="start-route-date-title"] button:text-is("취소")', 'button:text-is("여행 시작")')),
  flow(start, date, calendar, step("오늘 날짜 선택", 'button:text-is("오늘 선택")', picker),
    step("시작 시간 선택", 'section[aria-labelledby="start-route-date-title"] button:text-is("시작시간 선택")', 'p:text-is("DAY 1 시작 시각")')),
  flow(start, date, calendar, step("일자 직접 선택", 'button.bg-brand-600[aria-label]', picker)),
  flow(open, arrival, manual, step("머문 시간 늘리기", 'button[aria-label="머문 시간 늘리기"]', 'button[aria-label="머문 시간 줄이기"]'),
    step("머문 시간 줄이기", 'button[aria-label="머문 시간 줄이기"]', 'button[aria-label="머문 시간 늘리기"]'),
    step("머문 시간 닫기", 'section:has(button[aria-label="머문 시간 늘리기"]) button[aria-label="닫기"]', detail)),
];

/** 완료한 여행에서는 개인 사진과 삭제 확인창을 본 뒤 변경 없이 돌아온다. */
const photo = 'button:has-text("사진 보기")';
const remove = 'button:text-is("사진 삭제")';
export const historyFlow = {
  name: "여행 기록 사진 확인",
  startUrl: "/me/routes",
  steps: [
    step("강릉 여행 기록 열기", 'article.history-album-entry button:has-text("강릉 여행")', photo),
    step("사진 보기", photo, remove),
    step("사진 삭제 확인", remove, 'h3:text-is("인증 사진을 삭제할까요?")'),
    step("사진 삭제 취소", 'button:text-is("취소")', remove),
    step("사진 닫기", 'section:has-text("PHOTO RECORD") button[aria-label="닫기"]', photo),
  ],
};
