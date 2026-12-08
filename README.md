# Steady — free home-screen app with automatic reminders

Steady runs on Cloudflare's free plan. Once it's on your iPhone's Home Screen, it sends your dose, water, weigh-in and meal reminders **automatically**, even when the app is closed. Change your dose day or water times in the app and the reminders follow.

**Cost: $0.** It uses Cloudflare Workers, KV, Cron Triggers and Workers AI, all on the free plan. One person uses a tiny fraction of the free limits.

**Privacy:** your meals, weight, side effects and dose history stay on your phone. The server only stores your reminder schedule and your phone's push address, so it knows when and where to send a reminder.

---

## 1. Deploy (one button, nothing to install)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mswasee-dotcom/steady)

Tap the button, sign in to Cloudflare (a free account works) and to GitHub, then tap **Create and deploy**. Cloudflare then:
- creates the Worker, its storage (KV), the AI connection and the every-minute reminder check,
- copies this project into your GitHub, and
- redeploys automatically whenever that copy changes.

You get an address like `https://steady.yourname.workers.dev`.

*Optional:* in the Cloudflare dashboard, go to **Workers & Pages → steady-app → Settings → Variables and Secrets** and add a secret named `ACCESS_CODE`, so only you can use your server.

<details><summary>Prefer the command line?</summary>

```
npm install
npx wrangler login
npm run deploy
```
</details>

### Make store-food search fast and reliable (free, 2 minutes)

Food search uses the USDA FoodData Central database, which covers generic foods plus hundreds of thousands of US store and brand products (Walmart, Costco/Kirkland, Trader Joe's, Target and more), and Open Food Facts for barcodes worldwide, including Bangladeshi brands like Pran and Radhuni. Both are free.

1. Get a free USDA key at **fdc.nal.usda.gov/api-key-signup** (it's emailed to you right away).
2. In Cloudflare, go to **Workers & Pages → steady-app → Settings → Variables and Secrets → Add**. Choose **Secret**, name it `USDA_KEY`, paste the key, and save.

Without a key, search still works using a shared demo key, but that hits its limit quickly. You can check everything from **Me → Backup → Check server** in the app.

## 2. Put it on your iPhone (iOS 16.4 or newer)

1. Open your Steady address in **Safari**.
2. Tap the **Share** button, then **Add to Home Screen**, then **Add**.
3. Open Steady **from the new Home Screen icon**. Notifications only work from the icon, not from inside Safari.
4. Go to **Me**, then **Reminders**, then **Turn on automatic reminders**, then **Allow**.
5. Tap **Send a test**. A notification should arrive within a few seconds.

Then set your medication, dose day and reminder time under **Me → Medication** and tap **Save**. Reminders update automatically.

## 3. Bring over your data from the Claude version

1. In the Claude version of Steady, go to **Me → Backup → Copy backup**.
2. In the new app, go to **Me → Backup**, paste into the box, and tap **Restore**.

If you'd set up reminders in the iPhone Reminders app before, delete those so you don't get two alerts.

## What the reminders do

| Reminder | When | Tapping it |
|---|---|---|
| 💉 Dose | Your dose day and time | Opens the dose screen |
| Missed-dose check | 3 hours later, only if you haven't marked the dose taken | Opens the dose screen |
| 💧 Water | Each time you choose (default 10:00, 13:00, 16:00) | Logs +8 oz (tap Undo if not) |
| ⚖️ Weigh-in | Optional, your time | Opens the weight screen |
| 🍽️ Meal log | Evening, your time | Opens the meal screen |

Reminders use the time zone of the phone that turned them on.

## Updating

Change the files, then run `npm run deploy` again. Your data stays on the phone, and the app picks up the update the next time you open it.

## Troubleshooting

- **No "Turn on" button:** open Steady from the Home Screen icon, not from Safari.
- **"Notifications are blocked":** go to iPhone **Settings → Notifications → Steady** and turn on Allow Notifications.
- **Test failed:** run `npx wrangler tail` while you tap **Send a test** to see the server log.
- **AI says it couldn't estimate:** Workers AI's free allowance (about 10,000 "neurons" a day, roughly 100 coach replies) may be used up for the day. It resets daily, and you can still type the numbers yourself.

## Files

- `src/worker.js`: the server (push encryption, minute-by-minute reminder check, AI)
- `public/index.html`: the app
- `public/sw.js`: service worker (offline use and showing notifications)
- `public/manifest.webmanifest`, `public/icons/`: Home Screen name and icon
- `wrangler.toml`: Cloudflare settings (assets, AI, KV, cron every minute)
