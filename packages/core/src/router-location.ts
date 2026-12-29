/** #/로 시작하는 앱 경로만 해석한다. 문서 주소와 일반 앵커는 원래 위치를 유지한다. */
export function routeLocation(url: URL, inventory?: { paths: string[]; hash: boolean }): URL {
  if (inventory?.paths.length && !inventory.hash) return url;
  if (!/^#\/(?![\/\\])/.test(url.hash)) return url;
  const route = URL.parse(url.hash.slice(1), url);
  return route && route.origin === url.origin && !route.pathname.startsWith("//") ? route : url;
}

/** 방문 키에서 앵커와 쿼리 키 순서를 제외하되 해시 라우터의 경로와 필터는 보존한다. */
export function documentUrl(url: URL, inventory?: { paths: string[]; hash: boolean }) {
  const document = new URL(url);
  const route = routeLocation(document, inventory);
  document.hash = "";
  document.searchParams.sort();
  if (route !== document) {
    route.searchParams.sort();
    document.hash = route.pathname + route.search;
  }
  return document;
}

/** 계획 재생에 필요한 실제 로컬 진입 주소를 유지한다. 인증 경로에는 쿼리 값을 남기지 않는다. */
export function localEntryPath(url: URL, includeQuery = true) {
  const route = routeLocation(url);
  const document = url.pathname + (includeQuery ? url.search : "");
  return route === url ? document : document + "#" + route.pathname + (includeQuery ? route.search : "");
}

/** 같은 해시 화면에 앱이 기본 날짜 등을 채워도 요청한 필터가 모두 그대로일 때만 일치한다. */
export function matchesEntry(requested: URL, actual: URL) {
  const expected = documentUrl(requested);
  const observed = documentUrl(actual);
  if (expected.href === observed.href) return true;
  if (!expected.hash || !observed.hash) return false;
  const before = routeLocation(expected);
  const after = routeLocation(observed);
  expected.hash = observed.hash = "";
  return expected.href === observed.href && before.pathname === after.pathname &&
    [...before.searchParams.keys()].every(key =>
      JSON.stringify(before.searchParams.getAll(key)) === JSON.stringify(after.searchParams.getAll(key)));
}
