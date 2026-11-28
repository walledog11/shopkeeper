import { WaitlistForm } from "./WaitlistForm";

// Verbatim: the agent's reply to this question on the demo store on
// 2026-11-28, asked from the dashboard's agent panel. Swap in a recording of a
// real approval on a phone once one is made, and keep the caption true.
const question = "What's waiting on me right now?";
const reply = `You've got 4 open tickets waiting:

1. Maya Ellison - order #1042, tracking hasn't moved in 5 days, asking if it's lost.
2. Devon Park - order #1051, duvet arrived with a 6-inch tear, wants a refund.
3. Rina Kobayashi - asking if framed prints ship to Canada and if duty applies.
4. Priya Raman - urgent, third email about order #1033, threatening a chargeback if not addressed today.

I'd flag Priya as the most urgent one. Want me to look into any of these or draft replies?`;

const linkClass =
  "underline decoration-[color:var(--m-line-strong)] underline-offset-4 transition-colors hover:decoration-[color:var(--m-ink)]";

export function Hero() {
  return (
    <section
      aria-labelledby="hero-heading"
      className="mx-auto grid max-w-6xl gap-12 px-5 pb-20 pt-12 sm:px-8 sm:pb-28 sm:pt-20 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] lg:gap-16"
    >
      <div>
        <h1 id="hero-heading" className="m-display max-w-[22ch] text-[clamp(2.25rem,3.9vw,3.25rem)] leading-[1.12]">
          Shopkeeper answers your store’s DMs and emails, and texts you before it refunds anyone.
        </h1>
        <p className="m-lede mt-6 max-w-xl text-[1.125rem]">
          It looks up the customer’s order in Shopify and replies in your voice when the answer is routine. Anything
          that changes an order or moves money comes to you first, as a text with the exact reply. You answer yes or
          no.
        </p>
        <div id="waitlist" className="mt-9 max-w-md scroll-mt-28">
          <WaitlistForm source="hero" />
        </div>
        <p className="mt-7 text-[14px] text-[color:var(--m-ink-3)]">
          Built by a Shopify seller of six years. <a href="#why" className={linkClass}>Why I built it</a>
        </p>
      </div>

      <figure className="self-start rounded-3xl border border-[color:var(--m-line-strong)] bg-[color:var(--m-bg)] p-5 sm:p-6">
        <div className="flex items-baseline justify-between gap-4 font-[family-name:var(--m-font-mono)] text-[12px] text-[color:var(--m-ink-3)]">
          <span>Shopkeeper · demo store</span>
          <span>Nov 28, 2026</span>
        </div>
        <div className="mt-5 flex flex-col gap-3 text-[15px] leading-relaxed">
          <p className="max-w-[85%] self-end rounded-2xl bg-[color:var(--m-ink)] px-4 py-2.5 text-[color:var(--m-on-dark)]">
            {question}
          </p>
          <p className="max-w-[94%] whitespace-pre-line rounded-2xl bg-[color:var(--m-bg-alt)] px-4 py-3 text-[color:var(--m-ink)]">
            {reply}
          </p>
        </div>
        <figcaption className="mt-5 border-t border-[color:var(--m-line)] pt-4 text-[13px] leading-relaxed text-[color:var(--m-ink-3)]">
          A real reply from Shopkeeper on our demo store, unedited. The customers are demo data.
        </figcaption>
      </figure>
    </section>
  );
}
