# Comms Hub landing page strategy

## Recommendation

Make the root page an **outcome-led product introduction**, not a guided product demo. Comms Hub is a self-hostable AI support platform for businesses that want an assistant on their website without surrendering customer conversations, data, or escalation control to a SaaS vendor.

The existing guided example is valuable, but it is a proof environment for evaluators and implementers. It should be easy to find, not required to understand the product. Likewise, agent and admin access are operational destinations, not the product story.

## Product positioning

**Comms Hub gives every business a website assistant that answers with its knowledge, hands off to people cleanly, and can run on infrastructure the business controls.**

This differentiates the product on three enterprise-relevant dimensions:

1. **Useful assistance** — an AI assistant can answer routine questions using business knowledge.
2. **Reliable human service** — a customer can always ask for a person; the agent receives the same conversation and context.
3. **Deployment control** — businesses can select their AI provider and self-host their conversations and knowledge.

Avoid claiming that the product is a fully finished all-channel contact centre. The current release is strongest as an AI-first web support platform with a live human handoff.

## Audience and page hierarchy

The home page serves three distinct audiences, in this order:

| Audience | Need | Destination |
|---|---|---|
| Business evaluator | Understand the value and verify the flow | Product story, then **Explore live demo** |
| Website visitor / customer | Contact support | **Open customer chat** |
| Staff member | Enter a known operational workspace | **Agent sign in** or **Admin sign in** |

The navigation therefore keeps operational links visible but visually secondary. It does not make a visitor choose a login before understanding the product.

## Proposed page structure

1. **Header** — logo, anchor links for how it works and deployment control, a demo link, and a concise staff sign-in menu.
2. **Hero** — clear promise: an AI assistant for a business website, with a human handoff that preserves context.
3. **Proof panel** — three short, credible value propositions: answer, hand off, stay in control.
4. **How it works** — a simple three-stage progression from website visitor to AI to support team.
5. **Deployment control section** — provider flexibility, self-hosting, and knowledge isolation; use cautious, implementation-backed language.
6. **Conversion section** — demo and customer-chat actions, with staff access retained as an operational path.
7. **Footer** — direct demo, agent, and administrator links.

## Interaction decisions

- **Explore live demo** links to `/example`; it remains a deliberate evaluation activity rather than embedded content on the home page.
- **Open customer chat** links to `/widget.html`; customer access remains anonymous, as required by the product model.
- **Agent sign in** links to `/login?next=/agent.html`.
- **Admin sign in** links to `/login?next=/admin`.
- The page should use plain anchors and static HTML/CSS so it stays fast, self-contained, and compatible with the existing Fastify static deployment.

## Success criteria

- A first-time evaluator can describe what Comms Hub does within one screenful.
- A visitor can enter support chat without discovering staff-only screens.
- A staff member can reach the intended workspace in one click from the page header or footer.
- The demo is discoverable and framed as a real product walkthrough, not as the whole product.
- Claims accurately match currently implemented capabilities.
