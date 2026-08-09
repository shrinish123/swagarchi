
What Swiggy Builders Club offers, who it's for, and when to use it.

Swiggy Builders Club exposes Swiggy's commerce platform as **MCP servers** - the open standard ([Model Context Protocol](https://modelcontextprotocol.io)) that AI agents speak to external tools. One protocol, three servers, 35 tools, zero vendor lock-in.

## The three servers

| Server | Endpoint | What it does | Tools |
| --- | --- | --- | --- |
| **Food** | `mcp.swiggy.com/food` | Restaurant discovery, menus, ordering, tracking | 14 |
| **Instamart** | `mcp.swiggy.com/im` | Quick-commerce grocery                 | 13 |
| **Dineout** | `mcp.swiggy.com/dineout` | Table reservations | 8 |

Each server is independent. Wire one, two, or all three - they don't share carts, orders, or sessions.

## Who it's for

- **Agent developers** building with OpenAI Agents SDK, Anthropic SDK, LangGraph, Vercel AI SDK, Mastra, PydanticAI, CrewAI, or Google ADK. You ship an agent that talks to Swiggy as a tool provider.
- **Agent platforms** running at scale - voice assistants, in-app agents, conversational commerce - that broker Swiggy on behalf of many end users. You need delegated auth and production rate limits.
- **AI-client users** of Claude Desktop, ChatGPT, Cursor, VS Code, or Windsurf who want Swiggy available as a tool inside their existing client. No code - just a config paste.

## When MCP fits (and when it doesn't)

MCP shines when an agent needs to **discover and reason across multiple tools at runtime**. The LLM sees tool schemas, decides which to call, orchestrates multi-step flows like search → menu → cart → checkout. That's Swiggy's sweet spot.

If you're embedding a fixed Swiggy widget into a SaaS product without any agent involvement - a "reorder my last Instamart basket" button - you want Swiggy's regular APIs, not MCP. This site is MCP-only.

## What you get out of the box

- **OAuth 2.1 with PKCE** - the same auth flow Claude Desktop and Cursor use natively.
- **Streamable HTTP transport** - one URL per server, standard JSON-RPC.
- **Session auth** - no passing user credentials as tool arguments.
- **Stable error taxonomy** - [canonical error codes](/docs/reference/errors.md) your code can branch on.
- **Versioning contract** - 6-month deprecation windows (see [versioning](/docs/operate/versioning.md)).

## What you're signing up for

- **India-only user base** - Swiggy serves Indian consumers. No cross-border data flow, no US/EU residency.
- **Whitelist onboarding** - production access is invite-based today; see [Access](/docs/operate/access.md).
- **Partner contract** - SLA, rate limits, data handling described in [Operate](/docs/operate.md). Some clauses are negotiated per-partner.

## Where to go next

- Build your first agent: [Developer quickstart](/docs/start/developer.md).
- Running an agent platform: [Enterprise onboarding](/docs/start/enterprise.md).
- Just want Swiggy in Claude Desktop: [Consumer install](/docs/start/consumer.md).
- Poke at the tool catalogue: [Reference](/docs/reference.md).

---

## Blog

### Pay in Chat: UPI Payments Come to Swiggy MCP

<https://mcp.swiggy.com/builders/blog/2026-07-10-mcp-payments-upi.md>

Swiggy MCP now supports in-chat UPI payments across Food, Instamart, and Dineout - one payment picker, device-aware UPI intent and scan-QR, and a status flow that finalizes orders safely without your agent babysitting a poll loop.

> **Pay without leaving the conversation.** Swiggy MCP now exposes a shared **Payment** stage - `get_payment_options`, `check_payment_status`, and `confirm_order` - across all three servers: **Food**, **Instamart**, and **Dineout**. Your agent can take a user from cart to paid order entirely in chat, with UPI.

Until now, MCP orders settled on Cash. With this release, an agent built on Swiggy MCP can offer real UPI payment - GPay, PhonePe, Paytm, and scan-QR - and finalize the order the moment payment succeeds. The whole flow is three small tools bolted onto the journey you already know.

## The flow in one picture

