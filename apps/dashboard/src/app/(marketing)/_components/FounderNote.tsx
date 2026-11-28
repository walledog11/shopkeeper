import { columnsClass, sectionClass } from "./section-layout";

// The founder's own account, tidied but not rewritten. Unsigned until they
// choose to add a name.
const paragraphs = [
  "I’ve been selling on Shopify for over six years, the whole time while I was in school, without much time to put into the business.",
  "One summer my store went viral on TikTok. A flood of orders came in, and with them a huge number of customer service requests. Handling those on top of a full class load became a lot.",
  "Hiring someone didn’t seem right. A big part of my business was how I spoke to my customers and how good my customer service was, and I couldn’t afford a VA who wasn’t up to my standard.",
  "So I started taking customer service more seriously, and built a system that keeps me in charge of all of it while cutting the work I do by hand by 95%, without losing my brand’s voice. That system is Shopkeeper.",
];

export function FounderNote() {
  return (
    <div className="m-chapter m-chapter--alt">
      <section id="why" aria-labelledby="why-heading" className={`${sectionClass} ${columnsClass}`}>
        <h2 id="why-heading" className="m-display m-h2">Why I built it</h2>
        <div className="max-w-[38rem] space-y-5 font-[family-name:var(--m-font-display)] text-[1.1875rem] leading-[1.65] text-[color:var(--m-ink)] sm:text-[1.25rem]">
          {paragraphs.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </div>
      </section>
    </div>
  );
}
