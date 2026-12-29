import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";

type Language = "ko" | "en";
export type Translate = (english: string, korean: string) => string;

/** 알려진 테스트 역할은 원본 이름과 함께 표시하고 프로젝트 고유 역할은 그대로 둔다. */
export function roleLabel(t: Translate, role: string) {
  if (role === "OWNER") return t("Owner", "운영자") + " · " + role;
  if (role === "USER") return t("Member", "일반 회원") + " · " + role;
  return role;
}

const LanguageContext = createContext<{ language: Language; setLanguage: (value: Language) => void }>({
  language: "en", setLanguage: () => {},
});
const key = "app-storyboard.language";

/** 공유 주소의 언어, 저장된 선택, 브라우저 언어 순으로 적용한다. */
export function initialLanguage(): Language {
  const requested = new URLSearchParams(location.search).get("lang");
  if (requested === "ko" || requested === "en") return requested;
  try {
    const stored = localStorage.getItem(key);
    if (stored === "ko" || stored === "en") return stored;
  } catch { /* 저장소를 차단한 브라우저도 주소로 언어를 유지한다. */ }
  return navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
}

/** 언어 변경 시 선택 화면과 캔버스 위치를 유지하고 뷰어 문구만 번역한다. */
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, update] = useState(initialLanguage);
  useEffect(() => {
    document.documentElement.lang = language;
    document.title = language === "ko" ? "앱 스토리보드" : "App Storyboard Explorer";
  }, [language]);
  function setLanguage(next: Language) {
    update(next);
    const url = new URL(location.href);
    url.searchParams.set("lang", next);
    history.replaceState(history.state, "", url);
    try { localStorage.setItem(key, next); } catch { /* 주소에 선택한 언어를 유지한다. */ }
  }
  return <LanguageContext.Provider value={{ language, setLanguage }}>{children}</LanguageContext.Provider>;
}

const english: Translate = en => en;
const korean: Translate = (_, ko) => ko;

/** 소스의 실제 이름과 캡처 내용은 원문 그대로 둔다. */
export function useText(): Translate {
  return useContext(LanguageContext).language === "ko" ? korean : english;
}

/** 헤더에서 현재 보드의 표시 언어를 선택한다. */
export function LanguagePicker() {
  const { language, setLanguage } = useContext(LanguageContext);
  return <select className="language-picker" value={language} aria-label={language === "ko" ? "언어" : "Language"}
    onChange={event => setLanguage(event.currentTarget.value === "ko" ? "ko" : "en")}>
    <option value="ko" lang="ko">한국어</option>
    <option value="en" lang="en">English</option>
  </select>;
}