```
get_cart / get_food_cart / create_cart
              │
              ▼
     get_payment_options ─────────────► renders the payment picker widget
              │
              ▼
   checkout / place_food_order / book_table   (user's pick → intentApp or QR)
              │                                 order created in PENDING_PAYMENT
              ▼
     check_payment_status  ◄── the widget polls this automatically
              │
              ▼
        confirm_order       ─────────► PENDING_PAYMENT → PLACED (or FAILED)
              │
              ▼
   track_order / track_food_order / get_booking_status
```

## One call, one picker, any device

Call [`get_payment_options`](/docs/reference.md) when the user is ready to pay (the same tool exists on every server — Food, Instamart, Dineout). A single call fetches **both** device surfaces - mobile UPI apps (intent) and desktop scan-QR - and merges them into one picker widget. The widget auto-detects the user's device and shows the matching options, with the rest under "Show more". **You don't have to ask the user what device they're on.**

`get_payment_options` is the source of truth — the returned list is always exactly what the user can pay with for this cart. When UPI isn't available, the picker gracefully falls back to Cash.

The user picks a method; you hand that choice straight to the place-order tool:

- **UPI app** → pass the method `id` byte-for-byte as `intentApp`.
- **Desktop scan-QR** → set `generateUPIQR=true` (no `intentApp`).

## The order is created, but not final - by design

For UPI flows, `checkout` / `place_food_order` / `book_table` create the order in a **`PENDING_PAYMENT`** state. It becomes `PLACED` only after payment actually succeeds. That's what keeps an unpaid order from ever looking placed.

Two tools drive the transition:

- [`check_payment_status`](/docs/reference.md) reads the live payment state (SUCCESS / PENDING / FAILED / REFUND-INITIATED).
- [`confirm_order`](/docs/reference.md) finalizes: `PENDING_PAYMENT → PLACED` on success, or marks the order failed on failure/timeout so it never lingers.

## Your agent doesn't babysit the poll loop

Here's the part builders like most: **the confirmation widget polls `check_payment_status` for you and auto-finalizes the order server-side on any terminal outcome** - confirming it on success, marking it failed on failure or timeout. In the normal path your agent doesn't call either tool - it places the order and the widget takes it home.

That matters because `check_payment_status` is a **long-poll** against the payment cache (the server holds the connection ~19s, returning early on a status change). An agent that tight-loops it just hammers that cache - slowing payments down for everyone - for no benefit, since the widget already owns the cadence. So the guidance is simple:

- Don't poll. The widget owns the cadence and the wall-clock cap.
- Only call `check_payment_status` if the user explicitly asks "did my payment go through?" - and then call it **once**.
- On terminal `SUCCESS` the order is already confirmed for you server-side - only call `confirm_order` yourself if the result says auto-confirm couldn't run. On `FAILED`, don't confirm - re-show the picker with `get_payment_options` for a fresh attempt.
- If you *do* run your own poll loop (no widget), cap it: at your cap while still pending, call `confirm_order` once to finalize - don't loop forever.

