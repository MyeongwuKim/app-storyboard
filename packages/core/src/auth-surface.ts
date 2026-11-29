import type { Page } from "playwright";

const loginText = /^(?:sign[ -]?in(?: required)?|log[ -]?in(?: required)?|please (?:sign|log) in(?: to continue)?[.!]?|authentication required|로그인(?:이 필요(?:합니다|해요))?[.!]?)$/iu;
const gateText = /(?:sign in|log in|authenticate) to (?:continue|access)|(?:login|sign.in|authentication) required|로그인(?:이|을) (?:필요|해야)/iu;

/** 원본 UI의 비밀번호 입력, 명시적인 게이트 또는 로그인 진입 링크를 식별한다. */
export async function authSurface(page: Page, selector?: string) {
  const visible = (value: string) => page.locator(value).filter({ visible: true });
  const password = visible('input[type="password"]:not([autocomplete="new-password"]):enabled');
  const field = await password.count() === 1;
  const configured = Boolean(selector && await visible(selector).count());
  const message = await page.getByText(gateText).filter({ visible: true }).count() > 0;
  const headings = await page.getByRole("heading", { name: loginText }).filter({ visible: true }).count();
  const link = page.getByRole("link", { name: loginText }).filter({ visible: true });
  const href = await link.count() === 1 ? await link.first().getAttribute("href", { timeout: 700 }).catch(() => null) : null;
  const entry = href && URL.parse(href, page.url());
  return { password: field, gate: configured || message, login: field || headings > 0,
    entry: entry && entry.origin === new URL(page.url()).origin ? entry.href : undefined };
}
