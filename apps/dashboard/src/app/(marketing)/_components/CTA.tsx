import { WaitlistForm } from "./WaitlistForm";
import { columnsClass, sectionClass } from "./section-layout";

export function CTA() {
  return (
    <div className="m-chapter m-chapter--alt">
      <section aria-labelledby="cta-heading" className={`${sectionClass} ${columnsClass}`}>
        <div>
          <h2 id="cta-heading" className="m-display m-h2">Get early access</h2>
          <p className="m-lede mt-4 max-w-xl text-[1.0625rem]">We’re onboarding a few Shopify stores at a time.</p>
        </div>
        <div className="max-w-md lg:pt-3">
          <WaitlistForm source="footer" />
        </div>
      </section>
    </div>
  );
}
