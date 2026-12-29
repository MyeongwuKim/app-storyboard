export const user = { id: "storyboard-daylo", email: "storyboard@example.test" };

// 초기 화면과 활동 상세에서 확인한 조회 문서만 고정한다. 회고 생성·이월 등 쓰기는 등록하지 않는다.
const queries = {
  "RecurringTodos": "query RecurringTodos{recurringTodos{...RepeatFields}}fragment RepeatFields on RecurringTodo{id content weekdays startDateKey endDateKey scheduledTimeHHmm timeZone}",
  "Me": "query Me{me{id email}}",
  "DailyLogByDate": "query DailyLogByDate($dateKey:String!){dailyLog(dateKey:$dateKey){...DailyLogDetailFields}}fragment DailyLogTodoFields on TodoItem{pageId id taskId titleSnapshot content done order startedAt scheduledStartAt targetFocusMinutes pausedAt completedAt deviationSeconds resumeCount actualFocusSeconds muteReminderDateKey suggestBreakdown subtasks{id title done completedAt}}fragment DailyLogDetailFields on DailyLog{pages{id order createdAt todoCount doneCount}revision dateKey memo stoppedFocusSeconds restAccumulatedSeconds restStartedAt todos{...DailyLogTodoFields}}",
  "DayloExecution": "query DayloExecution{activeFlow{...FlowState}activeTimer{dateKey todoId title paused rest}}fragment FlowState on FlowSession{sessionId dateKey pageId currentTodoId currentTitle nextTodoId nextTitle version revision doneCount todoCount skippedCount paused}",
  "TaskCollections": "query TaskCollections{taskCollections{id name order createdAt updatedAt tasks{id userId collectionId title isFavorite isArchived order lastUsedAt createdAt updatedAt}}}",
  "RoutineTemplates": "query RoutineTemplates{routineTemplates{...RoutineTemplateFields}}fragment RoutineTemplateFields on RoutineTemplate{id userId name items{id taskId titleSnapshot content order scheduledTimeHHmm}createdAt updatedAt}",
  "NotificationSettings": "query NotificationSettings{notificationSettings{...NotificationSettingsFields}}fragment NotificationSettingsFields on NotificationSettings{id userId pushEnabled intervalMinutes activeStartTime activeEndTime dayMode typeRestEnd typeIncomplete typeFocusStart tone systemPermission lastEmptyTodoReminderDate createdAt updatedAt}",
  "DailyLogsByMonth": "query DailyLogsByMonth($monthKey:String!){dailyLogsByMonth(monthKey:$monthKey){id userId dateKey monthKey memo todoCount doneCount previewTodos revision stoppedFocusSeconds restAccumulatedSeconds restStartedAt pages{id order createdAt todoCount doneCount}todos{pageId actualFocusSeconds startedAt pausedAt completedAt deviationSeconds id taskId titleSnapshot content done order}}}",
  "ActivityDates": "query ActivityDates($monthKey:String!){activityDates(monthKey:$monthKey)}",
  "RecapDates": "query RecapDates($monthKey:String!){recapDates(monthKey:$monthKey)}",
  "DailyRecap": "query DailyRecap($dateKey:String!){dailyRecap(dateKey:$dateKey){...ActivityRecap}}fragment ActivityRecap on DailyRecap{dateKey reflection{id sourceText dateKey days title}summary stale suggestions{id todoId title}generatedAt}",
  "TodoCarries": "query TodoCarries($dateKey:String!){todoCarries(dateKey:$dateKey){...ActivityCarry}}fragment ActivityCarry on TodoCarry{id dateKey targetDateKey targetPageId titles thoughtSuggestionId sourceTodoIds undone canUndo}",
  "LaterThoughts": "query LaterThoughts($cursor:String){laterThoughts(cursor:$cursor){items{recordId start title recordedDateKey suggestion}nextCursor}}",
  "ThoughtArchive": "query ThoughtArchive($cursor:String$dateKey:String){thoughtArchive(limit:30 cursor:$cursor dateKey:$dateKey){nextCursor items{id clientRecordId sourceText recordedDateKey targetDateKey targetPageId mode state errorCode createdAt results{title start end dateKey pageId todoId status classification explicitDate}affectedDates}}}"
};

const titles = ["책 한 장 읽기", "주간 계획 정리", "저녁 산책"];
const minutes = [20, 30, 15];
const memo = "창가에서 책을 읽으니 집중이 잘됐다.";
const later = ["도서관에서 여행책 빌리기", "산책 코스 찾아보기"];
const idea = "주말에 도서관에 들러 산책 코스를 찾아보자.";
const localDate = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" });

