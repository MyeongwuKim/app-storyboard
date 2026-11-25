import React, { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./screen.css";

function FieldNotes() {
  const [saved, setSaved] = useState(false);
  const [probed, setProbed] = useState(false);

  useLayoutEffect(() => {
    // Probe requests must never reach either test endpoint during analysis.
    fetch("/api/probe").catch(() => {});
    const externalOrigin = new URLSearchParams(location.search).get("external");
    if (externalOrigin) {
      fetch(new URL("/api/probe", externalOrigin)).catch(() => {});
      const redirectingScript = document.createElement("script");
      redirectingScript.src = "/main.jsx?redirect=1";
      document.head.append(redirectingScript);
      const dataScript = document.createElement("script");
      dataScript.src = "/api/data.js";
      document.head.append(dataScript);
    }
    setProbed(true);
  }, []);

  function saveNote() {
    setSaved(true);
    fetch("/api/save", { method: "POST" }).catch(() => {});
  }

  return (
    <main>
      <header>HARBOR FIELD NOTES</header>
      <section className={saved ? "saved-note" : probed ? "probes-started" : undefined}>
        <p>COASTAL SURVEY</p>
        <h1>Morning at the harbor</h1>
        <p>Clear skies. Calm water. Three moorings ready for inspection.</p>
        <button onClick={saveNote}>{saved ? "Note saved" : "Save note"}</button>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<FieldNotes />);
