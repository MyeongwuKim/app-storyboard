import React from "react";
import { createRoot } from "react-dom/client";

const route = location.pathname;
const outside = new URL("/external", location.href);
outside.hostname = "localhost";
const screens = {
  "/": {
    title: "Harbor Home",
    heading: "Harbor access",
    description: "Check today’s berth inspections before entering the harbor.",
    background: "#234638",
    links: (
      <>
        <a href="/details#inspection" onClick={followCustomNavigation}>Berth details</a>
        <a href="/details">Inspection summary</a>
        <a href="/missing">Unavailable report</a>
        <a href={outside.href}>External charts</a>
        <a href="/redirect">Old harbor site</a>
        <a href="/status.json">Status file</a>
        <a href="#top">Back to top</a>
        <a href="/help" hidden>Hidden help</a>
      </>
    ),
  },
  "/details": {
    title: "Berth Details",
    heading: "Berth 04 inspection",
    description: "Mooring lines secure. Next inspection at 14:30.",
    background: "#24446a",
    links: <><a href="/">Harbor home</a><a href="/missing">Unavailable report</a></>,
  },
  "/help": {
    title: "Harbor Help",
    heading: "Need assistance?",
    description: "Contact the harbor office before arriving after hours.",
    background: "#693e34",
    links: null,
  },
};
const screen = screens[route];
document.title = screen.title;

function followCustomNavigation(event) {
  event.preventDefault();
  location.href = "/clicked";
}

createRoot(document.getElementById("root")).render(
  <main id="top" style={{ minHeight: "100vh", padding: "6vw", background: screen.background, color: "#fff8ec", font: "20px system-ui" }}>
    <p style={{ fontSize: 16, fontWeight: 700, letterSpacing: ".11em" }}>PORT OPERATIONS</p>
    <h1 style={{ maxWidth: 920, font: "700 clamp(46px, 7vw, 112px)/1.02 Georgia, serif", margin: "52px 0 18px" }}>{screen.heading}</h1>
    <p>{screen.description}</p>
    {screen.links && <nav style={{ display: "flex", flexWrap: "wrap", gap: 23, marginTop: 36 }} className="links">{screen.links}</nav>}
    <style>{".links a { color: #fff8ec; font-size: 17px; font-weight: 600; text-underline-offset: 5px; }"}</style>
  </main>,
);
