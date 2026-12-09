---
name: build-campaign
description: Build and send a WhatsApp campaign on Lab019 (template, journey, small test send, then the full list). Use when the user asks to create, validate or send a Lab019 campaign or dispatch.
---

# Build a WhatsApp campaign on Lab019

The Lab019 server is the source of truth for how to do this; this skill only points you to it.

1. Use the Lab019 MCP prompt `build_campaign` (pass what the person wants as `goal`), or read the resource `lab019://guides/campaign` before starting.
2. Follow the guide in order: check the account (`get_org_capabilities`), pick or create a template and wait for Meta's approval, choose the specialist that answers replies (the `build_specialist` prompt builds one), create the journey, validate the dispatch and show the preview, send to a small list first, and only then the full list, with the person's explicit yes.
3. Leave out anyone who asked not to receive messages. Never type a card: credit is a screen, handed over as a link (`get_billing_link`).

If the Lab019 connector is not connected yet, ask the person to connect it first (the plugin ships it; they sign in to Lab019 in the browser).
