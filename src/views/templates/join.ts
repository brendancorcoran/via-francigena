export function joinTemplate(): string {
  return `
<style>
      .join-hero {
        padding: 2rem 0 1rem;
      }
      .join-grid {
        display: grid;
        gap: 1.25rem;
        margin-bottom: 2.5rem;
      }
      @media (min-width: 880px) {
        .join-grid {
          grid-template-columns: 1.2fr 0.8fr;
        }
      }
      .join-card {
        background: var(--paper);
        border: 1px solid var(--line);
        border-radius: var(--radius);
        padding: 1.25rem 1.35rem;
        box-shadow: var(--shadow);
      }
      .join-card ol,
      .join-card ul {
        padding-left: 1.2rem;
      }
      .join-card li {
        margin-bottom: 0.65rem;
      }
      .contact-box {
        display: grid;
        gap: 0.75rem;
      }
      .email-row {
        display: flex;
        flex-wrap: wrap;
        gap: 0.5rem;
        align-items: center;
      }
      #contact-email {
        font-family: var(--font-body);
        font-weight: 700;
        color: var(--color-accent-dark);
        word-break: break-all;
      }
      #copy-email {
        min-height: var(--touch);
        min-width: 10rem;
      }
    </style>
<section class="page-splash" aria-labelledby="join-title">
      <div class="hero-watermark" aria-hidden="true">
        <img src="./assets/branding/watermark-crest-white.svg" alt="" width="220" height="212" loading="lazy" decoding="async" />
      </div>
      <div class="page-splash__inner">
        <div id="join-breadcrumb"></div>
        <p class="eyebrow">Aigle to Rome</p>
        <h1 id="join-title">How to Join</h1>
        <p class="lede">
          This walk is designed as a flexible drop-in, drop-out journey. Join for one stage, a few
          days, or the entire route. You choose where to begin and when to leave.
        </p>
      </div>
    </section>
    <main id="main" class="wrap">
      <div class="join-grid" style="margin-top: 1.5rem">
        <section class="join-card" aria-labelledby="steps-title">
          <h2 id="steps-title">Steps</h2>
          <ol>
            <li>
              Browse the itinerary and choose your stages and dates. Each stage page contains the
              approximate distance and elevation change, along with a difficulty rating from “Easy”
              to “Very Demanding”. Consider honestly your physical fitness and ability.
            </li>
            <li>
              Join the WhatsApp group and/or send an email to
              <a href="mailto:OLWViaFrancigena@proton.me">OLWViaFrancigena@proton.me</a>
              with your intended dates of participation.
            </li>
            <li>
              Arrange travel to and from your chosen start and end-points. There are some limited
              suggestions on each stage page. If you require any assistance with this, please enquire
              on the WhatsApp group.
            </li>
            <li>
              Arrange your accommodation.
              <p>
                <strong>IMPORTANT:</strong> You are responsible for arranging your own
                accommodation!
              </p>
              <p>
                Due to the drop-in – drop-out nature of this pilgrimage it is not practical to
                arrange accommodation centrally. Please consider booking in advance, and pay
                attention to the distance of accommodation from the walking route, as this could
                substantially alter your daily walk! If you choose not to book in advance and rely
                on “on the day” pilgrim facilities consider having a back-up plan, as many of these
                spaces fill up rapidly with the quickest walkers! Suggestions for inexpensive
                options appear on each stage page where known (checked Oct–Dec 2026; prices and
                availability may have changed). Please feel free to use the WhatsApp group to
                arrange shared accommodation or group bookings where possible.
              </p>
            </li>
          </ol>
        </section>

        <aside class="join-card contact-box" aria-labelledby="contact-title">
          <h2 id="contact-title">Contact</h2>
          <a
            class="btn btn-primary"
            href="https://chat.whatsapp.com/Gcf1jzwKEqG2m1DYR3qqO0"
            target="_blank"
            rel="noopener noreferrer"
          >
            Join the WhatsApp group
          </a>
          <a class="btn btn-secondary" href="mailto:OLWViaFrancigena@proton.me">
            Email OLWViaFrancigena@proton.me
          </a>
          <div class="email-row">
            <span id="contact-email">OLWViaFrancigena@proton.me</span>
            <button class="btn btn-ghost" type="button" id="copy-email">Copy email address</button>
          </div>
          <p class="muted" id="copy-status" role="status" aria-live="polite"></p>
          <p class="muted" style="margin: 0">
            Prefer the map first?
            <a href="./route.html">Explore stages and dates</a>
            or
            <a href="./planner.html">plan a custom leg</a>.
          </p>
        </aside>
      </div>

      <section class="join-card" aria-labelledby="prep-title" style="margin-bottom: 3rem">
        <h2 id="prep-title">Useful preparation</h2>
        <p>
          N.B. Whilst we are attempting to provide some support and coordination for pilgrims joining
          along the way, please be aware that you remain responsible for making your own
          arrangements for travel, food, drink, and accommodation.
        </p>
        <ul>
          <li>Wear in your walking shoes and test your pack before joining.</li>
          <li>
            If you are not used to walking long distances with a pack, schedule some practice hikes
            well in advance, and get a feel for what you are signing yourself up for.
          </li>
          <li>Book accommodation early in popular towns and at weekends.</li>
          <li>Plan ahead for weather, transport, accommodation and rest days.</li>
          <li>
            Consider whether you will need a baggage transport service, or transport to and from
            your accommodation at the end of the day, and make arrangements ahead of time.
          </li>
          <li>
            Consider carrying more than one payment option as services may be limited, especially in
            more rural locations.
          </li>
          <li>
            Consider whether you will carry your own bedding / sleeping bag / liner as many hostels
            do not include bedding, or do so at a surcharge.
          </li>
          <li>When planning, allow extra time for local trains, buses and transfers.</li>
          <li>Carry route information, a charged phone and emergency contact details.</li>
          <li>Carry a personal first aid kit, and research how to manage blisters whilst hiking.</li>
          <li>
            If you have any medical conditions, ensure you have an adequate supply of your necessary
            medications, have a plan in case of deterioration, and make sure that another hiker is
            aware of your condition, and how to respond in an emergency.
          </li>
        </ul>
      </section>
    </main>
`;
}
