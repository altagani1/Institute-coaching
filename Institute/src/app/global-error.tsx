"use client";

/**
 * Last-resort boundary — replaces the root layout entirely, so globals.css
 * may not be applied. Styling is intentionally inline and minimal.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          display: "flex",
          minHeight: "100vh",
          alignItems: "center",
          justifyContent: "center",
          margin: 0,
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
          background: "#fafaf8",
          color: "#1c1917",
        }}
      >
        <div style={{ maxWidth: 420, padding: 24, textAlign: "center" }}>
          <h1 style={{ fontSize: 18, marginBottom: 8 }}>
            Something went wrong
          </h1>
          <p style={{ fontSize: 14, color: "#57534e", marginBottom: 16 }}>
            An unexpected error occurred. Try reloading the app.
          </p>
          {error.digest ? (
            <p style={{ fontSize: 12, color: "#78716c", marginBottom: 16 }}>
              Reference: {error.digest}
            </p>
          ) : null}
          <button
            type="button"
            onClick={() => reset()}
            style={{
              border: "1px solid #d6d3d1",
              borderRadius: 8,
              background: "#0f766e",
              color: "#ffffff",
              padding: "8px 16px",
              fontSize: 14,
              cursor: "pointer",
            }}
          >
            Reload
          </button>
        </div>
      </body>
    </html>
  );
}
