const secretKey = /password|passwd|secret|credentials?|token|cookie|api.?key|private.?key|authorization/i;
const opaqueCredential = /\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|sk-(?:proj-)?[\w-]{18,}|gh[pousr]_[\w]{20,}|xox[bpar]-[\w-]{12,})\b/g;

function environmentSecrets() {
  return Object.entries(process.env).flatMap(([name, value]) => secretKey.test(name) && value && value.length >= 8 ? [value] : []);
}

export function privateFileContents(path: string, content: string) {
  if (content.search(opaqueCredential) >= 0 || environmentSecrets().some((secret) => content.includes(secret))) return true;
  if (!path.endsWith(".json") || !/"cookies"\s*:/.test(content) || !/"origins"\s*:/.test(content)) return false;
  try {
    const value = JSON.parse(content);
    return Array.isArray(value?.cookies) && Array.isArray(value?.origins);
  } catch { return false; }
}

/** 모델에 보내는 텍스트에서 알려진 민감한 환경 값과 자격 증명 리터럴을 제거한다. */
export function modelInput(value: unknown) {
  const secrets = environmentSecrets();
  return JSON.stringify(value, (_key, input: unknown) => {
    if (typeof input !== "string") return input;
    let text = input;
    for (const secret of secrets) if (text.includes(secret)) text = text.replaceAll(secret, "[redacted]");
    return text.replace(opaqueCredential, "[redacted]")
      .replace(/((?:pass(?:word|wd)|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|cookie|authorization)["']?\s*[:=]\s*)(["'])([^"'\r\n]+)\2/gi,
        "$1$2[redacted]$2")
      .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[redacted-email]");
  });
}
