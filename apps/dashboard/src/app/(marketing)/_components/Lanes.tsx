import { cn } from "@/lib/ui/cn";

// The lanes are `decideAutonomy` in the default tier; "Never" is
// the compensation caps (`compensation_over_cap`), the claimed-approval
// escalation (`forwarded_prompt_injection`) and approval binding to the exact
// proposal (agent-runtime "Approval binding").
const lanes = [
  {
    tone: "auto",
    title: "On its own",
    items: [
      "Looks up orders, tracking and stock",
      "Answers from your policies and pages",
      "Asks a customer which order, for a photo, or for the email or zip on an order",
    ],
  },
  {
    tone: "ask",
    title: "Only with your yes",
    items: [
      "Changes an order or its shipping address",
      "Cancels or refunds an order",
      "Opens a return or an exchange, or sends a gift card",
    ],
  },
  {
    tone: "you",
    title: "Never",
    items: [
      "Goes over your refund limits, even with your approval",
      "Takes a customer’s word that you already approved something",
      "Runs anything other than what you approved",
    ],
  },
] as const;

const dotClass = {
  auto: "bg-[color:var(--m-good)]",
  ask: "bg-[#b0690a]",
  you: "bg-[color:var(--m-ink-2)]",
} as const;

/** What it does alone, what waits for the merchant, and what it never does. */
export function Lanes({ className }: { className?: string }) {
  return (
    <div className={cn("grid gap-10 md:grid-cols-3 md:gap-8", className)}>
      {lanes.map((lane) => (
        <div key={lane.tone}>
          <h3 className="flex items-center gap-2.5 border-b border-[color:var(--m-ink)] pb-3 text-[15px] font-medium text-[color:var(--m-ink)]">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dotClass[lane.tone])} />
            {lane.title}
          </h3>
          <ul className="divide-y divide-[color:var(--m-line)]">
            {lane.items.map((item) => (
              <li key={item} className="py-3.5 text-[15px] leading-relaxed text-[color:var(--m-ink-2)]">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
