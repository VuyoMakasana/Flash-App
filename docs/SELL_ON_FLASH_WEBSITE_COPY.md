# "Sell on Flash" — website page copy

**Written for:** shop owners visiting the Flash website — people who run a clothing boutique, not developers. Plain words, no jargon, nothing a reader has to look up.

**For the founder / whoever updates the site:** this is copy only, ready to paste. The website is a **separate repository** (`VuyoMakasana/flash-website-rebuild`, which already has a `MerchantPartnersPage`) and nothing in this repo touches it. The copy below replaces or extends that page.

**Two things to check before it goes live:**

1. **The commission figure (10%) and every rand amount here must match `commission_rates`.** Today's active global rate is `0.1000`. If that ever changes, this page changes with it.
2. **"Usually the next working day" is a promise about Paystack's settlement timing that has not been observed yet.** It is confirmed in Paystack test mode before the "Get paid" step ships (design record §7, item 6). **If what we observe is slower, change this line before publishing.** Until then, the safer wording is in the alternates at the end.

The **Apply now** button goes to the store portal's application page: `/apply`.

---

## Page title

**Sell on Flash**

## Subtitle

Put your shop in front of Nelson Mandela Bay, and let us handle the delivery.

---

## Section 1 — What Flash is

Flash is a same-day clothing delivery app. A customer finds something they like, pays in the app, and one of our drivers collects it from your shop and takes it to their door — usually within hours.

You keep doing what you already do: keep your shop, price your own stock, pack the order. We bring you the customer and the driver.

---

## Section 2 — What it costs

**Flash keeps 10% of what your items sell for. That's it.**

No monthly fee. No listing fee. No setup fee. If you sell nothing, you pay nothing.

The customer pays the delivery fee separately, on top of your prices, and that goes to Flash and the driver — never out of your pocket.

### An example

You sell a jacket for **R500**.

| | |
|---|---|
| The jacket | R500 |
| Flash's 10% | − R50 |
| **You receive** | **R450** |

The customer also pays a delivery fee of R90 (or R180 if they're further than 5 km away). That's the customer's cost, not yours, and it does not come off your R450.

Card charges are on us. The R450 is what lands in your bank — not "R450 minus a bit".

---

## Section 3 — How you get paid

**Your money goes straight from the customer's card into your own bank account. Flash never holds it.**

When a customer pays for your items, our payment provider (Paystack) splits the payment at the moment it's made: your share goes to your bank account, and Flash's 10% plus the delivery fee goes to Flash. Your money is never in a Flash account, waiting for us to send it on.

You'll be asked for your bank details once, during setup. We never store your full account number — only your bank, the last four digits and the name on the account, so you can check at a glance that it's the right one. Only you, the owner, can change those details, and we email you the moment they're changed.

**Usually the money is in your account by the next working day.**

---

## Section 4 — How long it takes to set up

**About 15 minutes.** Then we review your shop, usually within one working day.

1. **Tell us about your shop** — about 2 minutes. Shop name, your name, email and phone. We email you a link to set your password.
2. **Get your shop ready** — about 15 minutes, and you can stop and come back any time:
   - **Where you are** — your address, and drop a pin on the map so drivers know exactly where to collect.
   - **How your shop looks** — your logo, a banner photo and a short description. You'll see exactly how it will look in the app.
   - **How you get paid** — your bank details.
   - **Your first products** — at least three, with photos, sizes and how many you have.
   - **The agreement** — a short, plain summary, then the full version, then one tick box.
3. **We review it** — usually within one working day. You'll always see where you stand, and if anything needs changing we'll tell you exactly what.
4. **You're live.** Your shop gets its own page in the Flash app, and your name and logo appear on everything you sell.

---

## Section 5 — What happens when you get an order

We email you the moment an order comes in, and it shows up in your shop portal. You have **15 minutes** to accept it — the portal shows the countdown, so you're never guessing.

Then: accept → pack it → mark it ready. A driver comes to your shop, collects it, and the customer watches the delivery on a map.

Every order in your portal shows the money in plain numbers: what the items came to, Flash's 10%, and what you receive.

---

## Section 6 — Questions you might have

**Do I need a company?**
No. You need a bank account in your or your business's name, and stock to sell.

**What if I'm out of stock?**
You set the stock for every size yourself, and the app stops selling an item the moment it runs out. You can also mark something "coming soon" so customers can see it before it's ready.

**What if a customer returns something?**
Customers have 48 hours after delivery to ask for a return, and there's a R100 return fee that the customer pays. We'll show you the reason and the photos.

**Can I sell somewhere else too?**
Yes. Flash isn't exclusive. Your shop is yours.

**Who do I talk to if something goes wrong?**
There's one support contact in your portal — a real person, not a form that disappears.

---

## Section 7 — The button

**Apply now** → `/apply`

Under it, small: *Takes about 2 minutes. We'll email you the next steps.*

---

## Alternate wording, if needed

**If settlement turns out to be slower than one working day**, replace the bold line in Section 3 with the observed timing, e.g.:

> **The money is usually in your account within two working days.**

If the timing can't be pinned down at all, use:

> **The money goes to your bank on Paystack's normal settlement schedule — you'll see it in your account within a few working days, not weeks.**

**Do not publish a timing nobody has observed.** A shop owner who is told "next working day" and waits three will not come back.

---

## What this page must never say

- Anything about Flash "paying out" or "settling" a store. Flash does not pay stores. Paystack splits the payment.
- A commission figure that isn't the live one.
- "Instant" or "immediate" payment. The split is instant; the bank settlement is not.
- Anything implying a shop is live before it has been reviewed.
