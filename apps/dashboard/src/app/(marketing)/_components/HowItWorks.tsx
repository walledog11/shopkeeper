import Image from "next/image";
import { Store } from "lucide-react";
import { Lanes } from "./Lanes";
import { columnsClass, sectionClass } from "./section-layout";

// Verbatim except the markdown bold a phone strips: one item of the agent's
// answer to "Draft replies to all my open tickets." on the demo store,
// 2026-11-28.
const excerpt =
  "Rina - couldn't draft this one. We don't have a knowledge base article on Canada shipping or duty, so I don't want to guess. Can you tell me whether framed prints ship to Canada and how duty is handled, so I can draft an accurate reply?";

export function HowItWorks() {
  return (
    <section id="how-it-works" aria-labelledby="how-heading" className="relative isolate scroll-mt-16 overflow-hidden">
      <Image src="/atmosphere/paper.webp" alt="" fill sizes="100vw" className="-z-20 object-cover" />
      <div aria-hidden className="absolute inset-0 -z-10 bg-[#faf6f0]/80" />
      <div className={sectionClass}>
        <div className={columnsClass}>
          <div>
            <p className="m-eyebrow">How it works</p>
            <h2 id="how-heading" className="m-display m-h2 mt-5 max-w-[13ch]">It answers what it can, and texts you the rest.</h2>
          </div>
          <div className="m-lede max-w-2xl space-y-4 text-[1.0625rem] lg:pt-12">
            <p>
              Connect your Shopify store, your Instagram and your support email. Before every reply, Shopkeeper reads
              the customer’s order, its tracking and your store’s policies.
            </p>
            <p>
              When something needs you, it texts you on iMessage with the reply it wants to send and any change it
              wants to make. Reply yes, and it makes the change in Shopify and answers the customer. No iPhone?
              Everything works from the dashboard.
            </p>
          </div>
        </div>

        <Lanes className="mt-16" />

        <div className={`${columnsClass} mt-16`}>
          <div aria-hidden className="hidden lg:block" />
          <figure className="max-w-xl">
            <div className="flex items-center gap-2 text-[12.5px] font-medium text-[color:var(--m-ink-2)]">
              <span className="grid size-6 place-items-center rounded-full bg-[#1b1a19] text-white">
                <Store className="size-3.5" strokeWidth={2} aria-hidden />
              </span>
              Shopkeeper
            </div>
            <blockquote className="mt-2.5 rounded-[1.4rem] rounded-tl-md bg-[#e9e9eb] px-4 py-3 text-[15.5px] leading-relaxed text-[#0b0b0d]">
              {excerpt}
            </blockquote>
            <figcaption className="mt-3 text-[13px] leading-relaxed text-[color:var(--m-ink-3)]">
              When your policies don’t cover a question, it asks you instead of guessing. A real reply on the demo
              store, after being asked to draft answers to every open ticket.
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
}