/** 월초에는 이전 달까지 거슬러 로컬 날짜 기준 최근 일주일의 할 일과 완료 수를 함께 만든다. */
function recentLogs(now) {
  return Array.from({ length: 7 }, (_, offset) => {
    const date = new Date(now);
    date.setDate(date.getDate() - offset);
    const dateKey = localDate.format(date);
    const id = "day-" + dateKey;
    const pageId = id + "-page";
    const time = hour => new Date(Math.min(now.getTime(), date.setHours(hour, 0, 0, 0))).toISOString();
    const todos = titles.map((content, order) => {
      const done = order === 0 || (offset > 0 && (order === 1 || offset % 2 === 1));
      const completedAt = done ? time([9, 10, 18][order]) : null;
      const actualFocusSeconds = done ? minutes[order] * 60 : null;
      return { id: id + "-todo-" + order, taskId: "task-" + order, titleSnapshot: content, pageId, content, order,
        done, completedAt, actualFocusSeconds, pausedAt: null, deviationSeconds: 0,
        startedAt: done ? new Date(Date.parse(completedAt) - actualFocusSeconds * 1000).toISOString() : null };
    });
    const counts = { todoCount: todos.length, doneCount: todos.filter(todo => todo.done).length };
    return { id, userId: user.id, dateKey, monthKey: dateKey.slice(0, 7), memo: offset ? "산책 후 내일 할 일을 적었다." : memo,
      ...counts, previewTodos: titles, revision: 1, stoppedFocusSeconds: 0, restAccumulatedSeconds: 300, restStartedAt: null,
      pages: [{ id: pageId, order: 0, createdAt: time(7), ...counts }], todos };
  });
}

/** 월간 집계에 사용한 할 일과 페이지를 상세 조회에도 사용한다. 기록이 없는 날은 요청일을 그대로 돌려준다. */
function dailyLog(dateKey, log) {
  if (!log) return { dateKey, memo: null, stoppedFocusSeconds: 0, restAccumulatedSeconds: 0,
    restStartedAt: null, revision: 0, pages: [], todos: [] };
  return { dateKey, memo: log.memo, stoppedFocusSeconds: log.stoppedFocusSeconds, restAccumulatedSeconds: log.restAccumulatedSeconds,
    restStartedAt: log.restStartedAt, revision: log.revision, pages: log.pages,
    todos: log.todos.map(todo => ({ ...todo, scheduledStartAt: null, targetFocusMinutes: minutes[todo.order],
      resumeCount: 0, muteReminderDateKey: null, suggestBreakdown: false, subtasks: [] })) };
}

/** 달력에서 이동하는 앞뒤 한 달과 현재 월만 등록한다. 월말·윤일은 로컬 달력의 실제 일수로 계산한다. */
function calendarDates(now, offset) {
  const year = now.getFullYear(), month = now.getMonth() + offset;
  const days = new Date(year, month + 1, 0).getDate();
  return Array.from({ length: days }, (_, index) => localDate.format(new Date(year, month, index + 1)));
}

/** 로컬 테스트 조회 문서에 날짜 또는 월 변수를 지정해 다른 날짜의 응답이 사용되지 않게 한다. */
function read(operationName, data, variables) {
  return { operationName, document: queries[operationName], url: "/graphql", variables, json: { data } };
}

