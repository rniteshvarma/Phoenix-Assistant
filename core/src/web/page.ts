import type { CdpPipe } from "./chrome.ts";

/**
 * A web page as Phoenix's model sees it: the page's own elements (buttons, links, fields) with short
 * reference numbers, and its visible text. No screenshots: this is much smaller than an image, and
 * clicks land on the exact element rather than on a guessed pixel.
 */

export interface ElementInfo {
  ref: number;
  role: string;
  name: string;
  type?: string;
  value?: string;
  options?: string[];
  checked?: boolean;
  disabled?: boolean;
  /** Why Phoenix never fills this field (password, card, OTP, UPI…), if so. */
  sensitive?: string;
  /** For links: where they go. */
  href?: string;
  /** For fields in a form: the label of the form's submit button (what Enter would press). */
  submit?: string;
  inView?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  elements: ElementInfo[];
  /** Elements left out to keep the view short. */
  more: number;
  text: string;
}

/** What the session needs from a page; the real one drives Chrome, tests use a fake. */
export interface WebPage {
  goto(url: string): Promise<void>;
  snapshot(): Promise<PageSnapshot>;
  /** Fresh details of one element (for safety checks right before acting on it). */
  element(ref: number): Promise<ElementInfo | null>;
  /** The element that has the keyboard focus. */
  focused(): Promise<ElementInfo | null>;
  click(ref: number): Promise<void>;
  type(ref: number, text: string, clear: boolean): Promise<void>;
  select(ref: number, option: string): Promise<string>;
  key(key: KeyName): Promise<void>;
  scroll(direction: "up" | "down"): Promise<void>;
  back(): Promise<void>;
  url(): Promise<string>;
  /** Bring this tab to the front so the user can take over. */
  front(): Promise<void>;
}

export const KEYS = ["Enter", "Tab", "Escape", "Backspace", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"] as const;
export type KeyName = (typeof KEYS)[number];
const KEY_CODES: Record<KeyName, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
};

