import Image from "next/image";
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
    <section id="why" aria-labelledby="why-heading" className="relative isolate scroll-mt-16 overflow-hidden">
      <Image
        src="/atmosphere/footer-dawn.jpg"
        alt=""
        fill
        sizes="100vw"
        className="-z-20 object-cover object-[center_40%]"
      />
      {/* The night above fades into the morning sky. */}
      <div aria-hidden className="absolute inset-x-0 top-0 -z-10 h-60 bg-gradient-to-b from-[#241f45] via-[#241f45]/35 to-transparent" />
      <div className={`${sectionClass} ${columnsClass} items-start pt-64 sm:pt-72`}>
        <div className="lg:sticky lg:top-24">
          <h2 id="why-heading" className="m-eyebrow">Why I built it</h2>
          <p className="m-display mt-6 max-w-[16ch] text-[clamp(2rem,3.6vw,3rem)] leading-[1.1]">
            “A big part of my business was how I spoke to my customers.”
          </p>
        </div>
        <div className="rounded-[1.75rem] bg-[#fdfaf6]/90 p-7 shadow-[0_40px_90px_-50px_rgba(70,40,70,0.55)] ring-1 ring-black/[0.04] backdrop-blur-sm sm:p-10">
          <div className="space-y-5 font-[family-name:var(--m-font-display)] text-[1.1875rem] leading-[1.65] text-[color:var(--m-ink)] sm:text-[1.25rem]">
            {paragraphs.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
