# Gunpla Hub defense checklist

Use a disposable demo database. Keep the projector on the application and leave passwords, email verification links, private QR codes and database credentials off the shared screen.

## Before the session

- [ ] Follow [Run locally](README.md#run-locally). Confirm the app can reach a MongoDB replica set. Start the app with `npm start` in `Backend` and open the configured frontend URL.
- [ ] Open separate browser profiles for guest, buyer, verified seller and administrator. Tabs in the same profile share login state. Verify the accounts ahead of time.
- [ ] Prepare one verified seller with a store listing and a ₱1,000 kit with 3 available units. Use a buyer with zero points at this store and no active holds.
- [ ] Have the same seller enable a 60-point reward with 2 units of dedicated stock. Keep the reward inventory separate from the kit for this example.
- [ ] Prepare a future confirmed workshop with seats available and a short approved guide video. Verify the venue network, map tiles, projector scaling and camera access. Bring a second device or use the manual pickup code.
- [ ] Open **Database health & reconciliation** as administrator. Investigate unexpected warnings before the demonstration. Keep a record of the initial inventory, sales and points.

## Device and release checks

- [ ] Review `git status --short` before committing. Include `Frontend/images/icon2.png`, `Frontend/js/icons.js` and both WOFF2 files with their licenses under `Frontend/vendor/fonts/`. From a fresh checkout, load the home page and seller dashboard and confirm the logo, icons and fonts render.
- [ ] Open the demo over HTTPS on the presentation phone. Check Safari on an Apple device and the browser you will present with. Open the mobile menu, preview a kit and close the dialog. Use separate buyer and seller profiles.
- [ ] Open a disposable pickup QR on the buyer device. On the seller device choose **Scan pickup QR** and allow camera access. Verify the reward, stop scanning and confirm that the camera indicator turns off. Leave the pickup uncollected until the planned handoff.
- [ ] Try denying camera access. Verify that **Upload QR image** still works or open **Use a manual code instead** on the buyer device and **Verify code** on the seller device. These methods share one pickup. Restore the site's camera permission before presenting.
- [ ] On the venue network, open **Stores**, select a pin and check the address and directions. If imagery fails, use **Retry map** when back online. Confirm the filter and selected location remain available. Keep the address handy if external services are unavailable.

## Ten-step rehearsal

Allow about eight minutes. These checks follow the UI roadmap. Switch browser profiles when a step changes roles.

| Done | Area | Demonstration and expected result |
| --- | --- | --- |
| ☐ | 1. Design system | Compare the guest, buyer, seller and admin headers. Check the PNG logo and favicon, visible keyboard focus and text on status indicators. |
| ☐ | 2. Homepage and navigation | Open the menu on a phone. Move through links with Tab, open a submenu with the arrow keys and dismiss it with Escape. The seller logo returns to the dashboard. A seller opening `discover.html` stays in the seller workspace. |
| ☐ | 3. Product catalog | Search by the demo SKU, apply the grade filter and open the kit. Show the price, seller, photo, stock and pickup terms. As a guest, sign-in returns to the kit and waits for a reservation action. |
| ☐ | 4. Reservations | As the buyer, reserve one kit. Show the 48-hour deadline, amount due and reference. Match that reference in the seller pickup queue. Confirm only after simulating payment and handoff in the demo environment. |
| ☐ | 5. Store points and rewards | Show the automatic receipt credit. Redeem the reward at its issuing store. Have the seller verify the code and confirm once. Show the collected state, then verify the same code again to demonstrate duplicate protection. |
| ☐ | 6. Seller analytics | Check receipt revenue and available units. Select **Demo preview** and **Next 30 days**. Expand the seven daily totals. Explain that the projection uses a seven-day average. Return to **Saved store sales**. |
| ☐ | 7. Administration | Show the catalog, video review and database checks. If a demo inventory issue exists, enter a draft and refresh checks. The draft remains attached to that issue. Leave real issues untouched. |
| ☐ | 8. Community | Browse the guide, scale comparison, store directory and events as a guest. As a buyer, RSVP and check **My RSVPs**. As a seller, open the map picker, move with arrow keys and cancel with Escape. |
| ☐ | 9. Mobile and accessibility | At 320 and 390 pixels, inspect filters, the QR dialog, the seller chart and stock cards. Check keyboard-only use, zoom and reduced motion. Try the video preview using Enter and verify that focus reaches the player. |
| ☐ | 10. Final inspection | Refresh the buyer and seller views. Match the totals below. Sign out of the seller profile and verify public browsing returns. Rehearse once using the actual projector and devices. |

## Verify the numbers

These values assume the starting data above and no other transactions.

| Checkpoint | Available kits | Completed sales change | Store wallet | Available rewards |
| --- | ---: | ---: | ---: | ---: |
| Start | 3 | ₱0 | 0 pts | 2 |
| Reserve one kit | 2 | ₱0 | 0 pts | 2 |
| Confirm payment and pickup | 2 | +₱1,000 | 100 pts | 2 |
| Redeem once | 2 | +₱1,000 | 40 pts | 1 |
| Collect, then present the used code | 2 | +₱1,000 | 40 pts | 1 |

**Talking points**

- A reservation holds inventory. The completed pickup records the sale and earns one point per full ₱10. Recording that pickup again as a manual sale would double-count it.
- A wallet belongs to one store. Only the issuing seller can confirm the reward handoff.
- The signed QR lasts five minutes. Refreshing it is free and keeps the seven-day collection deadline. An uncollected reward releases its stock and refunds the full point cost to the original store wallet. A pending refund still needs confirmation.
- To show cancellation separately, create and cancel a second reservation. Verify that available kit stock returns to 2 and the sales and wallet totals stay the same.

## Recovery and evidence

- [ ] If a response is lost, use the status check or same-request retry shown on screen. Verify the receipt or pickup before submitting a new transaction.
- [ ] If the camera fails, use the manual code with the issuing seller. If tiles fail, show the address and store directory. For a connectivity outage, use saved demo evidence and label it as recorded.
- [ ] Run the suites below from `Backend`. Keep the summaries with the date and revision tested. Re-run after any last-minute changes.

```sh
npm run test:integration
npm run test:browser
npm run test:stores:browser
npm run test:videos:browser
```

## Local audit results

The December 17, 2026 rehearsal used an isolated browser profile and disposable MongoDB data. The amounts in the walkthrough above are an example for the presenter. The automated tests use their own fixtures.

| Check | Result |
| --- | --- |
| Integration tests | 166 passed, zero skipped |
| Account workflows | 76 passed, including hold recovery, seller isolation, RSVP filtering and admin drafts |
| Store workflows | 26 passed, including keyboard pin placement and cancellation |
| Video workflows | Passed upload, preview, review and playback checks |
| Responsive inspection | 24 page and role combinations across 320, 390, 768, 981, 1024 and 1440 px. No page overflow. Rechecked narrow filter labels after visual review. |

### December 18, 2026 follow-up

| Check | Result |
| --- | --- |
| Header and favicon | The shared header and all page favicons use `images/icon2.png`, a 192 × 150 transparent PNG (23,783 bytes). Check the wing gaps against the navy admin sidebar. |
| Edge | 77 account checks and 27 store checks passed. Video upload, preview and playback passed. Camera tests used simulated input, including a missing API, denied permission and a busy camera. |
| Firefox 162.0.1 on Windows | 24 views across 320, 390, 768, 980, 981, 1024 and 1440 px passed. Checked role navigation, product dialogs, unavailable camera guidance, blocked map imagery, seller redirection and logout. |
| Live map in Edge | All six visible OpenStreetMap tiles loaded at 390 px with a test store pin. Checked the generated directions URL. A separate offline test restored imagery using a local test tile and retained the search and pin. |

Physical QR scans, Safari, external directions, screen-reader output and the venue connection remain on the rehearsal checklist.

## Rehearsal record

| Date and revision | Device and browser | Presenter | Result and follow-up |
| --- | --- | --- | --- |
|  |  |  |  |
