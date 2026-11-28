import { MarketingFaq } from "./MarketingFaq";
import { columnsClass, sectionClass } from "./section-layout";

const faqs = [
  {
    q: "Do I need an iPhone?",
    a: "No. Everything works from the dashboard on any device. With iMessage you can also approve from your phone and get your morning text there.",
  },
  {
    q: "Which channels does it work with?",
    a: "Instagram direct messages and email. Shopify is where it looks up orders and makes changes.",
  },
  {
    q: "Will it send anything without my OK?",
    a: "Only what you allow. By default it answers routine questions on its own and waits for your yes on anything that changes an order or costs money. You can also have it show you every reply first.",
  },
  {
    q: "What if it doesn’t know the answer?",
    a: "It asks you instead of guessing. Save your answer, and it uses it the next time a customer asks.",
  },
  {
    q: "How is it different from a helpdesk?",
    a: "A helpdesk gives you a queue to work through. Shopkeeper works the queue: it answers what it can, prepares the rest and texts you when it needs a decision.",
  },
];

export function FAQ() {
  return (
    <section id="faq" aria-labelledby="faq-heading" className={`${sectionClass} ${columnsClass}`}>
      <h2 id="faq-heading" className="m-display m-h2">Questions</h2>
      <MarketingFaq items={faqs} variant="accordion" />
    </section>
  );
}
