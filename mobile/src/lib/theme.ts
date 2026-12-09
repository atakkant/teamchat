import { useColorScheme } from "react-native";

// Same palette as the web client (worker/public/style.css).
const light = {
  bg: "#ffffff",
  bgSoft: "#f7f8fa",
  text: "#16181d",
  muted: "#5f6672",
  faint: "#8a919c",
  border: "#e4e7ec",
  card: "#f3f5f7",
  brand: "#0c1d21", // header and splash
  accent: "#0f766e", // buttons and links
  accentSoft: "#e6f4f2",
  onAccent: "#ffffff",
  ai: "#f5f4ff",
  aiBorder: "#e0dcfb",
  codeBg: "#f1f3f5",
  mention: "#fff1c2",
  mentionText: "#6b4d00",
  error: "#c4312b",
  ok: "#1a7f4b",
  critical: "#d42c2c",
  warning: "#c76a0a",
  info: "#2463c7",
  resolved: "#1a7f4b",
  onSeverity: "#ffffff",
};
const dark: typeof light = {
  bg: "#0f1417",
  bgSoft: "#141a1e",
  text: "#e5e9ec",
  muted: "#9aa4ae",
  faint: "#6f7a85",
  border: "#252d33",
  card: "#182025",
  brand: "#091114",
  accent: "#14a394",
  accentSoft: "#12312e",
  onAccent: "#ffffff",
  ai: "#191a2c",
  aiBorder: "#312e55",
  codeBg: "#1b2328",
  mention: "#3d3210",
  mentionText: "#f5d77a",
  error: "#f0706a",
  ok: "#4cc38a",
  critical: "#f05252",
  warning: "#f0a23b",
  info: "#5b9bf5",
  resolved: "#4cc38a",
  onSeverity: "#0b1013",
};

export type Theme = typeof light;
export const useTheme = (): Theme => (useColorScheme() === "dark" ? dark : light);

export function colorFor(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h}, 42%, 42%)`;
}

export function initials(name: string): string {
  return (
    (name || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? "")
      .join("") || "?"
  );
}
