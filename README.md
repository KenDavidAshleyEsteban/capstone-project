# Gunpla Hub

Use the [defense checklist](DEFENSE_CHECKLIST.md) for the ten-step walkthrough, demo data, expected balances and recovery checks.

Sellers manage products in **Seller Dashboard → Manage products**. Admins manage products at `/admin-dashboard.html`. The catalog supports adding and editing kits, price and stock changes, photo uploads or URLs, search, filters, and pagination. Products and uploaded photos are saved in MongoDB and loaded by the public home and discovery pages.

## Run locally

1. Install Node.js 20.19 or newer and have MongoDB Atlas or a local MongoDB replica set ready. Reservations, stock deductions, points, and redemptions use transactions and require a replica set.
2. In `Backend`, run `npm ci` to install the versions in `package-lock.json`. Use `npm ci --omit=dev` for a production-only installation.
3. Copy `Backend/.env.example` to `Backend/.env`. Set `MONGODB_URI` and a long random `JWT_SECRET`. Keep the supplied local `EMAIL_MODE=file`, `BACKEND_URL=http://127.0.0.1:5000`, and `FRONTEND_URL=http://127.0.0.1:5000` settings for local development.
4. For an existing database, follow [the ordered database upgrade](#ordered-database-upgrade) first. Run `npm start` from `Backend`. For local development, `npm run dev` uses [Node.js watch mode](https://nodejs.org/docs/latest-v20.x/api/cli.html#--watch) to restart when the entry point or an imported module changes. A fresh installation initializes the wallet validator and indexes automatically.
5. Open `http://127.0.0.1:5000/login.html`. Register a buyer or seller, open the verification link from the newest matching message in `.tmp/email-outbox/*.json`, then log in. File mode saves private development messages without sending email. Seller registration opens the dashboard's verification screen. After email verification, seller sign-in opens `/seller-dashboard.html`.

Signed-in sellers use the Seller Dashboard for analytics, product management, store listings, and events. The frontend verifies the current account role before rendering a page and redirects sellers from other frontend routes. Signing out reopens the public home page.

To create the first admin, set `ADMIN_EMAIL`, `ADMIN_USERNAME`, and a strong `ADMIN_PASSWORD` in `.env`, then run `npm run seed:admin`. This does not replace an existing admin or reset its password. Remove the seeding password from `.env` afterward. The old seed script included a database credential in source control; rotate that credential if it is still active.

Login only authenticates existing verified accounts. Public registration cannot create admins, and login never creates one from environment credentials. New accounts require a valid email, a username of 2–80 characters, and a password of at least 8 characters and at most 72 UTF-8 bytes. Admin seeding requires at least 12 characters within the same byte limit.

For actual email delivery, set `EMAIL_MODE=resend`, `RESEND_API_KEY`, and `EMAIL_FROM` using a verified sender domain. Set `BACKEND_URL` to the API origin and `FRONTEND_URL` to the frontend origin for that environment; production requires HTTPS and disallows file mode. Startup reports missing settings before importing the application. `EMAIL_OUTBOX_DIR` is optional, relative to `Backend`, and must stay outside the public `Frontend` directory.

Verification links expire after 24 hours. Login and registration offer **Resend verification email** for pending accounts, expired links, and delivery failures. Successful sends have a 60-second resend cooldown. A rejected provider response returns HTTP 503 and leaves the account recoverable immediately through resend. Old verification links issued before the hashed-token upgrade must be replaced through resend. Existing unverified admin accounts also need email verification; seeding preserves existing credentials.

The static Vercel sites at `https://www.gunplahub.live` and `https://gunplahub.live` use `https://capstone-project-35cd.onrender.com/api`. Other deployments, including Vercel previews, default to `/api` on their own origin. Local file previews and loopback Live Server ports 5500/5501 use `http://localhost:5000/api`.

For separate hosts, set the optional public `GUNPLA_API_URL` in the Express environment to the full API base, including its path, for example `https://api.example.com/api`. Restart the server. Production requires HTTPS. A separately hosted static frontend can set `window.GUNPLA_API_URL` before loading `js/session.js`. That browser setting takes precedence. Keep secrets out of both values. The email verification settings `BACKEND_URL` and `FRONTEND_URL` are independent.

The [frontend design system](Frontend/DESIGN.md) documents shared CSS variables, locally hosted fonts, navigation, controls and responsive layouts. Storefront and login illustrations use local images. Shopping and management pages use light surfaces to keep inventory, pricing and status labels legible.

## Catalog behavior

- Admins can manage all products and moderate reservations. Only verified sellers can own storefront inventory. Admin-owned, unverified and unassigned products stay visible in admin inventory but cannot be reserved or sold. Cancel existing ineligible holds before reassignment. Verified sellers manage only their own products.
- Both public product feeds show only verified sellers' inventory. Transfers wait for every reservation and linked reward pickup to settle. A blocked transfer returns HTTP 409 and saves none of the requested changes. Stock edits must leave space for the return of all reserved units and outstanding product rewards. A historical owner mismatch blocks stock returns until an administrator reconciles it.
- Older products may have store slugs such as `baguio-station`. An admin can edit each product and select its actual store owner to make it available in that seller's catalog. Store names are never used as proof of ownership.
- SKU values are unique. Leave the SKU blank for a new product to generate one automatically.
- Stock must be a nonnegative whole number. Automatic availability is out of stock at 0 units, low stock at 1–5, and available at 6+. Pre-order and Restock Soon can be selected explicitly.
- Upload JPG, PNG, or WebP files up to 2 MB. Uploaded photos are stored as data URLs in the product document, so details and photos save together without a separate file-storage service. Photo URLs are also supported. Removing a photo replaces it with a placeholder.
- Products, sales, buyer reservations, receipts, QR point claims, points, and reward redemptions are database-backed. Seller offer availability remains a per-account browser convenience and is not a buyer receipt or source of loyalty points.

## Buyer reservations, receipts, and rewards

Reservations expire **48 hours** after creation. The buyer and seller see the pickup deadline. At the deadline, completion and cancellation close even if the background sweep has yet to run. The worker restores the held quantity to the original store once, records `Expired`, and creates no sale, receipt or points. Expiration history remains available. Existing holds without a deadline receive a full window at upgrade.

Buyers reserve a catalog kit for in-store pickup. Reserving holds stock atomically and saves the quoted price, but creates no receipt or points. The buyer or owning store can cancel to return stock once. In **Seller dashboard → Buyer reservations**, the owning seller completes pickup after the purchase is settled in store; this creates one completed sale and a receipt for the buyer without deducting stock again. No online payment provider is integrated.

Buyer reservations and stock-deducting seller sales share a conditional atomic `findOneAndUpdate`: the database matches `stock >= requested quantity`, then updates stock, availability, and the product version in one operation. Two buyers requesting the last unit get one successful reservation and one HTTP 409 conflict; stock stays at zero. The operation runs in the same transaction as the reservation or sale, so a failed save rolls back the deduction. Retrying the same request ID returns the saved result without deducting again, including a seller sale that consumed the last unit. Stale catalog edits cannot overwrite the resulting inventory version. `Backend/tests/stockConcurrency.integration.test.js` covers these races and rollback using a disposable replica set.

Once the store or an admin confirms payment and pickup, the buyer automatically earns **1 point per full ₱10** of the reserved purchase total. The sale, receipt and points are saved together. Repeated confirmations earn nothing extra. Purchases below ₱10 still receive a receipt. Open Receipts, Points and Rewards pages check for pending pickup changes every 15 seconds while visible and idle.

For older unclaimed receipts, open **Receipts → View QR**. Scan the code with another device or save and upload the QR image on **Scan QR**, then choose **Claim receipt points**. The backend checks receipt ownership and prevents repeat claims. Camera access requires HTTPS or localhost.

### Store wallets and rewards

- **Points** shows one wallet per buyer and catalog owner. A store means the seller account identified by the product's `storeId`. Multiple directory listings belonging to that account share a wallet. Two sellers with the same display name stay separate. A short ID appears alongside the name to help distinguish them.
- **Receipts** displays an informational total across wallets. Points from a pickup or older QR claim go to the store on the receipt, including when an admin confirms that seller's pickup. Walk-in sales without a buyer account do not generate buyer points.
- **Seller Dashboard → Store rewards** lets verified sellers create their own rewards or customize one of four starter rewards. Set a title, description, point cost and stock source, then enable the offer for buyers. A new reward starts paused unless the seller enables it. Only the owning seller can edit, restock, pause or resume it. Custom rewards can also be archived. Admin-owned products can accrue points but cannot offer seller rewards.
- **Rewards** groups offers by store and shows available points, any shortfall and remaining stock. A 350-point reward requires 350 points in that wallet, even if the buyer has enough across several stores. Sold-out rewards cannot be redeemed. **Refresh rewards** checks for new stock and updated terms.

### Reward inventory and pickup

| Stock source | Deduction per redemption | Where to restock |
| --- | --- | --- |
| Dedicated units or slots | One reward unit or service slot | Edit the reward's remaining count |
| Shared catalog product | One available unit of the linked product, shared with reservations and sales | Products or Stock Control |
| Unlimited | No stock deduction | No restock required |

The dashboard's 15-second stock checks compare reward versions and linked products. Cards refresh after changes while the editor is closed. A stale save asks the seller to refresh. A missing, reassigned or unavailable linked product stops redemption. Pausing or archiving an offer preserves existing pickup codes.

### Recovering an interrupted redemption

If a connection drops after confirmation, choose **Check status** in the dialog or **Check redemption status** on the Rewards page. Reopening Rewards also checks the saved request automatically. A successful lookup reopens the original pickup or shows its collected or refund status. Checking never initiates a purchase.

If the server has no matching record yet, review the offer and choose **Retry redemption**. The client checks once more and reuses the original request ID if no record exists. A delayed first response and a retry can therefore produce only one pickup and one debit. If the status service is unavailable, try checking again later.

The browser saves the request ID, seller ID, reward ID and quoted revision before sending. Recovery is scoped to the signed-in buyer and API address. The authenticated `GET /api/buyer/redemptions/by-request/:requestId` lookup returns the original result and current store balance. The saved request is removed after the result is shown or the purchase is definitively rejected. If you switch devices or clear site data, check **Your reward pickup records** before redeeming again.

### Pickup deadline and refund policy

- Buyers have **seven days (168 hours)** from redemption to collect. The exact deadline appears in local time in the buyer's pickup history and the issuing seller's preview. The seller must confirm **before** that time. Opening a preview, refreshing a QR or editing an offer never extends the window.
- At the deadline both the QR and the manual code stop working. Uncollected rewards automatically refund **100% of the original point cost** to the buyer's wallet at the issuing store. There is no fee. The original debit and refund remain in point activity. Net points spent decrease, and lifetime earnings stay unchanged. Collected rewards receive no expiry refund.
- Expiry releases one dedicated unit or one unit of the original linked product. Unlimited rewards release no stock. Archiving or pausing a reward keeps its pickup deadlines and does not republish it on refund. Outstanding pickups reserve room for returns and block transfers of held products and changes away from dedicated inventory while units are held.
- The server runs a sweep on startup and every minute after the previous sweep finishes. Account and pickup checks also process overdue rewards. During downtime the deadline still applies, and refunds resume when the server returns. A transaction commits expiry, wallet credit and stock changes together. A failed refund is retried. Monitor server logs for `Reward refund failed` and reconcile inconsistent wallets before retrying.
- **Refund verification.** New pickups record the charged wallet and points in `rewardredemptions.debit` in the same transaction as the debit. Refunds protect other pending and collected charges, including spending moved by an administrator or allocated from a pooled wallet. A failed check leaves the pickup in **Refund pending**, preserves stock and points, and keeps the reconciliation case open.
- **Historical refunds.** For pickups without a debit record, the wallet's net spending must match the full store redemption history plus imported spending. If a previous pooled migration has positive spending and no `loyaltywallets.spentByStore`, review the original claims and receipts in their migration order. Verify each store's share against the original pooled spending before recording the reviewed array of `{ storeId, spent }` entries. Use one entry per contributing store with its lowercase account ID and positive integer points. Leave the case open if the split is uncertain.
- **Before retrying a refund**, verify the original charge, wallet ownership, any imported spending and the remaining pending and collected charges against the transaction records. Never increase spent points solely to clear a case. Retry through the admin dashboard after correcting the underlying records. Confirm a single credit, the correct stock return and closure of the case. Audit any incorrect refunds that already settled separately.
- **Upgrade** — Stop older instances before starting the new server. Existing pending pickups with a store ID receive seven days from their first upgrade. Records without an issuing store still need manual review. Older unlinked pickups lack a reliable stock snapshot. Their points are refunded, and `rewardredemptions` records with `inventoryReview: true` require a stock check. This flag also covers missing, full or reassigned inventory. Check the original deduction before adjusting stock manually.

### Single-use reward pickup

1. **Buyer** — The pickup QR appears immediately after redemption. Reopen it under **Rewards → Your reward pickup records → Show pickup QR**. Each signed QR lasts up to five minutes or until the pickup deadline, whichever comes first. Select **Refresh QR** during the pickup window to get a new image without spending more points. Keep the image and manual code private.
2. **Seller** — Open **Seller Dashboard → Store rewards → Scan pickup QR**. Allow camera access over HTTPS or localhost, or upload the buyer’s QR image. If scanning is unavailable, the buyer can reveal the 24-character manual code and the seller can enter it under **Verify code**. Receipt codes for earning points cannot be used here.
3. **Handoff** — Check the reward, store and pickup reference. Scanning previews the record. Select **Confirm pickup** and wait for a successful response before handing over the item. If a connection drops, verify again to check the saved status. If a QR expires before confirmation, ask the buyer to refresh it and rescan. Never issue a second item for a collected reward.

The buyer's open QR checks status every four seconds while visible. The history entry shows the time and method of collection. Earlier rewards without an owning store ID need manual review.

Only the buyer who redeemed the reward can fetch `GET /api/buyer/redemptions/:id/qr` and `GET /api/buyer/redemptions/:id/status`. QR images are generated on demand, signed separately from receipt tokens using the existing `RECEIPT_QR_SECRET` or `JWT_SECRET` fallback, and contain no manual pickup code. Every unexpired QR and the manual code refer to the same single-use record. Only the issuing seller can verify or confirm it through `POST /api/buyer/store/redemptions/verify`. A conditional update from **Ready for pickup** to **Collected** records the seller, time and method. Verification and fulfillment never debit the wallet or inventory again.

The API accepts `GET` and `POST` on `/api/buyer/store/rewards` and versioned `PATCH` and `DELETE` on `/api/buyer/store/rewards/:id`. The seller account determines ownership. `POST /api/buyer/redemptions` takes `storeId`, `rewardId`, the displayed `revision` and a unique `requestId`. The server checks the current price and terms, then saves the stock deduction, store wallet debit and pickup record in one transaction. A retry returns the original record, including after an archive. The summary's `balance` is informational. Claim and redemption responses return the affected store's balance.

At startup, the server initializes `storerewards` and imports earlier `User.rewardIds` opt-ins as unlimited starter rewards. Existing edits are preserved, and the old field is cleared only after copying. New stores begin with the starter rewards paused. No manual import is required.

### Ordered database upgrade

Back up the target replica set, rehearse on a restored copy, and pause writers during migration. Run the commands from `Backend` with `MONGODB_URI` pointing to the intended database. The migration account needs permission to create indexes and configure collection validation. Keep previews and transfer plans private. Existing installations check prerequisites before starting workers or serving requests.

**Check [legacy TTL indexes](#legacy-ttl-indexes) before step 1.** MongoDB continues deleting eligible documents even when the application is stopped. Admin wallet settlement can assign pickup deadlines before the usual expiry stages.

For each numbered database stage below, run `npm run db:stage -- N` for a read-only preview. An incomplete stage reports a nonzero exit code. Inspect the results, then run `npm run db:stage -- N --apply` for that stage alone. Repeat the preview and require `invalid: 0` and `enforced: true` before continuing. Each apply command checks earlier database stages first. If a check fails, stop and review the affected data before retrying. Restore from the backup if a rollback is necessary.

1. **Protect outstanding pickups.** Run `npm run wallets:admin`. Review mixed-case admin IDs and duplicate balances before correcting IDs. Use `npm run wallets:admin -- --settle-due` to grant missing store-backed admin pickups seven days and refund only those already due. Active pickups block transfers. Wait for their deadlines or honor the pickups through the existing fulfillment workflow. Recheck before continuing. If a refund fails, reconcile its original debit and wallet before retrying.

   For each `destinations` entry in the preview, assign the verified seller ID supported by the original sale and seller approval. Each key is `adminId:buyerId`. Resolve split obligations manually. Never infer ownership from a current catalog entry. Run `npm run wallets:admin -- --apply /path/to/reviewed.json` if transfers are needed. A transaction preserves source snapshots in `adminwallettransfers`, moves wallet totals and claims, and routes future receipt credits while preserving original sales and receipts. Repeat the preview and check balances. Require empty `outstanding`, `noncanonical` and `destinations` results.
2. **Validate wallet totals.** Run stage `2`. Reconcile invalid ledgers against the original transactions. MongoDB requires nonnegative safe integers and enforces `balance = lifetimeEarned - lifetimeSpent` on store wallets.
3. **Normalize seller IDs and reconcile duplicate credits.** Run stage `3` even if an earlier release already merged wallets. Review the [wallet reconciliation checks](#wallet-reconciliation-checks) below before applying. Resolve unverified owners and conflicting reward keys first. Check the unique buyer/store index and compare totals after migration.
4. **Restrict administrators.** Run stage `4`. Resolve conflicting admin accounts explicitly. A partial unique index permits at most one admin. A new installation can still seed its first admin.
5. **Use MongoDB time.** Run stage `5`. Verify the pickup deadline index and missing deadlines. The primary's clock governs QR validity, collection and refund timestamps. An existing deadline never moves. Pickups without a known funding store need manual review.
6. **Expire reservations.** Run stage `6`. Verify the reservation deadline index and the 48-hour grace window for existing holds. Neither expiry index deletes records.
7. **Verify public inventory.** Run `npm run test:integration`. This query change has no migration. Check both `/api/products` and `/api/products/stock` against verified, unverified and reassigned fixtures. Admin catalog access must remain intact.
8. **Reconcile and monitor.** Run stage `8` to index open cases and import unresolved historical stock reviews. Start the server, verify both workers under **Admin dashboard → Database health & reconciliation**, and inspect outstanding cases before resuming normal operations.

### Legacy TTL indexes

Reward pickups and reservations must survive their deadlines so the workers can refund points and restore stock. Inspect both collections immediately when upgrading. The following previews are read-only. A nonzero exit with a populated `ttlIndexes` list means automatic deletion is active.

| Collection | Preview from `Backend` | Remove reviewed deadline TTL indexes |
| --- | --- | --- |
| `rewardredemptions` | `npm run db:stage -- 5 --ttl-only` | `npm run db:stage -- 5 --ttl-only --apply` |
| `reservations` | `npm run db:stage -- 6 --ttl-only` | `npm run db:stage -- 6 --ttl-only --apply` |

1. Confirm the target database, preserve backups and index definitions, and pause application writes and other index changes. Review each reported name, key and expiry interval. Zero seconds, custom names, hidden indexes and partial filters can all cause deletion.
2. Use the apply command only for an affected collection. It needs permission to drop indexes. It removes only nonunique single-field TTL indexes on `collectBy` for rewards or `expiresAt` for reservations. Any other TTL index on that collection blocks automatic changes and needs database administrator review. Preserve any uniqueness requirements when replacing such an index.
3. Repeat that collection's preview and require `ttlIndexes: []` and `enforced: true` before continuing. Index changes are separate from data transactions. If a command fails partway, inspect the current indexes again. The `--ttl-only` operation never backfills dates or runs settlement. Continue with the ordered upgrade from step 1. Full stages 5 and 6 also check for unsafe indexes before backfilling and verify the regular status/deadline indexes.
4. Check past deadlines against pre-deletion backups, debits, refunds and inventory movements. Removing an index cannot recover deleted records. Reconcile missing obligations individually and verify that a refund or stock return has not already posted. Avoid restoring old records directly into a live database with an active TTL index.

Startup refuses unsafe TTL indexes. If one appears while the server is running, the admin database panel reports it. New redemptions or reservations in the affected collection return HTTP 503 before deducting points or stock. Existing request lookups and worker sweeps remain available for surviving records. Restrict index management to trusted operators and remove the unsafe index promptly.

### Wallet reconciliation checks

Run `npm run db:stage -- 3` from `Backend` on a restored copy first. The preview groups exact duplicates and differently cased seller IDs by buyer and seller. It also checks earlier merges recorded in `sellerwalletmerges` that have no verification stamp. A previously combined balance without an archive or remaining duplicate needs a separate ledger review.

- `duplicateGroups` counts current duplicate pairs. `pendingMergeGroups` counts earlier merges awaiting verification.
- `adjustments` lists each proposed balance change. Check the recorded and verified values against the underlying purchases. Each positive claim must match a unique claimed receipt for that buyer and credited seller. A copied 100-point wallet backed by one purchase retains 100 points. Two distinct 100-point purchases retain 200.
- `review` lists inconsistencies that block the entire stage. Resolve missing or conflicting evidence, ambiguous historical spending and overdrawn accounts against original transactions. Keep the existing records until the discrepancy is understood. The migration never resets a deficit to zero.

Ready and collected rewards count as spending. Expired rewards with recorded refunds do not. After checking the backup, pausing writers, and confirming stages 1 and 2, run `npm run db:stage -- 3 --apply`. The transaction rechecks the ledger, records the original snapshots and verified totals, and normalizes references together. Rerun the preview and require zero pending groups, no adjustments or reviews, and `enforced: true` before proceeding. The verification stamp prevents a later rerun from replaying old credits.

### Refund and inventory review

The admin panel reads `GET /api/admin/database?page=1` on demand. It lists open cases oldest first, 50 at a time, and checks wallet totals, database protections, overdue records and both workers. The sweeps run on startup and every minute after completion. A worker without a successful run for three minutes needs attention. Heartbeats persist in `expiryworkers`.

Failures persist in `reconciliationcases` under one ID per operation and record. After correcting the original ledger, ownership or capacity issue, **Retry** runs the same conditional transaction as automatic processing. Concurrent retries cannot issue a second credit or inventory return. If points were refunded but stock is ambiguous, check the original deduction and reconcile the physical inventory before saving a review note. This closes only the stock review and records the administrator and time. It leaves both stock and points unchanged.

### Upgrading existing wallets

Deploy the frontend and backend together after the ordered upgrade. The `storeloyaltywallets` collection has a unique compound index on `buyerId` and `storeId`. The old `loyaltywallets` collection and its buyer-only index remain intact.

On the first summary, claim or redemption, the server matches older point claims to the buyer's receipts. Earlier pooled spending consumes the oldest credits first because historical redemptions lack a funding store. The migration saves the split and marks the original wallet with `migratedAt` in one transaction. It preserves the unspent total, original pickup records and codes.

If receipts, claims or redemptions disagree with the original totals, the buyer sees a review notice and can continue using new earnings. Review that buyer's historical records against the original purchases and correct the discrepancy. The next summary retries the migration. Never assign credits by a display name.

Signing out or switching accounts clears visible buyer state. Legacy browser demo receipts, reservations, balances, and rewards are discarded and never imported as real purchases. Seller offers use account-specific browser keys.

## Automatic stock monitoring

The home page, discovery catalog, product dashboard, and seller dashboard poll the database every 15 seconds while visible. The lightweight `/api/products/stock` and authenticated `/api/admin/stock` responses omit product photos. Seller snapshots are scoped to the signed-in owner; admins can monitor all catalog stock. Each page shows the last successful check, supports **Check stock now**, and displays offline, retry, paused, or sign-in-required states without clearing the last known stock.

The seller dashboard updates unit totals, low/zero-stock alerts, stock rows, stock health, and prediction stock coverage without replacing the sale draft or forecast selections. Product editors and unsaved stock-row edits pause checks; **Reset** discards a stock-row draft and resumes synchronization. Discovery keeps search and grade/skill filters. Hidden tabs pause and resume when visible. Requests do not overlap, and failed requests retry on the next interval. Product updates include the version originally edited, so a newer sale or inventory update produces a conflict instead of being overwritten.

## Recording sales

In **Seller dashboard → Record a sale**, choose the product, quantity, unit price, and sale date, then save the completed sale. The API verifies store ownership, stores an itemized receipt in MongoDB, and refreshes revenue, product-demand signals, sales history, and predictions. The overview, sales form history, and predictions cover the last 28 days and exclude seed/demo receipts and reservations. Recording an offer sale also saves its revenue through this API; offer availability itself remains local.

**Receipt revenue** supports Daily, Weekly, and Monthly grouping with Last 28 days, Last 90 days, and Last 365 days history ranges. Totals and receipt counts use only the signed-in store's completed database sales, including offer sales. Philippine sale dates define the calendar day, weeks run Monday–Sunday, and months are grouped by calendar year and month. Zero-sales days remain visible; boundary weeks/months count only dates within the selected range. Controls preserve the sale draft and retain their selection when a sale refreshes the dashboard. The seller page requests up to 366 days of authenticated sales history, while the other overview panels still use 28 days.

**Deduct quantity from current stock** saves the receipt and stock change in one transaction, prevents overselling, and updates availability. This needs MongoDB Atlas or a MongoDB replica set. For sales whose stock changes were already recorded, or a standalone development database, clear that checkbox to save the sale without changing stock. Historical dates clear it automatically. Request IDs prevent unchanged retries from recording or deducting the same sale twice.

## Seller predictions

Open `seller-dashboard.html#sellerPredictions` as a seller to predict revenue, kit demand, days of stock remaining, and reorder quantities for the next 7, 14, or 30 days. The forecast extends the last seven calendar days' daily average, including days with no sales. It needs receipts on at least three days across seven calendar days within the last 28 days. The chart distinguishes historical revenue from predicted revenue; the panel explains the method and limited-history cases.

Forecasts use only the signed-in store's completed database receipts with a matching `storeId` and a `source` of `sale` or `seller-offer`. Itemized kit quantities use `lineItems: [{ productId, quantity }]` matched to catalog SKUs or database IDs. Receipts without item details can support revenue estimates but cannot support kit stock estimates. Simulated kit sales are excluded. **Demo preview** generates a separate sample history without saving it or changing stock. Product management uses the shared dark theme, warm accents, and wallpaper background.

## Visual beginner guide

The guide uses the supplied grade photos in equally sized frames, an interactive six-grade explorer, and illustrated clipping/cleanup steps. The scale comparison uses the supplied Entry Grade Nu, Master Grade ZZ, and Perfect Grade Nu photos with approximate model-specific body heights and a separate funnel-height note. The diagrams and controls support small screens and keyboard interaction and link to BANDAI's grade overview and building instructions.

## Community event details

Verified sellers open **Seller Dashboard → My events** to publish, edit, or cancel their own events. The first visit opens the creation form if the seller has no events. **Cancel event** asks for confirmation, marks the public listing as cancelled, and closes new RSVPs while preserving the event details and existing reservations.

The server records the signed-in creator’s account ID when publishing an event. `GET /api/events/mine` returns that seller’s listings. Edits and cancellations check ownership and the event revision together. Admins manage all events, including samples and older listings without a recorded creator. Only admins can view attendee identities.

The Events page includes search and event-type filters. Each listing shows a full date, start/end time in Philippine time, venue/address and directions, and admission fee. Expand **View full event details** for activities, what to bring, included materials, audience, capacity, registration deadline/link, accessibility, organizer contacts, rules, and cancellation/refund policy.

Events and RSVPs are stored in MongoDB. On first startup, the server initializes an empty events collection with the unconfirmed samples in `Backend/data/sampleEvents.json`; subsequent startups preserve admin edits. The Events page loads `/api/events` and shows an error/retry state if the API cannot be reached. Existing browser-only event interests are not imported as reservations.

Sign in as an admin and open **Events → Add event** or **Edit event** to manage all event details. Confirmed events require a date, start/end times in Philippine time, venue/address, organizer, PHP admission fee (`0` for free), and capacity (1–10,000). Missing sample details display **To be announced**, and sample/cancelled/past events cannot accept new RSVPs. An optional registration deadline closes at the end of that Philippine calendar day; booking always closes when the event starts. Admins can view attendee usernames and RSVP timestamps. Event edits use a revision check and cannot reduce capacity below the current RSVP count.

Buyers use **RSVP · Going** to reserve one seat or **Cancel RSVP** to release it. The server verifies the current account from the database, saves one RSVP per account per event, checks deadlines and available seats, and prevents concurrent requests from overbooking. Repeating the same action is safe, including after a lost response. Reservations survive reloads and sign-ins on other devices. Public responses include attendance totals and only the current account's RSVP; attendee identities are available only to admins. These atomic event updates work on standalone MongoDB as well as replica sets. Any admission fee or additional registration requirement is arranged directly with the organizer.

## Build video uploads and admin review

Buyers submit MP4, WebM, or Ogg files up to 100 MB from the beginner guide. The uploader shows transfer progress, then reports **Pending admin review** after the server finishes saving and validating the file. **My uploads** shows the filename, uploader, submission date, size, current status, and review notes. Videos and metadata are stored centrally in MongoDB/GridFS rather than only in the browser. Existing browser-only videos must be submitted again; they are not automatically published.

Admins open **Product dashboard → Review build videos** (`/video-review.html`) to filter uploads by status, preview private submissions, and approve or reject them. Rejections require a reason. Each decision records the reviewer, time, note, and an audit-history entry. Only approved videos and their content are public. An owner can withdraw a video, and an admin can reject a previously approved video to unpublish it. Authenticated previews stay private; public playback supports byte ranges. File type/size checks and upload failures are enforced on the server. No external file-storage key is needed.

Restart the backend after pulling these changes: `server.js` now runs the same Express application used by the tests, including the sales, events/RSVP, and video routes, initial sample-event setup, and frontend assets.

## Verification

After a dependency change, run `npm ci`, `npm audit --omit=dev` and `npm audit` from `Backend`. Check the production and full dependency trees separately. Include both `package.json` and `package-lock.json` in the release. The database schema and test replica set version are independent of the MongoDB driver version.

The public Stores page (`/store.html`) starts with an empty directory and loads saved listings from `/api/stores`. Verified sellers add and manage their own listings in **Seller Dashboard → Store listings**. Listings support full addresses, barangay, descriptions, specialties, contact details, websites, and opening hours. Name, address, and city are required. Sellers can enter latitude and longitude or pick a location on the map. The directory publishes the saved listings, and admins can manage them from the Stores page. Editing or deleting requires the current revision to prevent overwriting another change. Directory entries are separate from seller accounts and catalog ownership. No example shops or ratings are supplied.

Search filters store cards and map pins together. **Show all stores** clears the search. Google Maps directions use the submitted address, and Street View links are available for stores with coordinates. Leaflet 1.9.4 and its assets are bundled in `Frontend/vendor/leaflet`. OpenStreetMap tiles require internet access; address and directions links remain usable if tiles cannot load. The initial map view is Baguio, and saved pins determine the displayed area. See the [Leaflet setup guide](https://leafletjs.com/examples/quick-start/), [OpenStreetMap tile policy](https://operations.osmfoundation.org/policies/tiles/), and [Google Maps URL documentation](https://developers.google.com/maps/documentation/urls/get-started).

Restart the backend to enable the new stores routes. Run `npm run test:stores:browser` from `Backend` to check buyer creation restrictions, seller submissions, edits, reload persistence, ownership, removal, map and search behavior, and desktop and mobile layouts. Evidence is saved under `.tmp/store-workflows`.

Run these commands from `Backend`:

```sh
npm test
npm run test:integration
npm run test:browser
```

`npm test` runs fast checks and skips database groups unless `TEST_MONGODB_URI` is explicitly set to a disposable replica set. `test:integration` creates and stops its own temporary MongoDB replica set and runs every test without using the application `MONGODB_URI` or an inherited `TEST_MONGODB_URI`. The first run downloads MongoDB 7.0.24 into ignored `.tmp/mongodb-binaries`; set `MONGOMS_SYSTEM_BINARY` to a compatible existing executable when downloading is unavailable. Test databases have unique `gunpla_*_test_*` names and are dropped after the tests.

Integration coverage includes authentication and verification recovery, inventory and seller permissions, sale/reservation retries and overselling, receipt privacy, concurrent QR claims and reward redemptions, revenue history, events/RSVP capacity and ownership, and moderated video upload/review/playback. Email uses private file output; the provider-rejection case uses a simulated external response and sends nothing.

`test:browser` also owns a temporary replica set, starts the real Express app, and opens an isolated headless Chromium profile. It verifies registration and email links, browser logins, buyer reservation, seller pickup completion, QR image upload, simulated camera scanning, store points, seller reward editing, inventory conflicts, redemption, one-time pickup and account switching. It checks buyer pages at 1440, 390, and 320 px and saves evidence under `.tmp/browser-workflows`. Edge/Chrome/Chromium is detected automatically. Set `BROWSER_PATH` if installed elsewhere. A physical camera and live email-provider delivery require separate environment-specific checks.
