---
name: build-specialist
description: Build a specialist (a customer-service, billing, scheduling or sales agent) in the user's Lab019 organization. Use when the user asks to create, set up or improve a Lab019 agent or specialist.
---

# Build a specialist on Lab019

The Lab019 server is the source of truth for how to do this; this skill only points you to it.

1. Use the Lab019 MCP prompt `build_specialist` (pass what the person wants as `goal`), or read the resource `lab019://guides/specialist` before writing anything.
2. Follow the guide in order: discover what exists (`list_specialists`, `get_org_capabilities`), ask two or three business questions, write the prompt and create the specialist, test it on the trial number, and only then go live with the person's explicit yes.
3. Speak to the person in business language, in their language. Never buy a number to test, never type a card or a verification code, and never confirm an action without the person's explicit yes. Subscription, credit and connecting a number to Meta are done by the person on a screen: use the link tools (`get_billing_link`, `get_whatsapp_connect_link`, `get_signup_link`) and hand over the link.

If the Lab019 connector is not connected yet, ask the person to connect it first (the plugin ships it; they sign in to Lab019 in the browser).
