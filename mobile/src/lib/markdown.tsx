import { createContext, memo, useContext, useMemo, type ReactNode } from "react";
import { Linking, Platform, StyleSheet, Text, View } from "react-native";
import { splitLinks } from "./links";
import type { Theme } from "./theme";

/**
 * Renders chat Markdown (AI replies use it) as native text: ``` code blocks, `code`, **bold**,
 * *italic*, ~~strike~~, [links](https://…), bare URLs, # headings, lists, > quotes and @mentions.
 * Same rules as the web client's markdown.js. Nothing is ever interpreted as HTML.
 */

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

function safeUrl(url: string): string | null {
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}

type Span = { text: string; bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean; link?: string; mention?: boolean };

// One pass over the line: code spans and links first (their contents aren't formatted), then emphasis.
// No lookbehind or \p{…} classes, to be safe on every JS engine: the character before italics and
// mentions is captured (groups 7, 9 and 11) and kept as plain text.
//
// @mentions: names can contain spaces, so the screen provides the workspace's member names through
// MentionNames. At each @ the longest matching name is highlighted ("@Mia Chen", or "@MiaChen"), the
// same rule the server uses for notifications. Anything else (@channel, @llama) stops at the first space.
const NAME_CHAR = "\\w\\u00C0-\\u024F";
function inlinePattern(names: string[]): RegExp {
  const alts = [...new Set(names.flatMap((n) => [n, n.replace(/\s+/g, "")]))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+") + `(?![${NAME_CHAR}])`);
  const mention = [...alts, `[${NAME_CHAR}.-]+`].join("|");
  return new RegExp(
    "(`[^`\\n]+`)|\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)|(https?:\\/\\/[^\\s<]+[^\\s<.,:;!?)\\]'\"])|\\*\\*([^*\\n]+)\\*\\*|~~([^~\\n]+)~~" +
      "|(^|[^\\w*])\\*([^*\\n]+)\\*(?!\\w)|(^|[^\\w])_([^_\\n]+)_(?!\\w)" +
      `|(^|[\\s(])@(${mention})`,
    "gi",
  );
}

/** The current workspace's member names, so multi-word @mentions are highlighted whole. */
export const MentionNames = createContext<string[]>([]);

function spans(line: string, pattern: RegExp): Span[] {
  const out: Span[] = [];
  let last = 0;
  for (const m of line.matchAll(pattern)) {
    if (m.index! > last) out.push({ text: line.slice(last, m.index) });
    if (m[1]) out.push({ text: m[1].slice(1, -1), code: true });
    else if (m[2]) {
      const url = safeUrl(m[3]);
      out.push(url ? { text: m[2], link: url } : { text: m[0] });
    } else if (m[4]) out.push({ text: m[4], link: m[4] });
    else if (m[5]) out.push({ text: m[5], bold: true });
    else if (m[6]) out.push({ text: m[6], strike: true });
    else if (m[8]) out.push({ text: m[7] }, { text: m[8], italic: true });
    else if (m[10]) out.push({ text: m[9] }, { text: m[10], italic: true });
    else if (m[12]) out.push({ text: m[11] }, { text: `@${m[12]}`, mention: true });
    last = m.index! + m[0].length;
  }
  if (last < line.length) out.push({ text: line.slice(last) });
  return out;
}

function Inline({ line, t, base }: { line: string; t: Theme; base: object }) {
  const names = useContext(MentionNames);
  const pattern = useMemo(() => inlinePattern(names), [names]);
  return (
    <Text style={base} selectable>
      {spans(line, pattern).map((s, i) => {
        if (s.code) return <Text key={i} style={{ fontFamily: MONO, fontSize: 14, backgroundColor: t.codeBg }}>{` ${s.text} `}</Text>;
        if (s.link) {
          const url = s.link;
          return (
            <Text key={i} style={{ color: t.accent, textDecorationLine: "underline" }} onPress={() => Linking.openURL(url)}>
              {s.text}
            </Text>
          );
        }
        if (s.mention) return <Text key={i} style={{ backgroundColor: t.mention, color: t.mentionText, fontWeight: "600" }}>{s.text}</Text>;
        return (
          <Text
            key={i}
            style={{
              fontWeight: s.bold ? "700" : undefined,
              fontStyle: s.italic ? "italic" : undefined,
              textDecorationLine: s.strike ? "line-through" : undefined,
            }}
          >
            {s.text}
          </Text>
        );
      })}
    </Text>
  );
}

/**
 * Alert text: web addresses can be tapped, and everything else stays exactly as it was sent, because a log
 * line can contain * or _. A link always shows where it goes: anyone who has a webhook's URL can send an alert.
 */
export function AlertText({ text, t }: { text: string; t: Theme }) {
  return (
    <Text style={{ color: t.muted, fontSize: 14, lineHeight: 20 }} selectable>
      {splitLinks(text).map((part, i) =>
        part.link ? (
          <Text key={i} style={{ color: t.accent, textDecorationLine: "underline" }} onPress={() => void Linking.openURL(part.text).catch(() => {})}>
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}

export const Markdown = memo(function Markdown({ text, t, trailing }: { text: string; t: Theme; trailing?: ReactNode }) {
  const base = { color: t.text, fontSize: 16, lineHeight: 22 };
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  let k = 0;
  const flush = () => {
    if (para.length) blocks.push(<Inline key={k++} line={para.join("\n")} t={t} base={base} />);
    para = [];
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push(
        <View key={k++} style={[styles.pre, { backgroundColor: t.codeBg, borderColor: t.border }]}>
          <Text selectable style={{ fontFamily: MONO, fontSize: 13, lineHeight: 19, color: t.text }}>
            {body.join("\n")}
          </Text>
        </View>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flush();
      blocks.push(<Inline key={k++} line={heading[2]} t={t} base={{ ...base, fontWeight: "700", fontSize: heading[1].length === 1 ? 18 : 17 }} />);
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push(
        <View key={k++} style={[styles.quote, { borderLeftColor: t.border }]}>
          <Inline line={body.join("\n")} t={t} base={{ ...base, color: t.muted }} />
        </View>,
      );
      continue;
    }
    const bullet = /^\s*[-*•]\s+/;
    const numbered = /^\s*(\d+)[.)]\s+/;
    if (bullet.test(line) || numbered.test(line)) {
      flush();
      const ordered = numbered.test(line);
      const re = ordered ? numbered : bullet;
      let n = 1;
      while (i < lines.length && re.test(lines[i])) {
        const item = lines[i].replace(re, "");
        const marker = ordered ? `${n++}.` : "•";
        blocks.push(
          <View key={k++} style={styles.li}>
            <Text style={[base, { width: ordered ? 22 : 14, color: t.muted }]}>{marker}</Text>
            <View style={{ flex: 1 }}>
              <Inline line={item} t={t} base={base} />
            </View>
          </View>,
        );
        i++;
      }
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
    i++;
  }
  flush();
  if (trailing) blocks.push(<Text key={k++} style={base}>{trailing}</Text>);
  return <View style={{ gap: 6 }}>{blocks}</View>;
});

const styles = StyleSheet.create({
  pre: { borderWidth: 1, borderRadius: 8, padding: 10 },
  quote: { borderLeftWidth: 3, paddingLeft: 10 },
  li: { flexDirection: "row", paddingLeft: 2 },
});
