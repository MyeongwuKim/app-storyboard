/** 페이지 관리에서 브리핑과 반복 설정으로 이동한다. 저장 없이 선택 상태와 원래 화면 복귀를 확인한다. */
export function planningChecks({dateKey}) {
  const next = new Date(dateKey.slice(0, 7) + "-01T00:00:00Z");
  next.setUTCMonth(next.getUTCMonth() + 1);
  const first = next.toISOString().slice(0, 10);
  const step = (label, selector, ready) => ({ label, selector, expect: { visible: [ready] } });
  const button = name => 'button[aria-label="' + name + '"]';
  const manager = step("페이지 관리", ".daylo-page-menu", '.page-manager-create');
  const briefing = [manager, step("아침 브리핑", '.page-manager button:has-text("아침 브리핑")', '.next-brief-title:has-text("오늘 남은 일 2개")')];
  const repeat = [...briefing, step("반복 할 일", '.next-choices button:text-is("반복 할 일")', 'input[aria-label="반복할 내용"]')];
  const calendar = step("종료일 선택", button("종료일 (선택)"), '.date-days button[aria-current=date]');
  const openLater = step("나중에 할 일 선택", '.later-row:has-text("산책 코스 찾아보기")', 'dialog[open].later-sheet .later-remove');
  const flow = (path, name, ...steps) => ({ name, startUrl: "/#" + path, steps });
  const home = (name, ...steps) => flow("/date-tasks", name, ...steps);
  const scenarios = [
    home("페이지 삭제 취소", manager,
      step("페이지 삭제 확인창", '.page-manager button[data-tone=danger]', 'text="페이지를 삭제할까요?"'),
      step("페이지 유지", 'button:text-is("취소")', '.daylo-current-page:has-text("책 한 장 읽기")')),
    home("지금 할 일 추천", manager,
      step("추천 열기", '.page-manager button:has-text("지금 뭐 하지?")', '.next-result h3:text-is("저녁 산책")'),
      step("30분 추천", '.next-choices button:text-is("30분")', '.next-result h3:text-is("주간 계획 정리")'),
      step("다른 일 보기", '.next-actions button:text-is("다른 일 보기")', '.next-result h3:text-is("저녁 산책")'),
      step("추천 닫기", button("닫기"), ".daylo-page-menu")),
    flow("/thinking-space", "생각 입력에서 일정 조정",
      step("일정 조정 열기", button("일정 조정"), 'input[aria-label="일정 요청"]'),
      step("생각 입력 복귀", '.next-panel button[aria-label="닫기"]', 'textarea[aria-label="생각 입력"]')),
    home("시작 시각 취소", ...repeat,
      step("시각 선택 열기", button("시작 시각 (선택)"), ".time-picker-sheet__button--cancel"),
      step("시각 선택 취소", ".time-picker-sheet__button--cancel", button("시작 시각 (선택)") + ':has-text("선택")')),
    home("페이지 관리 닫기", manager, step("닫기", '.page-manager button[aria-label="닫기"]', ".daylo-page-menu")),
    home("페이지 선택", manager, step("첫 페이지", '.page-preview[aria-current=page]', ".daylo-page-menu")),
    home("브리핑 일정 조정", ...briefing, step("일정 조정", '.next-choices button:text-is("일정 조정")', 'input[aria-label="일정 요청"]'),
      step("브리핑 복귀", button("닫기"), ".next-brief-title")),
    home("반복 요일과 시각", ...repeat, step("월요일 제외", button("월요일"), button("월요일") + '[aria-pressed=false]'),
      step("시작 시각", button("시작 시각 (선택)"), ".time-picker-sheet__button--apply"),
      step("시각 적용", ".time-picker-sheet__button--apply", button("시작 시각 지우기")),
      step("시각 초기화", button("시작 시각 지우기"), button("시작 시각 (선택)") + ':has-text("선택")')),
    home("반복 종료일 지정", ...repeat, calendar,
      step("다음 달", '.date-month ' + button("다음 달"), button(first)),
      step("다음 달 첫날", button(first), button(first) + '[aria-pressed=true]'),
      step("이번 달", '.date-month ' + button("이전 달"), button(dateKey)),
      step("오늘", '.date-quick button:text-is("오늘")', button(dateKey) + '[aria-pressed=true]'),
      step("날짜 적용", ".date-apply", button("종료일 지우기")),
      step("종료일 초기화", button("종료일 지우기"), button("종료일 (선택)") + ':has-text("선택")')),
    flow("/later", "나중에 날짜 취소", openLater, step("날짜 지정", ".later-date", ".date-apply"),
      step("날짜 닫기", button("날짜 선택 닫기"), ".later-remove")),
    flow("/later", "나중에 삭제 취소", openLater, step("삭제 확인창", ".later-remove", '.later-sheet button:text-is("취소")'),
      step("취소", '.later-sheet button:text-is("취소")', ".later-remove"),
      step("닫기", '.later-sheet button[aria-label="닫기"]', ".later-row")),
    flow("/stats", "월간 회고", step("월간 회고", 'button:text-is("월간 회고")', '.next-result h3:has-text("집중하거나 완료한 날")')),
  ];
  return { scenarios, startUrls: [...new Set(scenarios.map(item => item.startUrl))] };
}
