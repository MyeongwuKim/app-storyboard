import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes, useParams } from "react-router";
import { recordInspection } from "./inspection";
import "./screen.css";

function Home() {
  const [showReviews, setShowReviews] = useState(false);
  return (
    <main>
      <h1>Berth inspections</h1>
      <p>Open a berth to review its condition and inspection notes.</p>
      <nav><Link to="/places/42">North pier</Link><Link to="/places/73">South pier</Link></nav>
      <button role="tab" aria-selected={showReviews} onClick={() => setShowReviews(true)}>Recent reviews</button>
      {showReviews && <section><h2>Recent reviews</h2><p>Both moorings were inspected this morning.</p></section>}
    </main>
  );
}

function Place() {
  const { id = "" } = useParams();
  function inspect() {
    return recordInspection(id);
  }
  return (
    <main>
      <Link to="/">All berths</Link>
      <h1>Berth {id}</h1>
      <p>Check the mooring lines and record the condition before departure.</p>
      <button onClick={inspect}>Inspect berth</button>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <BrowserRouter><Routes>
    <Route path="/" element={<Home />} />
    <Route path="/places/:id" element={<Place />} />
  </Routes></BrowserRouter>,
);
