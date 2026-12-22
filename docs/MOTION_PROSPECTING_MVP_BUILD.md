# Motion Prospecting MVP

## Confirmed scope

- Reuse the existing CRM and keep one lead record and one activity history.
- Preserve the Instagram and Facebook identities already used for prospecting.
- Start automated first contact after lead qualification, deduplication, and message personalization.
- Automate the silence cadence: schedule follow-ups at +24h and +48h from the confirmed initial send, then archive at day 7. Any inbound response cancels pending follow-ups.
- Support SaaS leads internationally; record the payment method agreed for each deal.
- Prefer continuous worker availability. Use the existing PC as fallback when no stable always-on free runtime is available.
- Keep unofficial platform adapters isolated and replaceable. Do not store social session material in Git.

## Build stages

1. **Foundation and safety** — add conversation, message, outbox, and channel-health records; guarantee idempotency and explicit delivery states.
2. **CRM inbox** — show conversations in the existing CRM and keep the thread attached to its lead.
3. **Outbound queue** — create initial messages and follow-ups, cancel follow-ups when a reply arrives, and avoid duplicate sends.
4. **Platform adapters** — connect the existing Instagram and Facebook accounts through separate workers; pause on auth, challenge, or platform errors.
5. **AI response layer** — use approved business context; route uncertain pricing, scope, and complaint messages to Paulo.
6. **Runtime and notifications** — attempt existing free always-on infrastructure; retain a PC-on fallback and show worker health.
7. **Pilot and rollout** — verify one controlled conversation per channel, then enable automatic outreach and migrate existing lead records.

## Non-goals for the foundation commit

- No live social login, session cookies, AppState, access token, or password is committed.
- No real message is sent by the CRM backend until an adapter is configured and the controlled channel verification is complete.
- No account rotation, CAPTCHA bypass, or attempt to evade platform restrictions.


## Implemented on the isolated branch

Branch: `codex/motion-prospecting-mvp`

- Kept the existing CRM data and files; no reset or deletion was performed.
- Added Firestore conversation, message, outbound queue, and channel-health records.
- Added authenticated CRM inbox routes and token-protected worker routes for inbound messages, job claims, delivery results, and connection heartbeat.
- Added an inbox screen with Instagram/Facebook filters, unread counts, message history, queued replies, and active-thread refresh.
- Added Facebook profile, SaaS/company, website, and preferred contact channel fields to lead creation and display.
- Incoming messages can update an early-stage lead to **Respondeu**, cancel pending follow-up jobs, and write a CRM activity.
- A confirmed first outbound delivery can move an early-stage lead to **Contatado** and save the exact message in the first-contact snapshot.

## Worker implementation and remaining work

- Added a visible local Chromium worker with separate Instagram/Facebook page handling, manual login, channel heartbeats, configurable pacing, and no automatic retry for uncertain delivery.
- Added a local daily cap (default 30 confirmed sends) and minimum spacing (default 60 seconds). These are operating limits, not a guarantee against platform restrictions.
- The profile directory and worker secret stay outside Git; no social login has been performed by this branch.
- Added an Upload-Post `dm_received` webhook receiver for Instagram and Facebook. It verifies the signed raw request and timestamp, ignores unrelated events, and deduplicates repeated message deliveries.
- A reply from a participant already linked to a CRM conversation is recorded automatically, moves an early-stage lead to **Respondeu**, cancels pending follow-ups, and writes an activity entry.
- If the participant is unknown, the message is stored in **Mensagens sem lead vinculado** in the Inbox, with the sender name or username when Upload-Post provides it. Paulo can link it to a CRM lead; that first link saves the external participant ID so later replies from that account attach automatically. The same sender cannot be rebound to a different lead by a later manual link.
- Instagram can also be matched by exact username when `UPLOAD_POST_API_KEY` is configured. Facebook names are not used for automatic matching because display names are not a reliable identity key.
- An initial message can carry two personalized follow-up texts. After confirmed delivery, they are scheduled for +24 hours and +48 hours from that delivery; a received message cancels pending follow-ups.
- After 7 days without an inbound reply, conversation maintenance closes the thread, cancels any still-pending follow-ups, archives the lead, and records the reason in the CRM activity history. Maintenance runs from the local worker and as a catch-up when the Inbox is opened.
- The receiver is implemented, but is not active yet: the app needs a public HTTPS URL, an Upload-Post subscription for `dm_received`, and server secrets for the signing secret and path token. No subscription has been created and no live message has been processed by this app.
- Until the deployed receiver is connected and verified with a controlled inbound message on each channel, do not use unattended follow-ups for real prospects. A reply that never reaches the webhook cannot cancel the queue.
- Added an authenticated AI reply-suggestion endpoint and a button in the Inbox. It uses up to 12 recent messages and public lead identifiers to classify the latest reply and place a short suggestion in the composer.
- An **Automático** switch in Settings defaults off. When enabled together with `aiEnabled`, an inbound message can trigger one low-risk automatic reply only when the model marks it as simple interest and a deterministic content check finds no pricing, scope, deadline, preview/link, meeting, payment, complaint, or opt-out topic.
- Approved automatic replies enter the existing outbound queue with actor **IA** and the same worker pacing/delivery checks. If a newer inbound message arrives before delivery, pending AI replies for that conversation are cancelled. Repeated delivery of the same webhook event neither cancels the queued reply nor triggers another AI analysis. Processing is idempotent per inbound message.
- Price, negotiation, scope, dates, payment, complaints, preview requests without an available asset link, and uncertain responses are marked **Atenção necessária** with a reason. Requests to stop receive no AI reply. Paulo can still generate and review a suggestion manually in the Inbox.
- Inbox reply suggestions and automatic classification run online in the server using either Gemini API or OpenAI API. Gemini is the default provider and uses `GEMINI_API_KEY` plus `GEMINI_MODEL` from the server environment; OpenAI uses `OPENAI_API_KEY`. API secrets never enter the browser or desktop worker. The default Gemini model is `gemini-3.5-flash-lite`; its free quota is limited and variable. Free-tier content may be used by Google to improve products, while billed usage can incur charges. The automatic-reply switch remains off by default; outbound delivery still uses the separate messaging worker. Persistent contact-suppression fields and notifications while the Inbox is closed remain for later blocks.
- No controlled live send or platform login has been performed. The worker remains experimental and needs a one-channel pilot before normal use.

## External messaging constraint

Meta's supported Send API requires the person to initiate the conversation, and its standard messaging window is normally 24 hours after that interaction. Instagram's public guidelines also prohibit repeated commercial contact without consent. This means a supported API cannot be used to automate cold first DMs or the planned silence follow-ups. An unofficial browser adapter can be attempted only as a separate, clearly labeled risk path; it must not bypass login checks, challenges, rate limits, or account restrictions, and it cannot promise zero blocks.
