import React from "react";
import { createRoot } from "react-dom/client";
import "@/app/globals.css";
import { CabinetSpaApp } from "./app";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <CabinetSpaApp />
    </React.StrictMode>,
  );
}
