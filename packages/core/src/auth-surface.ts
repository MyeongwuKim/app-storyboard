import type { Page } from "playwright";
import { activeMatches, withActiveSurface } from "./active-surface.js";

const loginText = /^(?:sign[ -]?in(?: required)?|log[ -]?in(?: required)?|please (?:sign|log) in(?: to continue)?[.!]?|authentication required|로그인(?:이 필요(?:합니다|해요))?[.!]?)$/iu;
const gateText = /(?:sign in|log in|authenticate) to (?:continue|access)|(?:login|sign.in|authentication) required|로그인(?:이|을) (?:필요|해야)/iu;

/** 원본 UI의 비밀번호 입력, 명시적인 게이트 또는 로그인 진입 링크를 식별한다. */
export async function authSurface(page: Page, selector?: string) {
  const [passwords, configured, messages, headings, links] = await withActiveSurface(page, scope => Promise.all([
    activeMatches(page.locator('input[type="password"]:not([autocomplete="new-password"]):enabled'), scope),
    selector ? activeMatches(page.locator(selector), scope) : [],
    activeMatches(page.getByText(gateText), scope),
    activeMatches(page.getByRole("heading", { name: loginText }), scope),
    activeMatches(page.getByRole("link", { name: loginText }), scope),
  ]));
  const field = passwords.length === 1;
  const href = links.length === 1 ? await links[0].getAttribute("href", { timeout: 700 }).catch(() => null) : null;
  const entry = href && URL.parse(href, page.url());
  return { password: field, gate: configured.length > 0 || messages.length > 0, login: field || headings.length > 0,
    entry: entry && entry.origin === new URL(page.url()).origin ? entry.href : undefined };
}
