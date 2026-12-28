// Shared persistence plumbing for the app's small capped logs. The domain
// modules own their schemas; this module owns only debounced writes and
// malformed-read isolation.
import { Storage } from "nsh";
import { booted } from "./state";

export function debouncedStorageWriter(key: string, serialize: () => string, delay = 400) {
  let timer: number | null = null;
  return () => {
    if (!booted()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      Storage.setItem(key, serialize());
    }, delay);
  };
}

export async function readStorageJson(key: string): Promise<unknown | null> {
  try {
    const raw = await Storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