/** Runs inside the page. Installs window.__phx once: find elements by ref, describe them, snapshot. */
const PRELUDE = String.raw`
if (!window.__phx) {
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemradio],[role=option],[role=combobox],[role=switch],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const SENSITIVE = /card ?(number|no)|cc-?num|cvv|cvc|security code|expiry|exp(iry)? date|otp|one[- ]?time|verification code|upi|vpa|(^|[^a-z])m?pin([^a-z]|$)|password|passcode|passwd|net ?banking|account (number|no)|ifsc|aadhaa?r|\bpan\b/i;
  const clean = (s, n = 100) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const roots = () => {
    const out = [document];
    for (let i = 0; i < out.length; i++) {
      for (const el of out[i].querySelectorAll('*')) if (el.shadowRoot) out.push(el.shadowRoot);
    }
    return out;
  };
  const find = (ref) => {
    for (const r of roots()) { const el = r.querySelector('[data-phx-ref="' + ref + '"]'); if (el) return el; }
    return null;
  };
  const roleOf = (el) => {
    const r = el.getAttribute('role'); if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'select') return 'select';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') {
      const ty = (el.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(ty)) return 'button';
      if (ty === 'checkbox' || ty === 'radio') return ty;
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'clickable';
  };
  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label'); if (clean(aria)) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' '); if (clean(t)) return clean(t); }
    if (el.labels && el.labels.length) { const t = [...el.labels].map((l) => l.innerText).join(' '); if (clean(t)) return clean(t); }
    const t = el.tagName.toLowerCase();
    if (t === 'input' && ['button', 'submit', 'reset'].includes(el.type)) return clean(el.value);
    if (t !== 'input' && t !== 'textarea' && t !== 'select') { const txt = clean(el.innerText); if (txt) return txt; }
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') ||
      el.querySelector?.('img[alt]')?.alt || el.getAttribute('name') || el.id || '');
  };
  const sensitiveOf = (el) => {
    const ty = (el.getAttribute('type') || '').toLowerCase();
    if (ty === 'password') return 'password';
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (/cc-|one-time-code|password/.test(ac)) return ac;
    const hint = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'),
      el.labels && [...el.labels].map((l) => l.innerText).join(' ')].filter(Boolean).join(' ');
    const m = SENSITIVE.exec(hint);
    return m ? clean(m[0], 30) : '';
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const info = (el) => {
    if (!el.dataset.phxRef) {
      const next = Number(document.documentElement.dataset.phxNext || 1);
      el.dataset.phxRef = String(next);
      document.documentElement.dataset.phxNext = String(next + 1);
    }
    const role = roleOf(el);
    const o = { ref: Number(el.dataset.phxRef), role, name: nameOf(el) };
    const ty = el.getAttribute('type'); if (ty && role === 'textbox') o.type = ty.toLowerCase();
    const sens = role === 'textbox' || role === 'combobox' ? sensitiveOf(el) : '';
    if (sens) o.sensitive = sens;
    else if (el.tagName === 'SELECT') {
      o.value = clean(el.selectedOptions[0]?.text);
      o.options = [...el.options].slice(0, 40).map((x) => clean(x.text, 60));
    } else if ('value' in el && role === 'textbox') o.value = clean(el.value, 200);
    else if (el.isContentEditable) o.value = clean(el.innerText, 200);
    if (role === 'checkbox' || role === 'radio' || role === 'switch') o.checked = el.checked ?? el.getAttribute('aria-checked') === 'true';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') o.disabled = true;
    if (el.tagName === 'A' && el.href) o.href = el.href.slice(0, 200);
    if (el.form) {
      const sub = el.form.querySelector('button:not([type=button]):not([type=reset]),input[type=submit]');
      if (sub) o.submit = nameOf(sub);
    }
    o.inView = inView(el);
    return o;
  };
  const deepActive = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a && a !== document.body ? a : null;
  };
  const snapshot = (max) => {
    const all = [];
    const seen = new Set();
    for (const r of roots()) for (const el of r.querySelectorAll(INTERACTIVE)) {
      if (seen.has(el) || !visible(el)) continue;
      seen.add(el);
      all.push(el);
    }
    const ranked = all.map((el, i) => ({ el, i, v: inView(el) })).sort((a, b) => (a.v === b.v ? a.i - b.i : a.v ? -1 : 1));
    const picked = ranked.slice(0, max).sort((a, b) => a.i - b.i).map((x) => info(x.el));
    const text = (document.body?.innerText || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
    return { url: location.href, title: document.title, elements: picked, more: Math.max(0, all.length - max), text: text.slice(0, 3500) };
  };
  window.__phx = { find, info, snapshot, deepActive, clean };
}
`;

/** Normal Chrome page control through the DevTools Protocol. */
export class CdpPage implements WebPage {
  #cdp: CdpPipe;
  #session: string;

  constructor(cdp: CdpPipe, sessionId: string) {
    this.#cdp = cdp;
    this.#session = sessionId;
  }

  static async open(cdp: CdpPipe, sessionId: string): Promise<CdpPage> {
    const page = new CdpPage(cdp, sessionId);
    await cdp.send("Page.enable", {}, sessionId);
    await page.front();
    return page;
  }

