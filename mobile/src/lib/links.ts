// A web address in plain text. It ends at a space, a quote, < or >, a backslash or an invisible
// character, and punctuation at its end belongs to the sentence. Same rule as the web client's markdown.js.
const ADDRESS = /(https?:\/\/(?:(?!\]\()[^\s<>"'`\\\u0000-\u001f\u202a-\u202e\u2066-\u2069])+[^\s<>"'`\\\u0000-\u001f\u202a-\u202e\u2066-\u2069.,:;!?()[\]{}])/i;

/** Cuts a text into plain parts and web addresses. Put together again, they are the text as it was. */
export function splitLinks(text: string): { text: string; link: boolean }[] {
  return text
    .split(ADDRESS)
    .map((part, i) => ({ text: part, link: i % 2 === 1 }))
    .filter((part) => part.text);
}
