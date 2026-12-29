import assert from "node:assert/strict";
import test from "node:test";
import { dayloFixtures, dayloReadRules } from "../examples/daylo-data-fixtures.mjs";
import { graphqlReads } from "../packages/core/dist/graphql-reads.js";
import { networkSettingsSchema } from "@app-storyboard/core/result";

// 캡처와 같은 GraphQL 문서·변수 판정으로 해당 날짜에 연결된 모의 응답만 읽는다.
function reader(fixtures) {
  const rules = dayloReadRules(fixtures.graphqlMocks, fixtures.dateMocks, fixtures.pending);
  const read = graphqlReads(networkSettingsSchema.parse({ graphqlMocks: rules }), url => url);
  return (operationName, variables) => {
    const query = rules.find(rule => rule.operationName === operationName).document;
    return read("/graphql", "application/json", JSON.stringify({ query, operationName, variables })).mock?.json.data;
  };
}

test("Daylo calendar and activity details use the matching day's counts, tasks, pages and saved recap", () => {
  const fixtures = dayloFixtures(new Date(2026, 11, 26, 13));
  const read = reader(fixtures);
  assert.equal(fixtures.dateKey, "2026-12-26");
  assert.equal(fixtures.dateKeys.length, 31);
  assert.equal(fixtures.logs.length, 7);
  const monthly = read("DailyLogsByMonth", { monthKey: "2026-12" }).dailyLogsByMonth;
  assert.deepEqual(monthly, fixtures.logs);
  assert.deepEqual(read("ActivityDates", { monthKey: "2026-12" }).activityDates, monthly.map(log => log.dateKey));
  assert.deepEqual(read("RecapDates", { monthKey: "2026-12" }).recapDates, [fixtures.dateKey]);
  for (const dateKey of fixtures.dateKeys) {
    const log = monthly.find(item => item.dateKey === dateKey);
    const { dailyLog } = read("DailyLogByDate", { dateKey });
    assert.equal(dailyLog.dateKey, dateKey);
    assert.deepEqual(dailyLog.pages, log?.pages ?? []);
    assert.equal(dailyLog.todos.length, log?.todoCount ?? 0);
    assert.equal(dailyLog.todos.filter(todo => todo.done).length, log?.doneCount ?? 0);
    assert.equal(dailyLog.memo, log?.memo ?? null);
    for (const [index, todo] of dailyLog.todos.entries()) {
      assert.deepEqual({ ...todo, ...log.todos[index] }, todo);
      assert.deepEqual(todo.subtasks, []);
    }
    const { dailyRecap } = read("DailyRecap", { dateKey });
    if (dateKey === fixtures.dateKey) {
      assert.equal(dailyRecap.dateKey, dateKey);
      assert.ok(dailyRecap.summary);
    } else assert.equal(dailyRecap, null);
    assert.deepEqual(read("TodoCarries", { dateKey }).todoCarries, []);
  }
  for (const operation of ["DailyLogByDate", "DailyRecap", "TodoCarries"]) {
    assert.equal(read(operation, {}), undefined);
    assert.equal(read(operation, { dateKey: "2026-12-32" }), undefined);
  }
  for (const operation of ["DailyLogsByMonth", "ActivityDates", "RecapDates"]) {
    assert.equal(read(operation, {}), undefined);
    assert.equal(read(operation, { monthKey: "2026-13" }), undefined);
  }
  assert.deepEqual(read("DailyLogsByMonth", { monthKey: "2027-01" }).dailyLogsByMonth, []);
});

test("Daylo recent logs span a leap month without crossing the selected month in the calendar", () => {
  const fixtures = dayloFixtures(new Date(2024, 2, 2, 12));
  const read = reader(fixtures);
  assert.deepEqual(fixtures.logs.map(log => log.dateKey), ["2024-03-02", "2024-03-01"]);
  const previous = read("DailyLogsByMonth", { monthKey: "2024-02" }).dailyLogsByMonth;
  assert.equal(previous.length, 5);
  assert.equal(previous[0].dateKey, "2024-02-29");
  assert.deepEqual(read("DailyLogByDate", { dateKey: "2024-02-29" }).dailyLog.pages, previous[0].pages);
  assert.equal(read("DailyLogByDate", { dateKey: "2024-02-30" }), undefined);
  assert.deepEqual(read("DailyLogByDate", { dateKey: "2024-03-31" }).dailyLog.todos, []);
});

test("the dated archive selects a date-specific rule even when the general list has identical rows", () => {
  const { graphqlMocks, dateMocks, pending, dateKey } = dayloFixtures(new Date(2026, 11, 26, 13));
  const rules = dayloReadRules(graphqlMocks, dateMocks, pending);
  const read = graphqlReads(networkSettingsSchema.parse({ graphqlMocks: rules }), url => url);
  const operationName = "ThoughtArchive";
  const query = graphqlMocks.find(rule => rule.operationName === operationName).document;
  const match = variables => read("/graphql", "application/json", JSON.stringify({ query, operationName, variables })).mock;
  assert.deepEqual(match({ dateKey }).variables, { dateKey });
  assert.ok(match({}) && !match({}).variables?.dateKey);
});

test("recovery uses isolated read failures until a real retry, then returns to the configured mocks", async () => {
  const { runInNewContext } = await import("node:vm");
  const { recoveryChecks } = await import("../examples/daylo-recovery.mjs");
  const fixtures = dayloFixtures(new Date(2026, 11, 27, 12));
  const { script, scenarios } = recoveryChecks(fixtures);
  for (const { startUrl, steps } of scenarios) {
    const operation = steps[0].requiredOperations[0];
    let click;
    const location = new URL(startUrl, "http://127.0.0.1:5173");
    const window = { fetch: async () => "normal", addEventListener: (_, handler) => { click = handler; } };
    runInNewContext(script, { window, location, URL, Response });
    const send = (query, url = "/graphql") => window.fetch(url, { method: "POST", body: JSON.stringify({ query }) });
    const query = fixtures.graphqlMocks.find(item => item.operationName === operation).document;
    assert.equal(await send("query Me{me{id}}"), "normal");
    assert.equal(await send(query, "https://other.test/graphql"), "normal");
    assert.equal(await send("mutation " + operation + "{test}"), "normal");
    const target = { closest: () => ({ textContent: "다시 시도" }) };
    click({ isTrusted: false, target });
    assert.ok((await (await send(query)).json()).errors.length);
    click({ isTrusted: true, target });
    assert.equal(await send(query), "normal");
  }
});

test("the planning fixture leaves recurrence empty and advances from December to January", async () => {
  const { planningChecks } = await import("../examples/daylo-planning.mjs");
  const fixtures = dayloFixtures(new Date(2026, 11, 31, 12));
  assert.deepEqual(reader(fixtures)("RecurringTodos", {}), { recurringTodos: [] });
  const { scenarios } = planningChecks(fixtures);
  const next = scenarios.flatMap(flow => flow.steps).find(step => step.label === "다음 달 첫날");
  assert.match(next.selector, /2027-01-01/);
});
