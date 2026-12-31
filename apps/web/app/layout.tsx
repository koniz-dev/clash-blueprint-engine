import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "@clash/ui/styles.css";
import "./notice.css";

export const metadata: Metadata = {
  title: "Clash Blueprint Engine",
  description: "Design, validate, analyze and simulate village layouts.",
};

// The editor needs room for the canvas and both side panels, so phones show the
// wide layout zoomed out. Desktop browsers ignore this.
export const viewport: Viewport = { width: 1200, initialScale: 0.3 };

export default function RootLayout({ children }: { children: ReactNode }): JSX.Element {
  return (
    <html lang="en">
      <body>
        {children}
        <footer className="web-notice">
          Unofficial fan project, not affiliated with Supercell.{" "}
          <a href="https://github.com/koniz-dev/clash-blueprint-engine">Code</a>
        </footer>
      </body>
    </html>
  );
}
