const parameter = /:([A-Za-z_][\w-]*)/g;

/** 정적 경로를 유지하며 경로·쿼리의 값만 인코딩한 정확한 Mock 주소를 만든다. */
export function materializeHttpRead(template: string, variables: Record<string, unknown> = {}) {
  let valid = true;
  const used = new Set<string>();
  const path = template.replace(parameter, (_, key: string) => {
    const value = variables[key];
    used.add(key);
    if ((!Object.hasOwn(variables, key) || typeof value !== "string" && typeof value !== "number") ||
        typeof value === "string" && (!value || value === "." || value === "..")) {
      valid = false;
      return "";
    }
    return encodeURIComponent(String(value));
  });
  return valid && Object.keys(variables).every((key) => used.has(key)) && /^\/(?![\/\\])[^#\\\s]*$/.test(path) ? path : undefined;
}

/** 런타임의 경로와 쿼리 키로 원본 계약을 찾는다. 쿼리 값은 관찰 기록에 필요하지 않다. */
export function httpReadMatches(template: string, pathname: string, keys: readonly string[] = []) {
  const parsed = new URL(template, "http://localhost");
  const parts = parsed.pathname.split("/");
  const actual = pathname.split("/");
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return parts.length === actual.length && parts.every((part, index) => {
    const expression = part.split(parameter);
    return new RegExp("^" + expression.map((value, offset) => offset % 2 ? "[^/]+" : escape(value)).join("") + "$").test(actual[index]);
  }) && [...new Set(parsed.searchParams.keys())].every((key) => keys.includes(key));
}
