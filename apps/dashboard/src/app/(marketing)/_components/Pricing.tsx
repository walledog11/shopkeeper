import { PLANS } from "@/lib/billing/plans";
import { columnsClass, sectionClass } from "./section-layout";

// Every plan runs the whole product: `PLANS` sells conversations and seats only.
// Do not add a feature bullet here (decision 2026-08-19, `c558c788`).
export function Pricing() {
  return (
    <section id="pricing" aria-labelledby="pricing-heading" className={`${sectionClass} ${columnsClass}`}>
      <h2 id="pricing-heading" className="m-display m-h2">Pricing</h2>
      <div className="max-w-2xl">
        <p className="m-lede text-[1.0625rem]">
          Both plans include everything. You pay for conversations and seats, and a conversation is a new customer
          thread in a calendar month.
        </p>
        <dl className="mt-8 divide-y divide-[color:var(--m-line)] border-y border-[color:var(--m-line)]">
          {PLANS.map((plan) => (
            <div key={plan.tier} className="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-1 py-5">
              <dt className="text-[17px] font-medium text-[color:var(--m-ink)]">
                {plan.name}
                <span className="ml-3 font-normal tabular-nums text-[color:var(--m-ink-2)]">{plan.price} a month</span>
              </dt>
              <dd className="text-[15px] text-[color:var(--m-ink-2)]">{plan.limits.join(" · ")}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
