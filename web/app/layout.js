import "@fontsource-variable/hanken-grotesk";
import "@fontsource-variable/newsreader";
import "./globals.css";

export const metadata = {
  title: "FileSync Web",
  description:
    "Send a whole phone backup to someone far away, browser to browser. Nothing is uploaded to a server.",
  referrer: "no-referrer",
};

export const viewport = { themeColor: "#e8edef" };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
