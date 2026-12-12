# iOS release: from Apple sign-in to TestFlight internal testers

**Who this is for:** the founder, doing the first iOS builds of both apps. It also covers updates afterwards.

**Why TestFlight:** the App Store's Expo Go is now SDK 58, and both apps are on SDK 54, so they can't run in Expo Go on an iPhone any more. Both apps go to iPhones as real builds through TestFlight.

**What PR E (#104) already set up, so the first build should work first time:**
- **`eas.json`, both apps:**
  - the `production` profile has channel `production`, and `preview` has channel `preview`;
  - every profile points at `https://api.flashdelivery.co.za`;
  - the unused `pk_test` key is gone;
  - build numbers count up by themselves (`appVersionSource: remote`, `autoIncrement`).
- **Icons:** your two 1024×1024 icons, opaque, iOS only (`assets/icon-ios-1024.png` in each app).
- **Privacy manifest:** built from the libraries' own `PrivacyInfo.xcprivacy` files (`ios.privacyManifests`).
- **Permissions:**
  - **user app:** location while using only, no "Always";
  - **driver app:** a background-location text that says what the app actually does (location while online, stops when offline).
- **Hidden on iOS:** Google sign-in, in both apps (Apple and email stay), and Flash Premium.
- **Maps:** on iOS the customer's tracking map uses Apple Maps, so it needs no Google key.
- **Engine:** the driver app's Expo Go engine workaround is removed; both apps use Hermes, the standard engine.
- **Encryption:** `ITSAppUsesNonExemptEncryption: false` is set, so App Store Connect doesn't ask the export-compliance question for each build.

**Not needed for internal TestFlight:** Apple's review. Internal testers can install a build as soon as App Store Connect finishes processing it. External testers, and the App Store itself, need review; the App Store review items are a later step (PROJECT_STATE.md).

---

## 0. Before you start (once)
1. **Apple Developer Program membership is active again.** Check on developer.apple.com → Account; it should show the membership with an expiry date in the future.
2. **Your Team ID** is on that same Membership page (10 characters).
3. **The Expo account:** you can sign in to expo.dev as the owner of the `vuyomakasana` organization (both projects live there).
4. **The backend is deployed** with everything the build needs (#102 / #103 for Sunday's fixes). Render shows the commit.
5. On your Windows computer, in PowerShell, from the repo, on an up-to-date `main`:
   ```powershell
   git checkout main
   git pull
   npx eas-cli --version     # downloads the EAS CLI the first time; any recent version is fine
   npx eas-cli login         # your Expo account
   ```

## 1. Put your Apple details in `eas.json` (both apps) — **done (#111)**
- `submit.production.ios` in `flash-user-app/eas.json` and `flash-driver-app/eas.json` now has your Apple ID email and Team ID (`KVLHSK3H4W`). Neither is a secret.
- There is no `ascAppId` on purpose: step 4 finds or creates the App Store Connect app from the bundle id.

## 2. App Store Connect: the two app records
- On the App Store, an app's **name must be unique across the whole store**. "Flash" and "Flash Driver" are very likely already taken. Choose store names now, for example "Flash Delivery SA" and "Flash Driver SA". The name under the icon on the phone stays "Flash" / "Flash Driver"; the store name is separate.
- The bundle ids are fixed: **`co.za.flash.userapp`** (customer app) and **`co.za.flash.driverapp`** (driver app).
- Step 4's submit may create the record for you. If it says it can't, create it yourself:
  - App Store Connect → **Apps** → **+** → **New App**;
  - platform **iOS**, your store name, primary language **English (U.K.)** (or your choice);
  - the bundle id from the list (it appears there after step 3's first build has registered it);
  - SKU: anything, e.g. `flash-user-ios`.

## 3. The first build (one app at a time; start with the driver app)

> **The first driver build (2026-12-04, build `692b973b…`, commit `1dbe0c6`) failed in "Install pods":** `AppCheckCore` (pulled in by Google sign-in → `GoogleSignIn ~> 9.0`) can't be linked as a static library because `GoogleUtilities` and `RecaptchaInterop` don't define modules. **#111 fixes it in both apps** (`expo-build-properties` → `ios.extraPods` with modular headers for those two pods; not `useFrameworks`). CocoaPods can't run on Windows, so the next EAS iOS build is the real proof. If it fails in "Install pods" again, send me the log.
>
> **Expo Router apps need a `scheme`.** Driver TestFlight build 5 crashed about 0.5 s after every launch: `Cannot make a deep link into a standalone app with no custom scheme defined` (FI-165). Expo Router builds its root URL at launch, and in a real build that needs `scheme` in `app.config.js`. Expo Go supplies its own in development, so it never showed there. The driver app now has `scheme: 'flashdriver'`. A scheme is registered in the native app (the iOS `Info.plist` URL types), so it ships in a new build; the real proof is build 6 launching. The customer app uses React Navigation, not Expo Router, so it doesn't need one.

From the app's folder:
```powershell
cd flash-driver-app
$env:EXPO_PUBLIC_API_BASE_URL = "https://api.flashdelivery.co.za"   # eas-cli reads app.config.js on your computer first (C2 guard; see the note in step 4)
npx eas-cli build --platform ios --profile production
```
What happens, and what to answer:
1. **"Do you want to log in to your Apple account?"** → **Yes**. Then enter your Apple ID, password and the 2-factor code.
2. **The App ID:** EAS registers `co.za.flash.driverapp` and turns on the capabilities the config asks for: **Sign in with Apple**, and **Push Notifications** (from `expo-notifications`).
3. **Distribution certificate and provisioning profile:** say **Yes** to letting EAS generate and store them.
4. **Push notifications key:** if it asks whether to set up push notifications, say **Yes** and let it **generate a new Apple Push Notifications service key**. Without it, iPhones get no push notifications.
5. The build runs on Expo's servers (usually 15–30 minutes). You can close the window; it continues, and the link it printed shows progress.

Then do the same for the customer app:
```powershell
cd ..\flash-user-app
npx eas-cli build --platform ios --profile production
```
It reuses the certificate. It asks for a new provisioning profile for `co.za.flash.userapp` and the same push key choice.

**If a build fails:** send me the link to the build page. The logs are there, and nothing on your side needs undoing.

## 4. Send each build to TestFlight
From the app's folder, after its build finished:
```powershell
$env:EXPO_PUBLIC_API_BASE_URL = "https://api.flashdelivery.co.za"   # REQUIRED since C2 (FI-248): eas submit reads app.config.js too
npx eas-cli submit --platform ios --latest
Remove-Item Env:EXPO_PUBLIC_API_BASE_URL
```
- **Any `eas` command that reads the app config may need the variable set** (`eas submit`, `eas build`, `eas update`, and others such as `eas credentials` or `eas config`). Since C2 (FI-118) `app.config.js` stops with `[Flash] Stopped: …` when `EXPO_PUBLIC_API_BASE_URL` is missing or isn't `https://api.flashdelivery.co.za`. The message says what to set; set it as above in the same window and run the command again. Nothing is built, sent or published when it stops.
- It uses the `submit.production.ios` values from step 1. Log in to Apple again if it asks.
- If it offers to create the App Store Connect app, accept and give the store name from step 2.
- **App Store Connect → your app → TestFlight:** the build appears with status **Processing**, then **Ready to Submit** / testable. This usually takes 5–30 minutes. Apple emails you when it's done.
- I couldn't confirm from here exactly which prompts `eas submit` shows for a brand-new app; if they differ, the App Store Connect app can always be created by hand (step 2).

## 5. Internal testers
- **Who can be one:** only people in your App Store Connect team, up to 100. Add each person under App Store Connect → **Users and Access** → **+**, with a role (Developer or Marketing is enough). They accept the invitation email.
- **Then:** your app → **TestFlight** → **Internal Testing** → **+** to create a group (e.g. "Flash team") → add the testers → add the build.
- **On each tester's iPhone:** install **TestFlight** from the App Store, open the invitation email, and tap **Install**. No Apple review is needed for internal testers.
- **First check on a device**, for each app:
  - **Driver app:** sign in with Apple, and there's no Google button. There's no "Buy Plan" anywhere. Inside Gqeberha, Go online works; allow location "Always" when asked.
  - **Customer app:** sign in with Apple. The products load and are real, not demo items. The payment screen shows Card only. Profile shows no "Flash Premium". Location asks "While Using" only.

## 6. After the first build: JS-only fixes ship as updates
A fix that only changes JavaScript (no new native module, no `app.config.js` permission change) reaches TestFlight users without a new build:
```powershell
cd flash-driver-app          # or flash-user-app
$env:EXPO_PUBLIC_API_BASE_URL = "https://api.flashdelivery.co.za"   # REQUIRED, or the update points at localhost (FI-118)
npx eas-cli update --channel production --environment production --platform ios --message "what changed"
Remove-Item Env:EXPO_PUBLIC_API_BASE_URL
```
- **Every `eas update` needs `--environment production`.** It loads the app's EAS environment variables for production. Without it the update is bundled without them.
- **Since C2 (FI-118) the update stops by itself if the address is wrong.** Without `EXPO_PUBLIC_API_BASE_URL`, or with anything other than `https://api.flashdelivery.co.za` (localhost, a local-network address, the old Render address), `eas update` / `npx expo export` / `eas build` stop with `[Flash] Stopped: …` and the command to fix it. Nothing is published. Set the variable as above and run it again.
- **With `--environment production` the local `.env` is not used.** Per Expo's docs, `eas update --environment production` bundles with the `production` EAS environment variables only and ignores the app folder's `.env` files. (Before this flag, a local `.env` with the old Render address got into a customer bundle on 27 Nov.) So **every `EXPO_PUBLIC_*` value the app needs must be in each project's EAS `production` environment**; a value that only exists in `.env` is left out of the update without any warning.
  - **TestFlight builds use the same EAS `production` environment** (the `production` build profile is a store build). The one exception is `EXPO_PUBLIC_API_BASE_URL`, which `eas.json` also sets for builds. The `.env` file isn't uploaded to EAS Build (it's git-ignored).
  - **12 Dec 2026 check (FI-263):** the last update bundles of both apps contained a PostHog key but **no Sentry DSN**. Sentry therefore never starts in either app, which is why the `react-native` Sentry project has no events.
- **Required in the EAS `production` environment of BOTH projects** (expo.dev → the project → Environment variables → `production`; the customer app and the driver app are separate EAS projects, so add each one twice, or once as an account-wide variable):

  | Variable | Visibility | Value |
  |---|---|---|
  | `EXPO_PUBLIC_API_BASE_URL` | Plain text | `https://api.flashdelivery.co.za` (exactly; keep setting it in the terminal as above too) |
  | `EXPO_PUBLIC_SENTRY_DSN` | Plain text or Sensitive | The DSN of the Sentry project `react-native`. Both apps use the same project (the Sentry organization has one React Native project, beside `node` for the backend). Events should be told apart by their release, which Sentry's React Native SDK names after the app's bundle id; check this on the first events. |
  | `EXPO_PUBLIC_POSTHOG_API_KEY` | Plain text or Sensitive | Already in the bundles; check it's in both projects. |
  | `EXPO_PUBLIC_POSTHOG_HOST` | Plain text | `https://us.i.posthog.com` |

  - **Never use the Secret visibility for these.** `eas update` runs on your computer, and Secret values can't be read outside Expo's servers, so the update would be bundled without them. Everything in an `EXPO_PUBLIC_*` variable is readable by anyone who has the app anyway.
  - **Not needed while the apps are iPhone-only:** `EXPO_PUBLIC_GOOGLE_CLIENT_ID_IOS` and `EXPO_PUBLIC_GOOGLE_CLIENT_ID_ANDROID` (Google sign-in is hidden on iOS since PR E, #104; neither is in the bundles), and `GOOGLE_MAPS_API_KEY` (Android map only; iOS uses Apple Maps). Add them when Google sign-in or Android returns.
  - **After adding the DSN:** publish an update for each app, open each app twice, and check that Sentry shows an event (for example the E3 address report, or a test error). Until then, treat "no Sentry events" as "Sentry isn't running", not "no crashes".
  - If the update stops at the address check even though you set the variable in the terminal, check `EXPO_PUBLIC_API_BASE_URL` in the app's **production** environment: it must be exactly `https://api.flashdelivery.co.za`. Correct it there and run the update again. I can't see or change EAS variables from here; which value wins when both are set is not confirmed.
- **Publish from a fresh terminal window** with only `EXPO_PUBLIC_API_BASE_URL` set as above. Other `EXPO_PUBLIC_*` variables left in the shell (for example `EXPO_PUBLIC_POSTHOG_HOST`) may also end up in the update. Which one wins when a value is set both in the shell and in EAS is not confirmed.
- Publish from an up-to-date `main`, after the backend change it needs is deployed.
- **How it reaches phones:** the app downloads the update on launch and uses it **the next time it's opened**, so close and reopen the app twice to be sure.
- **When a new build is needed instead:** a new native module, a permission or other `app.config.js` change, or an SDK change. For these, raise `version` in `app.config.js` (e.g. 1.0.0 → 1.0.1), because updates are tied to the version (`runtimeVersion: appVersion`). Then repeat steps 3–5.
  - **The customer app is at 1.1.0 since PR #109** (the return screen needs the new native module `expo-image-picker`). Never publish an update of that code to 1.0.0 builds (FI-154).
  - **The driver app is at 1.0.1 since PR #113** (the URL `scheme`, FI-165; TestFlight build 6 onwards). **Never publish a driver update for 1.0.0 again.** Builds 4 and 5 (1.0.0) crash at launch anyway. Runtime 1.0.0 on `production` also carries the #112 diagnostic update (group `4c7ab1d8-0d9d-405e-bece-b4405019aa21`, bundled without a scheme), and 1.0.1 builds never load it.

## 7. The day the TestFlight builds install: Sunday's real-money test
Formerly "Sunday 29 November" (L-16 in `LAUNCH_INFRA_CHECKLIST.md`). It now runs on the first day both TestFlight builds are installed on the testers' iPhones (steps 3–5). The money rules are unchanged: Flash Closet only, card only, cash off.
1. **Wake the server:** open `https://api.flashdelivery.co.za/health` until it answers `{"status":"ok"}` (free plan cold start, L-12).
2. **Switch `cash_orders` off:** admin panel → Operations → Feature switches → `cash_orders` → **Switch off**, with a reason. Check that `https://api.flashdelivery.co.za/api/status/features` shows `"cash_orders": {"enabled": false, …}`.
3. **One Flash Closet card order, delivered to completion:**
   - keep the store portal open and **refresh it** to see the order (it has no live updates yet, FI-040);
   - accept and mark it ready within 15 minutes, or it auto-cancels;
   - the driver goes online, accepts, takes both photos, and completes with the customer's code.
4. **One Apple Pay order:** pay with Apple Pay on Paystack's page in Safari.
5. **One cancellation, refunded:** cancel the Apple Pay order **before the store accepts**.
   - The order shows **refunded** once Paystack confirms (FI-126).
   - An hour later, `payment_refunds` still has exactly one row for it.
6. **The return page:** after paying, Paystack's page returns to **"You can go back to Flash now"**.
7. **Don't tap Pay again** on an order you've already paid. If it happens, the second payment is refunded automatically and you get an admin email (FI-122).
8. **Paystack dashboard, webhook event history:** each `charge.success` and `refund.processed` for these orders shows as delivered (HTTP 200). A 503 means the server's Paystack key is missing or is a test key (FI-121).
9. **Pay the test driver's earnings manually.** They stay in the wallet; driver payouts aren't built.

**Not in the test:** partner stores, cash, store payouts, driver payouts.