`confirm_order` is **idempotent** — a retry after a transient error is always safe, and it never places an unpaid order. (Instamart and Dineout reconcile via the `paasId`; Food via its address-based confirm contract, which doesn't use `paasId`.)

## Per-server contract at a glance

The Payment stage is shared, but each server echoes back the identifiers its confirm contract needs. Echo them from the place-order response - don't reconstruct them.

| Server | `get_payment_options` | `check_payment_status` | `confirm_order` |
| --- | --- | --- | --- |
| **Instamart** | `POST /im` | `paasId` (+ `orderId`) | `orderId` + `paasId` |
| **Food** | `POST /food` (+ `addressId`) | `paasId` (+ `orderId`, `addressId`, `lat`, `lng`) | `orderId` + `addressId` + `lat` + `lng` |
| **Dineout** | `POST /dineout` | `paasId` (+ `orderId`) | `orderId` + `paasId` |

The `paasId` is the canonical payment-transaction reference for Instamart and Dineout. Food's confirm contract is address-based and does not use `paasId`.

## Compliance and safety, built in

- **NPCI compliance**: UPI Collect and saved VPAs are never surfaced. Don't ask the user for a VPA.
- **No unpaid orders**: the `PENDING_PAYMENT` gate means an order only becomes `PLACED` after payment is confirmed.
- **No stuck orders**: at the polling cap, a still-pending order is marked failed; a late payment success is reconciled server-side.

## Start building

- Reference: the shared **Payment stage** — `get_payment_options`, `check_payment_status`, `confirm_order` — on every server's [reference page](/docs/reference.md)
- Browse the [Payment stage](/docs/reference.md) on any server (Food, Instamart, Dineout)
- Questions? Write to us: [builders@swiggy.in](mailto:builders@swiggy.in)

---

### Swiggy Announces Builders Club - Turning AI Commerce Infrastructure into a Builder Ecosystem

<https://mcp.swiggy.com/builders/blog/2026-04-17-builders-club-launch.md>

A new community and partnership program for developers, startups and enterprises building on top of Swiggy's MCP stack.

> **Bengaluru, India.** Swiggy announced that it is launching soon **Swiggy Builders Club**, a new community, partnership, and builder-enablement program designed for developers, startups and enterprises building AI-native commerce experiences on top of Swiggy's platforms.

While Swiggy's earlier MCP launch opened up the core commerce infrastructure, Builders Club is a distinct next step: it is the **ecosystem layer** around that infrastructure - focused on who builds, how they get access, how they collaborate with Swiggy, what skills they can contribute, and how standout integrations scale into real partnerships.

When it launches, Builders Club will open access to **3 MCP servers and 18+ API tools** across **Food**, **Instamart**, and **Dineout** - enabling approved builders to create AI agents, copilots, assistants, and integrations that can take real-world actions like ordering food, shopping groceries, or booking dining experiences.

## What Builders Club is

Builders Club is Swiggy's program for bringing external builders into the Swiggy AI ecosystem - not just as API consumers, but as contributors, partners, and early ecosystem participants. The initiative is positioned around community builders, partnerships, skills, and an invite-led experience designed to bring in serious developers, founders, and enterprise teams who want to build with Swiggy in an AI-first world.

## A call to the community to build

Swiggy is positioning Builders Club as an open invitation to the broader builder ecosystem - developers, startups, and enterprises who want to create practical AI commerce experiences can apply, get access, and start shipping on top of Swiggy's APIs and MCP services.

## The role of Skills

A major part of Builders Club is its connection to **Skills** - reusable capabilities that help AI agents handle real-world tasks more effectively. Swiggy's broader ecosystem narrative brings together **MCP integrations**, **Real World Skills**, and an upcoming **Builders Platform**, making Builders Club the place where these pieces come together for external builders.

## Who can request access, and how

Builders Club is open to developers, startups, and enterprises. The builder journey is:

1. **Build locally** - prototype on `http://localhost` against a stub or staging endpoint. You don't need credentials to start.
2. **Record a video** - a short screen capture of your agent flow working end-to-end.
3. **Apply** - submit the form with your video link, integration name, redirect URIs, and use case.
4. **Review** - our team reviews for fit and capacity. A good video usually unlocks staging during review.
5. **Get access** - receive API credentials and onboarding docs once approved.
6. **Ship** - build against live Swiggy APIs and stay in touch via `builders@swiggy.in`.

[Apply now →](/access)

## Benefits for builders and partners

Builders Club goes beyond endpoint access. The program is packaged with:

- **Live API access** with documented quotas - see [rate limits](/docs/operate/rate-limits.md) - and the option to request a custom ceiling for production workloads
- **Direct engineering support** and builder enablement
- **Co-branding** opportunities for standout projects
- **Growth partnership** support for successful use cases
- A path to participate in a growing ecosystem around **agentic commerce**, skills, and future platform distribution

In short: if MCP was about making Swiggy's commerce primitives available, **Builders Club is about helping a broader ecosystem actually build, collaborate, and grow on top of them**.

> "Builders Club is not a repeat of the MCP launch. It is the next layer on top of it - a program for developers, startups, and enterprises to build, partner, and contribute to Swiggy's emerging AI commerce ecosystem."

## Builders Club at a glance

| | |
| --- | --- |
| **Audience** | Developers, startups, and enterprises |
| **Coverage** | Food, Instamart, and Dineout |
| **Planned launch access** | 3 MCP servers and 18+ API tools |
| **Builder journey** | Build locally → Record a video → Apply → Review → Access → Ship |
| **Ecosystem stack** | MCP integrations, Real World Skills, Builders Platform |

## Start building

- [Read the docs](/docs)
- [Request access](/access)
- Write to us: [builders@swiggy.in](mailto:builders@swiggy.in)

---
