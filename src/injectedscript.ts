export function stripNshCoverageHits(source: string): string {
  return source.replace(/^[ \t]*hits(?:\$\d+)?\[\d+\]\+\+;[ \t]*(?:\r?\n|$)/gm, "");
}

// An object of the page, or a message that claims a shape: a field is
// whatever the other side put there, and is checked where it is used.
export type PageObject = Record<string, unknown>;

// What a page posted, once it parsed as a JSON object. Each consumer checks
// the fields it reads.
export type PageMessage = Readonly<PageObject>;

// What every installer needs of the page's window to reach the native side.
// The bridge appears some time after document start, so both may be missing.
export type BridgeWindow = {
  nsh?: { postMessage?: (message: string) => void };
  setTimeout?: (callback: () => void, delay: number) => unknown;
};

// The types above are erased: an installer's compiled source stays
// self-contained, which is what the serialized script needs.
export function serializedInstallerSource(installer: (...args: never[]) => void): string {
  return stripNshCoverageHits(installer.toString());
}

// what a page posted, parsed: anything but a JSON object is dropped
export function parsePageMessage(data: string): PageMessage | null {
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null ? parsed as PageMessage : null;
  } catch { return null; }
}

// a field of something a page said: undefined unless that something is an
// object
export function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as PageMessage)[key] : undefined;
}