  #send(method: string, params: Record<string, unknown> = {}) {
    return this.#cdp.send(method, params, this.#session);
  }

  /** Evaluate an expression with window.__phx available; retries once across a navigation. */
  async #eval<T>(expression: string): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const r = await this.#send("Runtime.evaluate", {
          expression: `(() => { ${PRELUDE}; return (${expression}); })()`,
          returnByValue: true,
          awaitPromise: true,
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "page script failed");
        return r.result?.value as T;
      } catch (err) {
        if (attempt >= 2 || !/context|destroyed|navigat|not found/i.test(String(err))) throw err;
        await settle(this, 3000);
      }
    }
  }

  async goto(url: string): Promise<void> {
    await this.#send("Page.navigate", { url });
    await settle(this);
  }

  snapshot(): Promise<PageSnapshot> {
    return this.#eval<PageSnapshot>("window.__phx.snapshot(120)");
  }

  element(ref: number): Promise<ElementInfo | null> {
    return this.#eval<ElementInfo | null>(`(() => { const el = window.__phx.find(${Number(ref)}); return el ? window.__phx.info(el) : null; })()`);
  }

  focused(): Promise<ElementInfo | null> {
    return this.#eval<ElementInfo | null>("(() => { const el = window.__phx.deepActive(); return el ? window.__phx.info(el) : null; })()");
  }

  async readyState(): Promise<string> {
    const r = await this.#send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
    return String(r.result?.value ?? "");
  }

  async click(ref: number): Promise<void> {
    const at = await this.#eval<{ x: number; y: number; covered?: string } | null>(`(() => {
      const el = window.__phx.find(${Number(ref)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      const ok = hit && (hit === el || el.contains(hit) || hit.contains(el) || (hit.shadowRoot && hit.shadowRoot.contains(el)));
      return ok ? { x, y } : { x, y, covered: hit ? window.__phx.clean(hit.innerText || hit.getAttribute('aria-label') || hit.tagName, 60) : 'something' };
    })()`);
    if (!at) throw new Error(`no element [${ref}] on the page any more; read the page again`);
    if (at.covered) throw new Error(`[${ref}] is covered by "${at.covered}" (maybe a pop-up); close it first`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.#send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    }
    await settle(this);
  }

  async type(ref: number, text: string, clear: boolean): Promise<void> {
    await this.click(ref);
    if (clear) {
      await this.#eval(`(() => {
        const el = window.__phx.find(${Number(ref)});
        if (el && 'select' in el) el.select();
        else if (el) { const s = getSelection(); const r = document.createRange(); r.selectNodeContents(el); s.removeAllRanges(); s.addRange(r); }
        return true;
      })()`);
      await this.#send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      await this.#send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    }
    await this.#send("Input.insertText", { text });
    await sleep(400); // let suggestion lists appear
  }

  async select(ref: number, option: string): Promise<string> {
    const chosen = await this.#eval<string | null>(`(() => {
      const el = window.__phx.find(${Number(ref)});
      if (!el || el.tagName !== 'SELECT') return null;
      const want = ${JSON.stringify(option.toLowerCase())};
      const opts = [...el.options];
      const o = opts.find((x) => x.text.trim().toLowerCase() === want) || opts.find((x) => x.value.toLowerCase() === want) ||
        opts.find((x) => x.text.toLowerCase().includes(want));
      if (!o) return '';
      el.value = o.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return o.text.trim();
    })()`);
    if (chosen === null) throw new Error(`[${ref}] isn't a drop-down list; click it and pick from the options instead`);
    if (!chosen) throw new Error(`no option "${option}" in [${ref}]`);
    await settle(this);
    return chosen;
  }

  async key(key: KeyName): Promise<void> {
    const base = { key, code: key, windowsVirtualKeyCode: KEY_CODES[key] };
    await this.#send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) });
    await this.#send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await settle(this);
  }

  async scroll(direction: "up" | "down"): Promise<void> {
    await this.#eval(`(window.scrollBy(0, ${direction === "down" ? "" : "-"}innerHeight * 0.8), true)`);
    await sleep(300);
  }

  async back(): Promise<void> {
    await this.#eval("(history.back(), true)");
    await settle(this);
  }

  async url(): Promise<string> {
    const r = await this.#send("Runtime.evaluate", { expression: "location.href", returnByValue: true });
    return String(r.result?.value ?? "");
  }

  async front(): Promise<void> {
    await this.#send("Page.bringToFront");
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait for the page to finish loading after an action (or give up quietly after a while). */
async function settle(page: CdpPage, maxMs = 10_000): Promise<void> {
  await sleep(350);
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      if ((await page.readyState()) === "complete") break;
    } catch {
      /* mid-navigation */
    }
    await sleep(250);
  }
  await sleep(250);
}
