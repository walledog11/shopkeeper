import { WaitlistForm } from "./WaitlistForm";
import { columnsClass, sectionClass } from "./section-layout";

export function CTA() {
  return (
    <section aria-labelledby="cta-heading" data-nav-dark className="m-night m-night--deep">
      <span aria-hidden className="m-night-stars" />
      <div className={`${sectionClass} ${columnsClass}`}>
        <div>
          <h2 id="cta-heading" className="m-display m-h2">Get early access</h2>
          <p className="m-lede mt-4 max-w-xl text-[1.0625rem]">We’re onboarding a few Shopify stores at a time.</p>
        </div>
        <div className="max-w-md lg:pt-3">
          <WaitlistForm source="footer" dark />
        </div>
      </div>
    </section>
  );
}
