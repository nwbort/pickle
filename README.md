# Pickle 🥒

A pickleball competition manager that runs on **Cloudflare Workers + D1**.
It handles registrations, draws, court assignment and live results. Every phone, tablet and TV stays in sync.

## Features

- **Tournaments with multiple events.** Each event is singles or doubles, with its own format and scoring.
- **Registration.** Players enter through a public form, or the organiser adds entries directly. You can cap entries per event. Contact details are only visible to the organiser.
- **Draw formats**
  - **Round robin:** one or more pools, scheduled by the circle method. Seeds are spread across pools in a snake pattern.
  - **Knockout:** single elimination. Byes go to the top seeds automatically.
  - **Pools, then knockout:** the top *N* from each pool qualify. Pool winners are seeded first, and teams from the same pool are kept apart in the first knockout round.
- **Courts.** You can run any number of matches at once.
  - Send a match to a court by hand, or press **Fill free courts**.
  - Auto-fill never puts a player on two courts at once, even across events.
  - With **auto-fill on result** switched on, a court is refilled as soon as its score is entered.
- **Scoring.** Enter final game scores for best of 1, 3 or 5.
  - Scores are validated: no ties, and no extra games once the match is decided.
  - Odd scores, such as an 11–10 finish, trigger a warning.
  - Walkovers and retirements can be recorded without a score.
  - Winners move through the bracket automatically.
- **Standings.** Ranked by wins, then game difference, then point difference, then head-to-head, then points scored.
- **TV display** (`#/t/<id>/display`): a full-screen court board with *Up next* and *Latest results*.
- **Live updates.** Every page polls a version counter every 4 seconds and only downloads data when something has changed.

## Roles

| Role | How | Can |
|---|---|---|
| Public | nothing | View everything (except contact details), register for open events |
| Scorer | `SCORER_PIN` | Assign courts and enter scores |
| Organiser | `ADMIN_PASSWORD` | Everything: tournaments, events, entries, seeds, draws, corrections, resets |

Log in with the button at the top right. Only the organiser can change a finished result. A change to a knockout result is refused if the next round has already been played.

## Run locally

```sh
npm install
npm run dev          # applies migrations to a local D1, then starts http://localhost:8787
npm test             # unit tests for the draw / standings logic
```

Local secrets are read from `.dev.vars`. Create it with:

```
ADMIN_PASSWORD=admin
SCORER_PIN=1234
```

## Deploy to Cloudflare

Live at **https://pickle.nicholas-twort.workers.dev**. The D1 database already exists, and its id is in `wrangler.jsonc`.
The static files are bundled into the Worker at build time (`npm run build`), so there is no separate asset upload.

```sh
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SCORER_PIN       # use something longer than 4 digits on a public URL
npm run deploy                           # applies migrations remotely, then deploys
```

## Typical tournament day

1. **Organiser:** create the tournament (set the number of courts), add events, and share the *Register* link.
2. Seed entries if you want (Event → Entries), then press **Make the draw** for each event.
3. **Scorers:** open *Courts* and press **Fill free courts**. When a match ends, press **Enter score**. If auto-fill is on, the next match goes straight onto that court.
4. For pools-then-knockout events, press **Generate knockout** once all pool matches are finished.
5. Put the **TV display** up on a screen for players.

## Project layout

```
src/worker.js        API (routing, auth, validation, D1 queries)
scripts/build-assets.mjs  Bundles public/ into the Worker (run by npm dev/deploy)
public/js/draw.js    Pure draw logic, shared by the Worker and the browser
public/js/app.js     Single-page client (vanilla JS, no build step)
public/style.css
migrations/          D1 schema
test/                node:test unit tests
```
