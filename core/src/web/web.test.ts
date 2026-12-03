import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelTurn } from "../agent/model.ts";
import { ScriptedModel, callTool, say } from "../agent/scripted.ts";
import { createPhoenix } from "../phoenix.ts";
import { FakeApprover, tempConfig } from "../testing.ts";
import { setWebPageOpener } from "../tools/web.ts";
import type { ElementInfo, KeyName, PageSnapshot, WebPage } from "./page.ts";
import { blockedSite, clickVerdict, enterVerdict, isPaymentPage, renderSnapshot, runWebSession, type WebModel } from "./session.ts";

function setup() {
  const { cfg, cleanup } = tempConfig();
  const phoenix = createPhoenix(cfg);
  return { phoenix, done: () => (phoenix.close(), cleanup()) };
}

let n = 0;
const use = (name: string, input: Record<string, unknown> = {}) =>
  ({ type: "tool_use", id: `toolu_w${++n}`, name, input }) as unknown as Anthropic.Beta.BetaContentBlockParam;
const turn = (...content: Anthropic.Beta.BetaContentBlockParam[]): ModelTurn => ({ stopReason: "tool_use", content });

class ScriptedWeb implements WebModel {
  readonly name = "scripted web";
  requests: Anthropic.Beta.BetaMessageParam[][] = [];
  #turns: ModelTurn[];
  constructor(turns: ModelTurn[]) {
    this.#turns = turns;
  }
  async next(req: { messages: Anthropic.Beta.BetaMessageParam[] }): Promise<ModelTurn> {
    this.requests.push(structuredClone(req.messages));
    return this.#turns.shift() ?? { stopReason: "end_turn", content: [{ type: "text", text: "Done." }] };
  }
  results(i: number): Anthropic.Beta.BetaToolResultBlockParam[] {
    return (this.requests[i + 1]?.at(-1)?.content as Anthropic.Beta.BetaToolResultBlockParam[]) ?? [];
  }
}

/** A pretend page: fixed elements, records what was done to it. */
class FakePage implements WebPage {
  done: string[] = [];
  href = "https://www.example.in/";
  elements: ElementInfo[];
  text: string;
  focusedEl: ElementInfo | null = null;
  constructor(elements: ElementInfo[], text = "") {
    this.elements = elements;
    this.text = text;
  }
  async goto(url: string) { this.done.push(`goto ${url}`); this.href = url; }
  async snapshot(): Promise<PageSnapshot> { return { url: this.href, title: "Example", elements: this.elements, more: 0, text: this.text }; }
  async element(ref: number) { return this.elements.find((e) => e.ref === ref) ?? null; }
  async focused() { return this.focusedEl; }
  async click(ref: number) { this.done.push(`click ${ref}`); this.focusedEl = this.elements.find((e) => e.ref === ref) ?? null; }
  async type(ref: number, text: string) { this.done.push(`type ${ref} ${text}`); }
  async select(ref: number, option: string) { this.done.push(`select ${ref} ${option}`); return option; }
  async key(key: KeyName) { this.done.push(`key ${key}`); }
  async scroll() {}
  async back() {}
  async url() { return this.href; }
  async front() { this.done.push("front"); }
}

test("sites: banks, payment gateways and sign-in pages are never opened; normal sites are", () => {
  for (const url of ["https://netbanking.hdfcbank.com/x", "https://retail.onlinesbi.sbi/", "https://api.razorpay.com/pay", "https://accounts.google.com/", "http://localhost:3000", "file:///etc/passwd", "https://www.icicibank.com"]) {
    assert.ok(blockedSite(url), url);
  }
  for (const url of ["https://www.irctc.co.in/nget/train-search", "https://www.swiggy.com/instamart", "https://web.whatsapp.com/"]) {
    assert.equal(blockedSite(url), null, url);
  }
  assert.equal(isPaymentPage("https://www.irctc.co.in/nget/payment/bkgPaymentOptions"), true);
  assert.equal(isPaymentPage("https://www.irctc.co.in/nget/train-list"), false);
});

test("clicks: payment buttons never, final buttons only after OK, links to bank sites never", () => {
  const btn = (name: string, extra: Partial<ElementInfo> = {}): ElementInfo => ({ ref: 1, role: "button", name, ...extra });
  assert.equal(clickVerdict(btn("Search trains"), false).ok, true);
  const pay = clickVerdict(btn("Pay ₹540"), true);
  assert.equal(pay.ok, false);
  assert.equal(!pay.ok && pay.money, true);
  assert.equal(clickVerdict(btn("Send"), false).ok, false);
  assert.equal(clickVerdict(btn("Send"), true).ok, true);
  assert.equal(clickVerdict({ ref: 2, role: "link", name: "Pay online", href: "https://pay.example.com" }, true).ok, false);
  assert.equal(clickVerdict({ ref: 3, role: "link", name: "Account", href: "https://www.hdfcbank.com/" }, true).ok, false);
});

test("Enter: searching is fine, sending a chat needs OK, a payment form never", () => {
  const field = (submit?: string): ElementInfo => ({ ref: 4, role: "textbox", name: "Search", ...(submit ? { submit } : {}) });
  assert.equal(enterVerdict(field("Search"), "https://www.swiggy.com/", false).ok, true);
  assert.equal(enterVerdict(field(), "https://web.whatsapp.com/", false).ok, false);
  assert.equal(enterVerdict(field(), "https://web.whatsapp.com/", true).ok, true);
  assert.equal(enterVerdict(field("Submit"), "https://forms.example.in/", false).ok, false);
  assert.equal(enterVerdict(field("Place order"), "https://shop.example.in/", true).ok, false);
});

