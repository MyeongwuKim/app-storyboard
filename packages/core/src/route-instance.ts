/** 선언에 단일 세그먼트 매개변수가 있고 주소가 실제 값을 제공할 때만 경로 일치를 인정한다. */
export function isRouteInstance(pattern: string, pathname: string) {
  const segments = (path: string) => path.replace(/\/$/, "").split("/");
  const template = segments(pattern);
  const address = segments(pathname);
  const parameter = /^:[\w-]+$/;
  return template.length === address.length && template.some((part) => parameter.test(part)) &&
    template.every((part, index) => parameter.test(part) ? Boolean(address[index]) && !/[:*]/.test(address[index]) : part === address[index]);
}
