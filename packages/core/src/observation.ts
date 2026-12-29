/** 저장된 중복 판정 키에서 클릭 직전과 대조할 DOM 지문만 복원한다. */
export function sourceFingerprint(identity?: string): string | undefined {
  try {
    const value = identity && JSON.parse(JSON.parse(identity)[0])[0];
    if (typeof value === "string" && value) return value;
  } catch { /* 이전 저장 형식은 새 클릭의 근거로 쓰지 않는다. */ }
}

// 이미지 없이 표시하는 주소도 해시 라우터의 인증 값과 테스트 세션을 제외한다.
export function privateAddress(url: URL, credentials: readonly string[] = []) {
  try {
    const decoded = decodeURIComponent(url.href.replaceAll("+", " "));
    return !!url.username || !!url.password ||
      /[?#&;][^?#&;=]*(?:auth|token|secret|passw|session|cookie|api.?key|code|email)[^?#&;=]*=|[\w.+-]+@[\w.-]+\.[a-z]+/i.test(decoded) ||
      credentials.some(value => decoded.includes(value) || url.href.includes(value));
  } catch { return true; }
}
