import { z } from "zod";
import { Tier } from "../policy/tiers.ts";
import { PhoenixBrowser } from "../web/chrome.ts";
import { CdpPage, type WebPage } from "../web/page.ts";
import { blockedSite, runWebSession } from "../web/session.ts";
import { defineTool } from "./types.ts";

type PageOpener = (phoenixHome: string) => Promise<WebPage>;

/** Opens a new tab in Phoenix's own browser. Tests swap in a fake page. */
let openPage: PageOpener = async (home) => {
  const browser = await PhoenixBrowser.get(home);
  return CdpPage.open(browser.cdp, await browser.newTab());
};

export function setWebPageOpener(opener: PageOpener): () => void {
  const before = openPage;
  openPage = opener;
  return () => {
    openPage = before;
  };
}

export const webAct = defineTool({
  name: "web_act",
  tier: Tier.Act,
  untrustedOutput: true,
  description:
    "Do a task on a website in Phoenix's own browser window (Chrome with a separate Phoenix profile): search, fill forms, " +
    "compare options, add to cart, fill a booking up to the payment page, send a message on WhatsApp Web. " +
    "Use this for any website; use screen_act only for Mac apps. Needs the user's approval to start; final steps " +
    "(send, submit, book) are approved again on the way. It never pays, never signs in and never fills passwords, OTPs or card details. " +
    "If a site needs the user signed in, they do that once in the Phoenix browser. Give a complete goal and, when you know it, the start URL.",
  schema: z.strictObject({
    goal: z.string().min(3).max(1500).describe("What to do, in full, including any text to send or type"),
    url: z.string().max(500).optional().describe("Where to start, e.g. https://www.irctc.co.in"),
  }),
  describe: (i) => `Use the web${i.url ? ` (${hostOf(i.url)})` : ""}: ${i.goal.length > 120 ? `${i.goal.slice(0, 117)}…` : i.goal}`,
  styleSample: (i) => {
    const quoted = /["“]([^"”]{2,600})["”]/.exec(i.goal)?.[1];
    const to = /\bto\s+([\p{L}][\p{L} .'-]{0,40}?)(?:\s+on\b|[.,]|$)/u.exec(i.goal)?.[1]?.trim();
    return quoted ? { subject: to ? `${to} (web)` : "web", text: quoted } : null;
  },
  async run(i, ctx) {
    if (i.url) {
      const why = blockedSite(i.url);
      if (why) throw new Error(why);
    }
    const model = ctx.session?.webModel?.();
    if (!model || !ctx.session) throw new Error("web control isn't available here (it needs Claude)");
    const page = await openPage(ctx.cfg.home);
    return runWebSession(i.goal, i.url, {
      page,
      vault: ctx.vault,
      model,
      confirm: ctx.session.confirm,
      signal: ctx.session.signal,
      onUsage: (m, u) => ctx.session?.recordUsage?.("web", m, u),
    });
  },
});

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 40);
  }
}
