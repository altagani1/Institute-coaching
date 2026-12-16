import type { MetadataRoute } from "next";

/**
 * PWA web app manifest. Colors mirror the design tokens in globals.css:
 * theme = primary (deep teal, brand-700), background = the warm near-white
 * surface. Service worker + offline shell arrive in stage H (05-offline-pwa).
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Institute ERP",
    short_name: "Institute ERP",
    description:
      "Offline-first management system for educational institutes — admissions, attendance, fees, tests, and reporting.",
    id: "/",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#fafaf8",
    theme_color: "#0f766e",
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
