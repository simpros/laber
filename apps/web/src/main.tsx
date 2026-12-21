import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/lib/theme";
import { queryClient } from "@/lib/query-client";
import { router } from "@/router";
import "@/app.css";

document.addEventListener(
  "keydown",
  () => {
    document.documentElement.setAttribute("data-keyboard", "");
  },
  true
);

document.addEventListener("pointerdown", (event) => {
  document.documentElement.removeAttribute("data-keyboard");
  // Chromium can defer :active until touchend while it waits for a scroll gesture.
  if (event.pointerType !== "touch" || !event.isPrimary) return;
  const control =
    event.target instanceof Element
      ? event.target.closest(
          "button:enabled:not(.drawer-backdrop), a[href]"
        )
      : null;
  if (!control) return;
  control.setAttribute("data-pressed", "");
  const release = (end: PointerEvent) => {
    if (end.pointerId !== event.pointerId) return;
    control.removeAttribute("data-pressed");
    document.removeEventListener("pointerup", release, true);
    document.removeEventListener("pointercancel", release, true);
  };
  document.addEventListener("pointerup", release, true);
  document.addEventListener("pointercancel", release, true);
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <RouterProvider router={router} />
      </ThemeProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
