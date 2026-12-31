# How Flash works

A one-page picture of the whole Flash system: who uses it, what they use, the server that holds the rules, where data lives, the outside services Flash relies on, how one order flows, and how a code change reaches customers.

![How Flash works: people, apps, server, data and services, plus how one order flows and how a change reaches customers](architecture/flash-architecture.png)

*Yellow marks where money moves.*

## In short

- **Two iPhone apps, a shop portal, an admin panel and a website.** The apps and the portal all talk to **one server** (the API on Render, `api.flashdelivery.co.za`).
- **The server holds every rule:** the order lifecycle, money, login and security, live updates, scheduled jobs, alerts and the partner-shop gates.
- **One database** (Postgres on Supabase). Only the server reads it; the apps never touch it directly.
- **Flash never holds a partner shop's money.** Paystack splits each card payment, so the shop's share goes straight to the shop's own bank account.

## Why it's built this way

| Choice | Why |
|---|---|
| One server for every app | The rules live in one place, so the apps can never disagree about an order or a payment. |
| One order rulebook (the order state machine) | Two drivers can't grab the same order, and no step can be skipped. |
| Paystack split payments | A partner shop is paid directly; Flash never holds other people's money. |
| Every database table locked to the server | The apps can't read or change data directly. |
| Production database changes only through steps A–E | It's real customers' money: every change is backed up, checked twice and verified afterwards. See [`PROD_MIGRATIONS.md`](PROD_MIGRATIONS.md). |
| iPhone only for now | One platform is cheaper to build, test and support. Android comes later. |
| Over-the-air app updates (Expo) | Small app fixes reach phones in minutes, with no reinstall. |

## How a change reaches customers

1. **Build** in a separate copy of the code, never on the live system.
2. **Pull request** on GitHub: the plan and the code are reviewed.
3. **Automatic tests** (CI): the backend suite, the store portal tests, a mobile dependency check and a secrets scan.
4. **Merge** only when the tests pass and the review is clean.
5. **Auto-deploy:** Render (server and store portal), Vercel (website), Expo update (apps).

Database changes are never automatic: they go through steps A–E (backup, apply, verify).

For the current state of the code and the working rules, see [`PROJECT_STATE.md`](PROJECT_STATE.md) and [`WORKFLOW.md`](WORKFLOW.md).
