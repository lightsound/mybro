// runtime media bookkeeping: which tabs report playing audio/video elements,
// which own camera/microphone capture, and which the user muted. never
// persisted — a restart starts empty and each live webview reports its own
// page again.
import { signal } from "nsh";
import type { PageMessage } from "./injectedscript";

const statesByTab = new Map<string, Record<string, boolean>>();
const captureByTab = new Map<string, MediaCaptureState>();
export const mediaPlayingTabs = signal<ReadonlySet<string>>(new Set());
export const mediaCaptureTabs = signal<ReadonlySet<string>>(new Set());
export const mutedTabs = signal<ReadonlySet<string>>(new Set());

export interface MediaCaptureState {
  camera: boolean;
  microphone: boolean;
}

export function aggregateMediaPlaying(states: Record<string, boolean>): boolean {
  for (const playing of Object.values(states)) if (playing) return true;
  return false;
}

export function sanitizeMediaStates(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, playing] of Object.entries(value as Record<string, unknown>)) {
    if (typeof playing === "boolean") out[id] = playing;
  }
  return out;
}

function objectValue(value: unknown): object | null {
  if (!value) return null;
  if (typeof value !== "object") return null;
  return value;
}

function recordObject(value: unknown): Record<string, unknown> | null {
  const object = objectValue(value);
  if (!object) return null;
  if (Array.isArray(object)) return null;
  return object as Record<string, unknown>;
}

function booleanField(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  return typeof value === "boolean" ? value : null;
}

function captureOrNull(camera: boolean | null, microphone: boolean | null): MediaCaptureState | null {
  if (camera === null || microphone === null) return null;
  return { camera, microphone };
}

// Native capture events cross a JSON boundary even though they are host-made:
// both device bits must be genuine booleans before they may replace state.
export function sanitizeMediaCapture(value: unknown): MediaCaptureState | null {
  const capture = recordObject(value);
  if (!capture) return null;
  return captureOrNull(booleanField(capture, "camera"), booleanField(capture, "microphone"));
}

function captureInUse(capture: MediaCaptureState): boolean {
  return capture.camera || capture.microphone;
}

function activeTabs<T>(states: Map<string, T>, active: (state: T) => boolean): Set<string> {
  const ids = new Set<string>();
  for (const [tabId, state] of states) {
    if (active(state)) ids.add(tabId);
  }
  return ids;
}

function syncMediaPlaying() {
  mediaPlayingTabs.set(activeTabs(statesByTab, aggregateMediaPlaying));
}

function syncMediaCapture() {
  mediaCaptureTabs.set(activeTabs(captureByTab, captureInUse));
}

// one media snapshot from a tab's page. unknown payloads are ignored without
// dropping the last good state
export function handleMediaMessage(tabId: string, m: PageMessage): boolean {
  if (m?.type !== "media") return false;
  if (!m.states || typeof m.states !== "object" || Array.isArray(m.states)) return true;
  const states = sanitizeMediaStates(m.states);
  if (Object.keys(states).length) statesByTab.set(tabId, states);
  else statesByTab.delete(tabId);
  syncMediaPlaying();
  return true;
}

function sameCapture(previous: MediaCaptureState | undefined, next: MediaCaptureState): boolean {
  if (!previous) return false;
  return previous.camera === next.camera && previous.microphone === next.microphone;
}

function updateCaptureState(tabId: string, capture: MediaCaptureState): boolean {
  if (!captureInUse(capture)) return captureByTab.delete(tabId);
  if (sameCapture(captureByTab.get(tabId), capture)) return false;
  captureByTab.set(tabId, capture);
  return true;
}

// one native capture-state event for a tab's live webview. invalid payloads
// are noise and never drop the last good state; an explicit false/false
// payload is the stream's authoritative end-of-capture report.
export function handleMediaCaptureEvent(tabId: string, value: unknown): boolean {
  const capture = sanitizeMediaCapture(value);
  if (!capture) return false;
  if (updateCaptureState(tabId, capture)) syncMediaCapture();
  return true;
}

function clearMappedTab<T>(states: Map<string, T>, tabId: string, sync: () => void) {
  if (!states.delete(tabId)) return;
  sync();
}

export function clearTabMediaPlayback(tabId: string) {
  clearMappedTab(statesByTab, tabId, syncMediaPlaying);
}

export function clearTabMediaCapture(tabId: string) {
  clearMappedTab(captureByTab, tabId, syncMediaCapture);
}

function setTabMuted(tabId: string, muted: boolean) {
  const s = new Set(mutedTabs());
  if (muted) s.add(tabId);
  else s.delete(tabId);
  mutedTabs.set(s);
}

export function clearTabMedia(tabId: string) {
  clearTabMediaPlayback(tabId);
  clearTabMediaCapture(tabId);
  setTabMuted(tabId, false);
}

function muteMediaScript(muted: boolean): string {
  return `(function(){document.querySelectorAll('audio,video').forEach(function(el){el.muted=${muted ? "true" : "false"};});})();`;
}

export function applyTabMute(web: { injectJavaScript(script: string): void } | null | undefined, muted: boolean) {
  if (!web) return;
  try { web.injectJavaScript(muteMediaScript(muted)); } catch {}
}

export function toggleTabMuted(tabId: string, web: { injectJavaScript(script: string): void } | null | undefined): boolean {
  const muted = !mutedTabs().has(tabId);
  setTabMuted(tabId, muted);
  applyTabMute(web, muted);
  return muted;
}

// the in-page watcher reports a snapshot of every media element it can see,
// keyed by a page-local id, only when that snapshot changes. capture listeners
// catch elements already present, the observer and slow scan catch later DOM
// and src changes that events miss
export const MEDIA_WATCHER_SCRIPT = `
(function(){
  if (window.__mybroMedia) return;
  window.__mybroMedia = true;
  var ids = new WeakMap();
  var nextId = 1;
  var last = '';
  var timer = null;
  function idOf(el) {
    var id = ids.get(el);
    if (!id) {
      id = 'm' + nextId++;
      ids.set(el, id);
    }
    return id;
  }
  function scan() {
    if (!document || !document.querySelectorAll) return;
    var states = {};
    var els = document.querySelectorAll('audio,video');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      states[idOf(el)] = !el.paused && !el.ended;
    }
    var keys = Object.keys(states).sort();
    var ordered = {};
    for (var j = 0; j < keys.length; j++) ordered[keys[j]] = states[keys[j]];
    var snap = JSON.stringify(ordered);
    if (snap === last) return;
    try {
      window.nsh.postMessage(JSON.stringify({ type: 'media', states: ordered }));
      last = snap;
    } catch (e) {}
  }
  function soon() {
    if (timer) return;
    timer = setTimeout(function() {
      timer = null;
      scan();
    }, 0);
  }
  var events = ['play', 'playing', 'pause', 'ended', 'emptied', 'abort'];
  for (var k = 0; k < events.length; k++) {
    document.addEventListener(events[k], function(e) {
      var t = e.target;
      if (t && (t.tagName === 'AUDIO' || t.tagName === 'VIDEO')) soon();
    }, true);
  }
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true });
  }
  setInterval(scan, 2000);
  scan();
})();
`;
