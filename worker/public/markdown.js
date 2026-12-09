// A small, safe Markdown renderer for chat messages (AI replies are Markdown).
// Everything is HTML-escaped first, so message text can never inject markup or scripts.
// Supports: ``` code blocks, `inline code`, **bold**, *italic*, ~~strike~~, [links](https://…),
// bare URLs, # headings, - / 1. lists, > quotes, and @mentions.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (s) => s.replace(/[&<>"']/g, (c) => ESC[c]);

function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:" ? u.href : null;
  } catch {
    return null;
  }
}

// @mentions. Names can contain spaces, so the renderer is told the workspace's member names: at each @
// the longest matching name is highlighted ("@Mia Chen", or "@MiaChen"), the same rule the server uses
// for notifications. Anything else (@channel, @llama, unknown names) is highlighted up to the first space.
const WORD_MENTION = "[\\p{L}\\p{N}_.-]+";
let mentionRe = new RegExp(`(^|[\\s(])@(${WORD_MENTION})`, "gu");

export function setMentionNames(names) {
  const alts = [...new Set(names.flatMap((n) => [n, n.replace(/\s+/g, "")]))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((n) => escape(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+") + "(?![\\p{L}\\p{N}_])");
  mentionRe = new RegExp(`(^|[\\s(])@(${[...alts, WORD_MENTION].join("|")})`, "giu");
}

/** Inline formatting on already-escaped text. Code spans are cut out first so nothing inside them is formatted. */
function inline(escaped) {
  const codes = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  const links = [];
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
    const url = safeUrl(href.replace(/&amp;/g, "&"));
    if (!url) return m;
    links.push(`<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return `\u0001${links.length - 1}\u0001`;
  });
  s = s.replace(/\bhttps?:\/\/[^\s<]+[^\s<.,:;!?)\]'"]/g, (href) => {
    const url = safeUrl(href.replace(/&amp;/g, "&"));
    if (!url) return href;
    links.push(`<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${href}</a>`);
    return `\u0001${links.length - 1}\u0001`;
  });
  s = s
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(mentionRe, '$1<span class="mention">@$2</span>');
  return s
    .replace(/\u0001(\d+)\u0001/g, (_, i) => links[i])
    .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

export function renderMarkdown(text) {
  const out = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map((l) => inline(escape(l))).join("<br>")}</p>`);
    para = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      flush();
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence (or end of text while an AI reply is still streaming)
      const lang = fence[1] ? ` data-lang="${escape(fence[1])}"` : "";
      out.push(`<pre${lang}><code>${escape(body.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flush();
      out.push(`<p class="md-h md-h${heading[1].length}">${inline(escape(heading[2]))}</p>`);
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      const body = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${body.map((l) => inline(escape(l))).join("<br>")}</blockquote>`);
      continue;
    }
    const bullet = /^\s*[-*•]\s+/;
    const numbered = /^\s*\d+[.)]\s+/;
    if (bullet.test(line) || numbered.test(line)) {
      flush();
      const ordered = numbered.test(line);
      const re = ordered ? numbered : bullet;
      const items = [];
      while (i < lines.length && re.test(lines[i])) items.push(lines[i++].replace(re, ""));
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((it) => `<li>${inline(escape(it))}</li>`).join("")}</${tag}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      i++;
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
    i++;
  }
  flush();
  return out.join("");
}
