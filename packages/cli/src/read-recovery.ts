import { checkAuthConnection, localAuthUrl } from "@app-storyboard/core/auth-browser";
import type { AuthConnection } from "@app-storyboard/core/auth-browser";
import type { AnalysisRun, NetworkSettings, ScreenNetwork } from "@app-storyboard/core/result";

/** 정책에 의해 차단된 요청과 승인된 테스트 API의 일시적 연결 실패를 구분한다. */
export function failedTestReads(network?: ScreenNetwork) {
  return network?.blocked.filter((item) => item.approvedRead && item.reason === "The test read could not be completed." &&
    !network.responses?.some((response) => response.outcome === "ok" && response.url === item.url &&
      response.method === item.method && response.operation === item.operation)) ?? [];
}

export function hasFailedTestReads(run: AnalysisRun) {
  return run.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ network }) =>
    failedTestReads(network).length > 0))) || Boolean(run.diagnostics?.some(({ network }) => failedTestReads(network).length));
}

/** 현재도 승인된 로컬 주소만 자격 증명 없는 연결 검사로 확인한다. 실제 읽기 검증은 브라우저에서 수행한다. */
export async function recoveredTestReads(run: AnalysisRun, options: { server: URL; network: NetworkSettings }, connection?: AuthConnection) {
  const recovered = new Set<string>();
  const before = new URL(run.startUrl).origin;
  const requests = [...run.screens.flatMap(({ instances }) => instances.flatMap(({ states }) =>
    states.flatMap(({ network }) => failedTestReads(network)))),
  ...run.diagnostics?.flatMap(({ network }) => failedTestReads(network)) ?? []];
  const checks = new Map<string, Promise<boolean>>();
  await Promise.all(requests.map(async (request) => {
    const old = localAuthUrl(request.url);
    if (!old || !["GET", "POST"].includes(request.method)) return;
    const address = localAuthUrl(old.origin === before ? old.pathname + old.search : old.href, options.server);
    if (!address) return;
    const allowed = request.method === "GET" ? options.network.allowReads.some(({ url }) => URL.parse(url, options.server)?.href === address.href) :
      options.network.allowGraphqlReads.some(({ url, operationName }) => operationName === request.operation &&
        URL.parse(url, options.server)?.href === address.href);
    if (!allowed) return;
    const key = JSON.stringify([address.href, request.method]);
    const check = checks.get(key) ?? checkAuthConnection(options.server, { url: address.href,
      method: request.method, headers: request.method === "POST" ? ["content-type"] : [] }, connection)
      .then(({ state }) => state === "ready" || state === "cors");
    checks.set(key, check);
    if (await check) recovered.add(request.url);
  }));
  return recovered;
}
