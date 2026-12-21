# Motion Prospecting MVP

## Confirmed scope

- Reuse the existing CRM and keep one lead record and one activity history.
- Preserve the Instagram and Facebook identities already used for prospecting.
- Start automated first contact after lead qualification, deduplication, and message personalization.
- Automate the silence cadence: first follow-up at +24h, second follow-up 48h later, archive at day 7. Any inbound response cancels pending follow-ups.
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
