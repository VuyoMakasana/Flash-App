# Flash Feed section of the Terms & Conditions (decision 11)

**Status: PUBLISHED.** The founder published this section on the website Terms as **A18, "The Flash Feed: community rules"**, in flash-website-rebuild PR #6 ("Terms: Flash Feed community rules (A18); Privacy: Feed activity"), merged 21 December 2026 at 22:54 UTC (merge commit `7ebb894`). The Terms now say "Last updated: 22 December 2026 (added A18, the Flash Feed community rules) · Effective: 27 November 2026; A18 from 22 December 2026".

**The website is the source of truth.** The full Terms live at `https://flashdelivery.co.za/terms`, which is not in this repo. The wording below is a copy of A18 as merged, kept here so the app, the admin panel and this text can be checked against each other. If they ever differ, the website wins; update this copy. (I checked the merged source of PR #6, `flash-app/src/data/legalContent.js`, not the live page as it renders.)

**Contact:** support@flashdelivery.co.za, the founder's decision (22 December 2026).

**Privacy Policy:** the same PR added to section 3 ("what we collect"): "Flash Feed: posts you like, comments you write, reports you make and customers you block." (Privacy Policy last updated 22 December 2026.)

**Why it's needed:** Apple's App Review Guideline 1.2 (user-generated content) expects, among other things, Terms the user agrees to that make clear there is **no tolerance for objectionable content or abusive users**, plus a way to report, a way to block, and action on reports. Reviewers commonly expect action **within 24 hours**. The app has the rest (report, block, word and link filter, admin removal, and admin restore of a mistaken removal).

**Timing:** this had to be on the website **before** the customer app update (OTA 1.1.0) goes out, because that update's acceptance screen mentions "the Flash Feed's community rules". Done.

---

## A18 as published

### A18. The Flash Feed: community rules

The Flash Feed shows posts from stores that sell on Flash. When the Feed is available in the app, you can like posts, comment on them, report posts and comments, and block other customers. These rules apply to everyone who uses it.

You must not post comments that:
- are offensive, hateful or discriminatory;
- harass, bully or threaten anyone;
- are sexually explicit or violent;
- are false, misleading or fraudulent, including scams;
- share anyone's personal information;
- contain spam, advertising or links.

**Flash has zero tolerance for objectionable content and for abusive users.**

- Filtering: Flash automatically refuses comments that contain links or certain words.
- Reporting: you can report any post or comment from its "…" menu.
- Blocking: you can block a customer from their comment. You won't see each other's comments, and you can unblock them in Profile, under Blocked accounts.
- Flash reviews reports within 24 hours.
- Flash may remove any post or comment, and may suspend or close the account of anyone who breaks these rules, with or without notice.
- The person you report is never told who reported them.

- Stores' posts: each store is responsible for its own posts, including that the products and prices it shows are accurate. The price and availability shown at checkout are the ones that apply.
- Your comments: you keep ownership of what you write, and you allow Flash to show it in the Feed while it is there. You can delete your own comments at any time. Flash keeps removed and deleted content for a limited time where it is needed to deal with reports or legal obligations.
- Contact: report a concern at any time to support@flashdelivery.co.za.

---

## Still open for the founder
- **The 24-hour promise** needs someone checking reports every day. Report emails already go to both admin addresses (#132).
- **Retention of removed or deleted comments** ("a limited time"): choose a period, or leave the wording as it is. It should match the Privacy Policy.
- **Re-acceptance:** existing customers accepted the Terms before A18 existed. Asking everyone to accept again needs Terms versioning (G3 in `docs/TERMS_ALIGNMENT_PLAN.md`), which isn't built yet. Your call whether that is needed before the Feed goes live.
