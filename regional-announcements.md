# Regional dealer announcements — phase 1

**Draft/preview only. No email or external event writes.** The admin dashboard's New Show Emails link is available to Steve's existing organizer group. A preview can be generated for an upcoming RSVP-enabled show; nothing is sent automatically or retroactively. John's separate organizer group is intentionally not enabled until its own consent/list scope is confirmed.

## Routing

- VA -> VA, MD, NC (overlapping groups); MD -> MD, VA; NC -> NC, VA
- NJ or NY -> NJ, NY (including Buffalo, Rochester, Batavia)
- PA -> PA; a named South Street Record Riot -> PA, NJ
- CT or MA -> CT, MA; OH -> OH; any other recognized state -> same state
- Missing/unknown state, conflicting duplicate state, invalid email, suppressed IDs and explicit Steve list opt-outs are excluded. Multiple identical emails are deduplicated. No marketing subscriber is inferred from an RSVP.

## Brevo read-only connection

The existing transactional SMTP settings stay untouched. Configure `BREVO_MARKETING_API_KEY` and `BREVO_DEALER_MARKETING_LIST_ID` **only after** reviewing the list's marketing consent and confirming the correct dealer list in Brevo. Store credentials in Heroku config, never GitHub. The preview performs paginated GETs against the configured list, intersects with VinylSteve regional matches, and excludes contacts unless `emailBlacklisted` is explicitly false. The page fails closed when the list cannot be verified. The API key is never sent to the browser or logged.

## Publication readiness

The checklist stores HTTPS event links in a separate Mongo collection; admin verifies Eventbrite, Facebook and Record Show Mania pages manually in phase 1. The checklist is confirmation by an administrator, not proof from provider APIs. The preview also checks actual VinylSteve RSVP availability and positive table counts. It displays aggregate counts only; no dealer email addresses are returned in the UI. No old shows trigger automatically.

## Phase 2 before activation

1. Confirm the correct existing Brevo dealer marketing list and consent; test read-only audience counts with Steve. Resolve unknown states without guessing.
2. Inspect authorized Eventbrite and Meta access and Record Show Mania publishing workflow. Prefer recording the external IDs and verified publication events from the existing creation workflow. Do not rely on title-only matching. Use stable VinylSteve show IDs and verify date/city/venue before recording publication. Persist the three verified timestamps. Mark rollout date; do not enqueue already existing events. Add duplicate-safe unique show announcement key and durable delivery states, and a separation between draft, approved, scheduled/sent, and uncertain delivery. No automatic retry after an ambiguous send.
3. Implement marketing campaign draft creation via Brevo's marketing API with current subscription/blacklist checks, a valid unsubscribe footer, sender verification, and explicit approval. Review intended audience, content, and actual date immediately before enabling. Use a narrowly scoped, consented segment/list and avoid mutating the master list. Never use transactional SMTP to bypass marketing subscription preferences.
4. Send a controlled test only after approval. Enable automatic delivery only after end-to-end tests, operator sign-off and documented exception handling. Cancellation or sold-out state blocks before actual transmission. Keep delivery and audit history; never send a second announcement automatically for an edited show.

Tests: `node --test test/regional-announcements.test.js`.
