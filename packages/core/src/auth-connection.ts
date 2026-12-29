const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const allowedMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const simpleHeaders = new Set(["accept", "accept-language", "content-language", "content-type", "range"]);
const simpleTypes = /^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)$/i;

export type AuthEndpoint = { url: string; method: string; headers: string[]; credentials?: boolean; documentHash?: string };
export type AuthConnection = { proxy?: (address: URL) => URL | null | undefined };
export type AuthConnectionResult = { url: string; target: string; origin: string;
  state: "ready" | "unreachable" | "cors" | "blocked"; details?: string };

/** 명시적인 루프백 HTTP(S) 주소만 로컬 테스트 인증 요청에 사용한다. */
export function localAuthUrl(input: string, base?: URL) {
  const url = URL.parse(input, base);
  return url && ["http:", "https:"].includes(url.protocol) && localHosts.has(url.hostname) && !url.username && !url.password && !url.hash
    ? url : undefined;
}

export const authAddressLabel = (url: URL) => url.origin + url.pathname;

/** 브라우저가 CORS 사전 요청에 포함하는 콘텐츠 및 사용자 정의 헤더를 추린다. */
export function authPreflightHeaders(headers: Record<string, string>) {
  return Object.entries(headers).flatMap(([name, value]) => {
    if (/^(?:sec-|proxy-|access-control-)/i.test(name) ||
        /^(?:connection|cookie|host|origin|referer|user-agent|content-length|accept-encoding|priority|cache-control|pragma)$/i.test(name)) return [];
    if (name === "content-type" && !simpleTypes.test(value.split(";", 1)[0].trim())) return [name];
    return simpleHeaders.has(name) ? [] : [name];
  }).sort();
}

function list(header: string | null) {
  return (header ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
}

/** 자격 증명을 보내기 전에 실제 브라우저 출처와 요청 조건을 사용해 로컬 API의 응답을 확인한다. */
export async function checkAuthConnection(frontend: URL, endpoint: AuthEndpoint, connection: AuthConnection = {}, signal?: AbortSignal): Promise<AuthConnectionResult> {
  const address = localAuthUrl(endpoint.url, frontend);
  const summary = { origin: frontend.origin, url: address ? authAddressLabel(address) : "Non-local endpoint" };
  if (!address || !allowedMethods.has(endpoint.method)) return { ...summary, target: summary.url, state: "blocked", details: "The CLI requires a local test API address and a supported authentication method." };
  let proxy;
  try { proxy = address.origin === frontend.origin ? connection.proxy?.(address) : undefined; }
  catch { proxy = null; }
  const target = proxy === undefined ? address : proxy && localAuthUrl(proxy.href);
  if (!target) return { ...summary, target: summary.url, state: "blocked", details: "The Vite proxy target is outside the local test API policy." };
  const info = { ...summary, target: authAddressLabel(target) };
  const crossOrigin = address.origin !== frontend.origin;
  const preflight = crossOrigin && (!/^(?:GET|HEAD|POST)$/.test(endpoint.method) || endpoint.headers.length > 0);
  const deadline = AbortSignal.timeout(3500);
  try {
    const response = await fetch(target, { method: preflight || !crossOrigin ? "OPTIONS" : "HEAD", redirect: "manual",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: crossOrigin ? { origin: frontend.origin, ...(preflight ? {
        "access-control-request-method": endpoint.method,
        ...(endpoint.headers.length ? { "access-control-request-headers": endpoint.headers.join(", ") } : {}),
      } : {}) } : undefined });
    await response.body?.cancel();
    if ([502, 503, 504].includes(response.status)) return { ...info, state: "unreachable", details: `HTTP ${response.status}` };
    if (!crossOrigin) return { ...info, state: "ready" };
    const origin = response.headers.get("access-control-allow-origin");
    const credentials = response.headers.get("access-control-allow-credentials");
    const exact = origin === frontend.origin;
    const wildcard = !endpoint.credentials && origin === "*";
    const methods = list(response.headers.get("access-control-allow-methods"));
    const headers = list(response.headers.get("access-control-allow-headers"));
    const missing = endpoint.headers.filter((name) => !headers.includes(name) &&
      (endpoint.credentials || !headers.includes("*") || name === "authorization"));
    const reason = preflight && !response.ok ? `Preflight returned HTTP ${response.status}.` :
      !exact && !wildcard ? `Access-Control-Allow-Origin does not allow ${frontend.origin}.` :
      endpoint.credentials && credentials !== "true" ? "Access-Control-Allow-Credentials is missing." :
      preflight && !/^(?:GET|HEAD|POST)$/.test(endpoint.method) && !methods.includes(endpoint.method.toLowerCase()) &&
        (endpoint.credentials || !methods.includes("*")) ? `Preflight does not allow ${endpoint.method}.` :
      preflight && missing.length ? `Preflight does not allow these headers: ${missing.join(", ")}.` : undefined;
    return reason ? { ...info, state: "cors", details: reason } : { ...info, state: "ready" };
  } catch {
    return { ...info, state: "unreachable", details: deadline.aborted ? "Connection timed out." : "The server did not accept the connection." };
  }
}