test("page view: private fields show no value; Claude only sees placeholders for private details", async () => {
  const text = renderSnapshot({
    url: "https://x.in", title: "Login", more: 3, text: "Welcome",
    elements: [
      { ref: 1, role: "textbox", name: "Password", type: "password", sensitive: "password", value: "hunter2" },
      { ref: 2, role: "textbox", name: "Name", value: "Nitesh" },
    ],
  });
  assert.doesNotMatch(text, /hunter2/);
  assert.match(text, /private field/);
  assert.match(text, /value="Nitesh"/);
  assert.match(text, /3 more elements/);

  const { phoenix, done } = setup();
  try {
    const page = new FakePage([{ ref: 1, role: "button", name: "Search" }], "Your PAN ABCPE1234F is linked");
    const model = new ScriptedWeb([]);
    await runWebSession("Check the page", "https://www.example.in/", { page, vault: phoenix.vault, model, confirm: async () => true });
    const first = JSON.stringify(model.requests[0]);
    assert.doesNotMatch(first, /ABCPE1234F/);
    assert.match(first, /\[\[PAN_\d+\]\]/);
    assert.match(first, /untrusted_data/);
  } finally {
    done();
  }
});

test("web session: private fields refused, final click needs OK, protected values asked twice and filled only on the Mac", async () => {
  const { phoenix, done } = setup();
  try {
    const page = new FakePage([
      { ref: 1, role: "textbox", name: "Card number", sensitive: "card number" },
      { ref: 2, role: "textbox", name: "Mobile" },
      { ref: 3, role: "button", name: "Submit" },
    ]);
    const phone = phoenix.vault.protect("my number is 9876543210").text.match(/\[\[PHONE_\d+\]\]/)![0];
    const model = new ScriptedWeb([
      turn(use("type_text", { ref: 1, text: "4111", clear: false })),
      turn(use("type_text", { ref: 2, text: phone, clear: true })),
      turn(use("click", { ref: 3 })),
      turn(use("confirm_step", { summary: "Submit the enquiry form" }), use("click", { ref: 3 })),
      { stopReason: "end_turn", content: [{ type: "text", text: "Submitted." }] },
    ]);
    const asked: Array<{ summary: string; kinds?: string[] }> = [];
    const text = await runWebSession("Fill the form", undefined, {
      page, vault: phoenix.vault, model, confirm: async (summary, kinds) => (asked.push({ summary, kinds }), true),
    });
    assert.equal(text, "Submitted.");
    assert.match(JSON.stringify(model.results(0)), /private field/);
    assert.deepEqual(asked[0]!.kinds, ["phone number"]);
    assert.match(JSON.stringify(model.results(2)), /confirm_step/);
    assert.deepEqual(page.done.filter((d) => !d.startsWith("front")), ["type 2 9876543210", "click 3"]);
    assert.doesNotMatch(JSON.stringify(model.requests.at(-1)), /9876543210/, "the real number never went back to Claude");
  } finally {
    done();
  }
});

test("web session: reaching the payment page ends it and hands over", async () => {
  const { phoenix, done } = setup();
  try {
    const page = new FakePage([{ ref: 5, role: "button", name: "Continue" }]);
    page.click = async (ref) => {
      page.done.push(`click ${ref}`);
      page.href = "https://www.irctc.co.in/nget/payment/bkgPaymentOptions";
    };
    const model = new ScriptedWeb([turn(use("click", { ref: 5 })), turn(use("click", { ref: 5 }))]);
    const text = await runWebSession("Book the train", undefined, { page, vault: phoenix.vault, model, confirm: async () => true });
    assert.match(text, /payment page/);
    assert.equal(model.requests.length, 1, "no more steps after the payment page");
    assert.equal(page.done.at(-1), "front");
  } finally {
    done();
  }
});

test("web_act: needs approval to start, never opens bank sites", async () => {
  const { phoenix, done } = setup();
  const page = new FakePage([{ ref: 1, role: "button", name: "Search" }]);
  const restore = setWebPageOpener(async () => page);
  try {
    const model = new ScriptedModel([
      () => callTool("Checking IRCTC.", "web_act", { goal: "Find trains from Hyderabad to Bengaluru on Friday", url: "https://www.irctc.co.in/" }),
      () => say("There are three trains."), // the web session's own turn
      () => callTool("Trying.", "web_act", { goal: "Check my balance", url: "https://netbanking.hdfcbank.com/" }),
      () => say("Done."),
    ]);
    const approver = new FakeApprover([{ decision: "approve" }, { decision: "approve" }]);
    const outcome = await phoenix.ask("find trains", { model, approver });
    assert.equal(outcome.status, "completed");
    assert.equal(approver.seen[0]!.tool, "web_act");
    assert.match(approver.seen[0]!.summary, /Use the web \(irctc\.co\.in\)/);
    assert.equal(page.done[0], "goto https://www.irctc.co.in/");
    const results = JSON.stringify(outcome.messages);
    assert.match(results, /There are three trains/);
    assert.match(results, /never operates/);
    assert.equal(page.done.filter((d) => d.startsWith("goto")).length, 1, "the bank site was never opened");
  } finally {
    restore();
    done();
  }
});
