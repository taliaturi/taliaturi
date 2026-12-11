import { defaultFilter } from "cmdk";

// How well a palette item matches what is typed, from 0 (hidden) to 1.
// cmdk's own score matches letters scattered anywhere, so "prod" would rank "Export database" above
// "products". Typed text found at the start of the item, then at the start of one of its words, then anywhere
// in it, comes first; scattered letters still match, below all of those.
export function paletteScore(value: string, search: string, keywords?: string[]): number {
  const typed = search.trim().toLowerCase();
  if (typed === "") return 1;

  const text = [value, ...(keywords ?? [])].join(" ").toLowerCase();
  if (text.startsWith(typed)) return 1;
  if (new RegExp(`(^|[\\s/._-])${escape(typed)}`).test(text)) return 0.9;
  if (text.includes(typed)) return 0.7;

  return defaultFilter(value, search, keywords) * 0.5;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
