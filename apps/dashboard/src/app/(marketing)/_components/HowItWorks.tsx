import { Lanes } from "./Lanes";
import { columnsClass, sectionClass } from "./section-layout";

// Verbatim except the markdown bold a phone strips: one item of the agent's
// answer to "Draft replies to all my open tickets." on the demo store,
// 2026-11-28.
const excerpt =
  "Rina - couldn't draft this one. We don't have a knowledge base article on Canada shipping or duty, so I don't want to guess. Can you tell me whether framed prints ship to Canada and how duty is handled, so I can draft an accurate reply?";

export function HowItWorks() {
  return (
    <section id="how-it-works" aria-labelledby="how-heading" className={sectionClass}>
      <div className={columnsClass}>
        <h2 id="how-heading" className="m-display m-h2">How it works</h2>
        <div className="m-lede max-w-2xl space-y-4 text-[1.0625rem]">
          <p>
            Connect your Shopify store, your Instagram and your support email. Before every reply, Shopkeeper reads the
            customer’s order, its tracking and your store’s policies.
          </p>
          <p>
            When something needs you, it texts you on iMessage with the reply it wants to send and any change it wants
            to make. Reply yes, and it makes the change in Shopify and answers the customer. No iPhone? Everything works
            from the dashboard.
          </p>
        </div>
      </div>

      <Lanes className="mt-14 sm:mt-16" />

      <div className={`${columnsClass} mt-14 sm:mt-16`}>
        <div aria-hidden className="hidden lg:block" />
        <figure className="max-w-2xl border-l-2 border-[color:var(--m-line-strong)] pl-5 sm:pl-6">
          <blockquote className="text-[1.0625rem] leading-relaxed text-[color:var(--m-ink)]">{excerpt}</blockquote>
          <figcaption className="mt-3 text-[13px] leading-relaxed text-[color:var(--m-ink-3)]">
            When your policies don’t cover a question, it asks you instead of guessing. From a real reply on the demo
            store, after being asked to draft answers to every open ticket.
          </figcaption>
        </figure>
      </div>
    </section>
  );
}