/** 목록 비교에는 오늘과 이번 달만 넘기고, 날짜를 이동하는 시나리오에 맞춰 dateMocks를 추가한다. */
export function dayloFixtures(now = new Date()) {
  const at = now.toISOString();
  const recent = recentLogs(now);
  const { id, dateKey, monthKey, pages } = recent[0];
  const logs = recent.filter(log => log.monthKey === monthKey);
  const dateKeys = calendarDates(now, 0);
  const timestamps = { createdAt: at, updatedAt: at };
  const tasks = titles.map((title, order) => ({ ...timestamps, id: "task-" + order, userId: user.id,
    collectionId: "personal", title, order, isArchived: false, isFavorite: order === 0, lastUsedAt: at }));
  const record = { mode: "current", recordedDateKey: dateKey, targetDateKey: dateKey, targetPageId: pages[0].id,
    errorCode: null, createdAt: at, affectedDates: [], results: [] };
  const sourceText = later.join("\n");
  const items = later.map(title => ({ title, recordId: "idea-2", start: sourceText.indexOf(title), recordedDateKey: dateKey, suggestion: null }));
  const data = {
    Me: { me: user },
    RecurringTodos: { recurringTodos: [] },
    DailyLogByDate: { dailyLog: dailyLog(dateKey, logs[0]) },
    DailyRecap: { dailyRecap: { dateKey, summary: "책을 읽으며 20분간 집중했어요. 다음에는 주간 계획을 정리해 보세요.",
      stale: false, reflection: null, suggestions: [], generatedAt: at } },
    TodoCarries: { todoCarries: [] },
    DayloExecution: { activeFlow: null, activeTimer: null },
    DailyLogsByMonth: { dailyLogsByMonth: logs },
    ActivityDates: { activityDates: logs.map(log => log.dateKey) },
    RecapDates: { recapDates: [dateKey] },
    ThoughtArchive: { thoughtArchive: { items: [
      { ...record, id: "idea-1", clientRecordId: "source-1", state: "saved", sourceText: idea },
      { ...record, id: "idea-2", clientRecordId: "source-2", state: "committed", sourceText, results: items.map(({ title, start }) => ({
        title, start, end: start + title.length, dateKey, pageId: null, todoId: null, status: "later", classification: "later", explicitDate: null,
      })) },
      { ...record, id: "legacy:" + id, clientRecordId: null, state: "legacy", sourceText: memo, targetPageId: null },
    ], nextCursor: null } },
    LaterThoughts: { laterThoughts: { items, nextCursor: null } },
    TaskCollections: { taskCollections: [{ ...timestamps, id: "personal", name: "나를 위한 시간", order: 0, tasks }] },
    RoutineTemplates: { routineTemplates: [{ ...timestamps, userId: user.id, id: "morning", name: "아침 정리 루틴",
      items: tasks.slice(0, 2).map(({ id, title, order }) => ({ id: "step-" + order, taskId: id, titleSnapshot: title,
        content: title, order, scheduledTimeHHmm: order ? "09:30" : "08:30" })) }] },
    NotificationSettings: { notificationSettings: { ...timestamps, id: "settings", userId: user.id, pushEnabled: false,
      intervalMinutes: 30, activeStartTime: "09:00", activeEndTime: "18:00", dayMode: "everyday", typeRestEnd: true,
      typeIncomplete: true, typeFocusStart: true, tone: "soft", systemPermission: "default", lastEmptyTodoReminderDate: null } },
  };
  const variables = { DailyLogByDate: { dateKey }, DailyRecap: { dateKey }, TodoCarries: { dateKey },
    DailyLogsByMonth: { monthKey }, ActivityDates: { monthKey }, RecapDates: { monthKey } };
  const graphqlMocks = Object.entries(data).map(([operation, value]) => read(operation, value, variables[operation]));
  const empty = { DailyLogByDate: { dailyLog: dailyLog(dateKey) }, DailyLogsByMonth: { dailyLogsByMonth: [] },
    ActivityDates: { activityDates: [] }, RecapDates: { recapDates: [] }, DailyRecap: { dailyRecap: null }, TodoCarries: { todoCarries: [] } };
  const dateMocks = [read("ThoughtArchive", data.ThoughtArchive, { dateKey })];
  for (const days of [calendarDates(now, -1), dateKeys, calendarDates(now, 1)]) {
    const month = days[0].slice(0, 7);
    if (month !== monthKey) {
      const rows = recent.filter(log => log.monthKey === month);
      dateMocks.push(read("DailyLogsByMonth", { dailyLogsByMonth: rows }, { monthKey: month }),
        read("ActivityDates", { activityDates: rows.map(log => log.dateKey) }, { monthKey: month }),
        read("RecapDates", empty.RecapDates, { monthKey: month }));
    }
    for (const day of days) {
      if (day === dateKey) continue;
      const detail = dailyLog(day, recent.find(log => log.dateKey === day));
      dateMocks.push(read("DailyLogByDate", { dailyLog: detail }, { dateKey: day }),
        read("DailyRecap", empty.DailyRecap, { dateKey: day }), read("TodoCarries", empty.TodoCarries, { dateKey: day }));
    }
  }
  // 미정리 탭은 같은 작업 이름에 pendingOnly 인자가 추가되며 원문만 저장한 기록을 돌려준다.
  const pending = { operationName: "ThoughtArchive", url: "/graphql",
    document: queries.ThoughtArchive.replace("dateKey:$dateKey)", "dateKey:$dateKey pendingOnly:true)"),
    json: { data: { thoughtArchive: { items: data.ThoughtArchive.thoughtArchive.items.filter(row => row.state === "saved"), nextCursor: null } } } };
  return { dateKey, dateKeys, logs, graphqlMocks, dateMocks, empty, pending };
}

/** 일반 목록도 같은 조회 문서를 쓰므로 날짜가 지정된 응답을 먼저 검사한다. */
export function dayloReadRules(initial, dated, pending) {
  return [...dated, ...initial, pending];
}
