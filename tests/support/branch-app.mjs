export const branchSource = `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
function App() {
  const [tab, setTab] = useState(""), [open, setOpen] = useState(false);
  return <main>
    <button role="tab" onClick={() => setTab("reviews")}>Reviews</button>
    <button role="tab" onClick={() => setTab("notes")}>Notes</button>
    <button role="tab" onClick={() => setTab("")}>Reset</button>
    {tab && !open && <div><p>Selected {tab}</p><button aria-haspopup="dialog" onClick={() => setOpen(true)}>Filters</button></div>}
    {open && <section role="dialog"><button>Filter options</button></section>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<App />);`;
