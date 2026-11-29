import { PLANS } from "@/lib/billing/plans";
import { cn } from "@/lib/ui/cn";
import { columnsClass, sectionClass } from "./section-layout";

// Every plan runs the whole product: `PLANS` sells conversations and seats only.
// Do not add a feature bullet here (decision 2026-08-19, `c558c788`).
export function Pricing() {
  return (
    <section id="pricing" aria-labelledby="pricing-heading" className={`${sectionClass} ${columnsClass}`}>
      <div>
        <p className="m-eyebrow">Pricing</p>
        <h2 id="pricing-heading" className="m-display m-h2 mt-5">Both plans include everything.</h2>
        <p className="m-lede mt-5 max-w-sm text-[1.0625rem]">
          You pay for conversations and seats. A conversation is a new customer thread in a calendar month.
        </p>
      </div>
      <div className="grid gap-12 sm:grid-cols-2 sm:gap-8 lg:pt-12">
        {PLANS.map((plan) => (
          <div
            key={plan.tier}
            className={cn(
              "border-t-2 pt-6",
              plan.tier === "pro" ? "border-[color:var(--m-accent)]" : "border-[color:var(--m-ink)]",
            )}
          >
            <p className="font-[family-name:var(--m-font-mono)] text-[12px] uppercase tracking-[0.08em] text-[color:var(--m-ink-2)]">
              {plan.name}
            </p>
            <p className="mt-4 flex items-baseline gap-1.5">
              <span className="m-display text-[clamp(3.25rem,5vw,4.25rem)] leading-none">{plan.price}</span>
              <span className="text-[15px] text-[color:var(--m-ink-3)]">/month</span>
            </p>
            <ul className="mt-6 space-y-2 text-[15px] text-[color:var(--m-ink-2)]">
              {plan.limits.map((limit) => (
                <li key={limit}>{limit}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
