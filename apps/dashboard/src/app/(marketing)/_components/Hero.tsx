import Image from "next/image";
import { Store } from "lucide-react";
import { WaitlistForm } from "./WaitlistForm";

// Verbatim: the agent's reply to this question on the demo store on
// 2026-11-28, asked from the dashboard's agent panel; over iMessage the same
// text arrives as is. Swap in a recording of a real approval on a phone once one
// is made, and keep the caption true.
const question = "What's waiting on me right now?";
const reply = `You've got 4 open tickets waiting:

1. Maya Ellison - order #1042, tracking hasn't moved in 5 days, asking if it's lost.
2. Devon Park - order #1051, duvet arrived with a 6-inch tear, wants a refund.
3. Rina Kobayashi - asking if framed prints ship to Canada and if duty applies.
4. Priya Raman - urgent, third email about order #1033, threatening a chargeback if not addressed today.

I'd flag Priya as the most urgent one. Want me to look into any of these or draft replies?`;

const worksWith = [
  { src: "/logos/shopify.svg", alt: "Shopify", width: 16, height: 18 },
  { src: "/logos/instagram-logo.png", alt: "Instagram", width: 18, height: 18 },
  { src: "/logos/gmail.png", alt: "Gmail", width: 18, height: 18 },
  { src: "/logos/imessage.svg", alt: "iMessage", width: 18, height: 18 },
] as const;

const linkClass =
  "underline decoration-[color:var(--m-line-strong)] underline-offset-4 transition-colors hover:text-[color:var(--m-ink)] hover:decoration-[color:var(--m-ink)]";

function ReplyOnPhone() {
  return (
    <figure className="mx-auto w-full max-w-[22rem] lg:mr-0">
      <div className="rounded-[3.1rem] bg-[#0b0b0d] p-[11px] shadow-[0_60px_120px_-40px_rgba(0,0,0,0.9),0_0_0_1px_rgba(255,255,255,0.08)]">
        <div className="relative overflow-hidden rounded-[2.5rem] bg-white text-[#0b0b0d]">
          <span aria-hidden className="absolute left-1/2 top-2.5 h-[26px] w-[96px] -translate-x-1/2 rounded-full bg-black" />
          <div className="flex flex-col items-center gap-1.5 border-b border-black/[0.06] bg-[#f6f6f8] px-4 pb-3 pt-12">
            <span className="grid size-11 place-items-center rounded-full bg-[#1b1a19] text-white">
              <Store className="size-5" strokeWidth={1.75} aria-hidden />
            </span>
            <span className="text-[12px] font-medium">Shopkeeper</span>
          </div>
          <div className="flex flex-col gap-2 px-3 pb-6 pt-3 text-[14px] leading-[1.38]">
            <p className="text-center text-[11px] text-[#8e8e93]">iMessage · Today</p>
            <p className="max-w-[80%] self-end rounded-[18px] bg-[#0a84ff] px-3.5 py-2 text-white">{question}</p>
            <p className="max-w-[90%] self-start whitespace-pre-line rounded-[18px] bg-[#e9e9eb] px-3.5 py-2.5">{reply}</p>
          </div>
        </div>
      </div>
      <figcaption className="mx-auto mt-5 max-w-[19rem] text-center text-[12.5px] leading-relaxed text-[color:var(--m-ink-3)]">
        A real reply from Shopkeeper on our demo store, unedited. The customers are demo data.
      </figcaption>
    </figure>
  );
}

export function Hero() {
  return (
    <section aria-labelledby="hero-heading" data-nav-dark className="m-night -mt-14 pt-14">
      <span aria-hidden className="m-night-stars" />
      <div className="mx-auto grid max-w-6xl items-center gap-16 px-5 pb-24 pt-14 sm:px-8 sm:pb-32 sm:pt-20 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
        <div>
          <p className="m-eyebrow">For Shopify stores run by one person</p>
          <h1 id="hero-heading" className="m-display mt-7 max-w-[16ch] text-[clamp(2.6rem,4.6vw,3.9rem)] leading-[1.05]">
            Answers your store’s DMs while you sleep. Texts you before it refunds anyone.
          </h1>
          <p className="m-lede mt-7 max-w-xl text-[1.125rem] sm:text-[1.1875rem]">
            Shopkeeper reads the customer’s order in Shopify and replies in your voice. Refunds, cancellations and
            order changes come to you as a text with the exact reply, and wait for your yes.
          </p>
          <div id="waitlist" className="mt-10 max-w-md scroll-mt-28">
            <WaitlistForm source="hero" dark />
          </div>
          <div className="mt-9 flex flex-col gap-3 text-[13px] text-[color:var(--m-ink-3)] sm:flex-row sm:items-center sm:gap-7">
            <span className="flex items-center gap-2.5">
              Works with
              {worksWith.map((logo) => (
                <Image key={logo.alt} src={logo.src} alt={logo.alt} title={logo.alt} width={logo.width} height={logo.height} />
              ))}
            </span>
            <span>
              Built by a Shopify seller of six years. <a href="#why" className={linkClass}>Why I built it</a>
            </span>
          </div>
        </div>
        <ReplyOnPhone />
      </div>
    </section>
  );
}
