// configurable query-search target plus the single address-input classifier.
// the setting itself rides in the session blob like the other persisted state;
// this module stays pure apart from the current-value signal.
import { signal } from "nsh";

export type SearchEngineId = "google" | "duckduckgo" | "bing";

export interface SearchEngine {
  id: SearchEngineId;
  label: string;
  queryTemplate: string;
}

export const SEARCH_ENGINES: SearchEngine[] = [
  { id: "google", label: "Google", queryTemplate: "https://www.google.com/search?q={query}" },
  { id: "duckduckgo", label: "DuckDuckGo", queryTemplate: "https://duckduckgo.com/?q={query}" },
  { id: "bing", label: "Bing", queryTemplate: "https://www.bing.com/search?q={query}" },
];

export const searchEngine = signal<SearchEngineId>("google");

export function isSearchEngineId(value: unknown): value is SearchEngineId {
  return SEARCH_ENGINES.some((engine) => engine.id === value);
}

function searchEngineIdOf(value: unknown): SearchEngineId {
  return isSearchEngineId(value) ? value : "google";
}

export function searchEngineIdFrom(state: unknown): SearchEngineId {
  if (!state || typeof state !== "object") return "google";
  return searchEngineIdOf((state as { searchEngine?: unknown }).searchEngine);
}

export function engineMeta(engine: SearchEngineId = searchEngine()): SearchEngine {
  return SEARCH_ENGINES.find((candidate) => candidate.id === engine) ?? SEARCH_ENGINES[0];
}

export function nextSearchEngine(current: SearchEngineId = searchEngine()): SearchEngineId {
  const index = SEARCH_ENGINES.findIndex((engine) => engine.id === current);
  return SEARCH_ENGINES[(index + 1) % SEARCH_ENGINES.length].id;
}

export function searchUrlFor(engine: SearchEngineId, query: string): string {
  return engineMeta(engine).queryTemplate.replace("{query}", encodeURIComponent(query));
}

// address text is either already absolute, a bare domain, or a query. keep
// this classifier exactly in step with the original address-bar behavior.
export function normalizeUrl(input: string, engine: SearchEngineId = searchEngine()): string {
  const s = input.trim();
  if (!s) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  if (/^[^\s]+\.[^\s]{2,}$/.test(s)) return `https://${s}`;
  return searchUrlFor(engine, s);
}
