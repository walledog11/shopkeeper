import type { Metadata } from "next";
import { Navbar } from "./_components/Navbar";
import { Hero } from "./_components/Hero";
import { FounderNote } from "./_components/FounderNote";
import { HowItWorks } from "./_components/HowItWorks";
import { Pricing } from "./_components/Pricing";
import { FAQ as Faq } from "./_components/FAQ";
import { CTA as Cta } from "./_components/CTA";
import { Footer } from "./_components/Footer";

// Title, description and the link preview are the site defaults in the root layout.
export const metadata: Metadata = {
  alternates: { canonical: "/" },
};

export default function Home() {
  return (
    <main className="relative">
      <Navbar />
      <Hero />
      <FounderNote />
      <HowItWorks />
      <div className="border-t border-[color:var(--m-line)]">
        <Pricing />
      </div>
      <div className="border-t border-[color:var(--m-line)]">
        <Faq />
      </div>
      <Cta />
      <Footer />
    </main>
  );
}
