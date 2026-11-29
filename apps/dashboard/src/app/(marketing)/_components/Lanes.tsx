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

const toneClass = {
  auto: { label: "bg-[#e2efe6] text-[#21593a]", dot: "bg-[#2f7a4a]", rule: "border-[#2f7a4a]" },
  ask: { label: "bg-[#fbebd6] text-[#84500a]", dot: "bg-[#b0690a]", rule: "border-[#b0690a]" },
  you: { label: "bg-[#ebe9e6] text-[#3f3c38]", dot: "bg-[#57534e]", rule: "border-[#57534e]" },
} as const;

/** What it does alone, what waits for the merchant, and what it never does. */
export function Lanes({ className }: { className?: string }) {
  return (
    <div className={cn("grid gap-12 md:grid-cols-3 md:gap-8", className)}>
      {lanes.map((lane) => (
        <div key={lane.tone} className={cn("border-t-2 pt-5", toneClass[lane.tone].rule)}>
          <h3 className={cn("inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-medium", toneClass[lane.tone].label)}>
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", toneClass[lane.tone].dot)} />
            {lane.title}
          </h3>
          <ul className="mt-3 divide-y divide-[color:var(--m-line)]">
            {lane.items.map((item) => (
              <li key={item} className="py-3.5 text-[15px] leading-relaxed text-[color:var(--m-ink)]">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
