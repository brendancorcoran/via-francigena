export function creditsTemplate(): string {
  return `
<section class="page-splash" aria-labelledby="credits-title">
      <div class="hero-watermark" aria-hidden="true">
        <img src="./assets/branding/watermark-crest-white.svg" alt="" width="220" height="212" loading="lazy" decoding="async" />
      </div>
      <div class="page-splash__inner">
        <div id="credits-breadcrumb"></div>
        <p class="eyebrow">Attribution</p>
        <h1 id="credits-title">Photo Credits</h1>
        <p class="lede">
          Landmark photographs on this site are sourced from
          <a href="https://commons.wikimedia.org/" target="_blank" rel="noopener noreferrer">Wikimedia Commons</a>
          and used under Creative Commons licences. Authors and licence details for every image — including the Home
          hero strip and all fifty stage photos — are listed below.
        </p>
      </div>
    </section>
    <main id="main" class="wrap credits-page">
      <div id="credits-fragment"></div>
    </main>
`;
}
