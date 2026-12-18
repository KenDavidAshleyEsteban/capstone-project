# Gunpla Hub system retest

## System retest after the refund correction — December 17, 2026 (Asia/Manila)

**Hold the release.** The original refund regression passed. Separate tests reproduced two critical accounting failures with inconsistent historical data. These were synthetic tests on disposable MongoDB 7.0.24 replica sets. No live data was inspected or changed.

### Critical findings

| Case | Observed | Required result |
| --- | --- | --- |
| New · Partial restore with an older collected reward | A buyer earned 100 points, collected a 50-point reward before debit tracking, then redeemed a new 50-point reward. Restoring only the wallet to its state before the second charge left 50 available and 50 spent. Expiring the newer reward returned the buyer to **100 available and zero spent**. The first reward remained collected. Stock rose from 0 to 1, no case opened and monitoring reported healthy. | Preserve the older charge. Keep the balance at 50, net spent at 50 and stock at 0 pending review of the missing newer debit. Open one case and report attention. |
| Existing · Overlapping wallet migrations | A single 100-point claim and an unexplained destination copy produced **200 spendable points** in both an admin transfer and a pooled migration. A 150-point redemption returned HTTP 201 and left 50. Preflight checks passed. | Check independent purchase evidence before combining balances. Hold ambiguous transfers for review. One receipt must never fund a 150-point redemption. Two genuine 100-point purchases must still fund it. |

The partial restore failed with one worker and two concurrent workers. Only one refund committed in either run. When both pickups had debit records, the same partial restore correctly blocked the refund and opened one case. With an intact wallet and a mix of old and new pickups, the legitimate refund returned exactly 50 points.

1. In `Backend/utils/walletEvidence.js:95–98`, `remainingSpending()` excludes older collected pickups when the expiring pickup has a debit record. The spending threshold in `Backend/utils/rewardExpiry.js:73–75` then permits an incorrect refund. Add both restore cases and the intact control to `Backend/tests/rewardExpiry.integration.test.js`. Protect previously collected charges while preserving the original missing-debit test.
2. In `Backend/utils/adminWallets.js` and `Backend/utils/storeWallets.js`, check the source and destination against unique receipt and claim history before calling `addPoints()`. Cover both paths and two-purchase controls in `Backend/tests/duplicateCredit.integration.test.js`.

### Verification results

| Check | Current result |
| --- | --- |
| Clean installs on Node.js 24.22.0 and npm 11.19.1 | 144 test packages and 108 production packages. Both dependency trees passed. Production and full audits each returned zero vulnerabilities. |
| Backend | 165 integration tests passed with zero failures or skips. Fast run passed 44 and skipped 18 database groups as designed. |
| Browser | 58 account and 25 store checks passed. Video upload, review, playback and navigation passed. |
| Production-only startup and restart with fresh data | Both workers refreshed successfully. Products, stock, events and stores returned HTTP 200. All 13 pages had the session guard and 122 local asset references loaded. |
| Original failed refund followed by a new purchase | After collection, 50 available and 50 spent. Previous stock stayed at zero. The old case stayed open. Seller collection returned 200 and replay returned 409. |
| Previous migration and TTL corrections | Case-variant copies retained 100 points and rejected a 150-point redemption. The repaired TTL scenario retained both due records and restored 50 points and one unit. |
| Source checks | 177 candidate files matched the workspace before this report edit. All 108 JavaScript files parsed. Whitespace checks passed. |

**Additional reproduced upgrade issues.** Legacy store slugs caused HTTP 500 on buyer summary and reward lists. Normalized reward keys collided during index creation (11000). Equivalent indexes named `legacy_admin` or `legacy_wallet` passed preflight and prevented restart. Product transfer returned 200 with a prior owner's pickup pending. A pickup without a store or deadline had no open case and could not produce a QR. Historical admin fulfillment returned 403 while the pending pickup blocked migration.

**Release scope.** The local candidate was based on `0c1ee67` with 35 modified and 23 untracked files, including 14 backend modules or scripts and 9 tests. Retest the exact release revision with a restored copy of the target database before rollout. No commit or push was performed.

The ignored directory `.tmp/rt0732/` contains the clean snapshots, suite logs and diagnostics. Compare `mixed-single.log`, `mixed-concurrent.log`, `missing-debit.log` and `wallet-overlap.log` to the expected balances above. The diagnostic scripts report observations and can finish successfully even when the business rule fails.

---

## Reward refund correction — December 17, 2026 (Asia/Manila)

**The incorrect reward refund is fixed and verified locally.** The separate duplicate credit risk during overlapping wallet migrations and the other open release findings below still require attention. No live records were inspected or changed.

The original diagnostic used one buyer with 100 earned points, a historical 50-point pickup missing its debit and a valid new 50-point redemption. The test retried the old refund, generated the new pickup QR and confirmed collection as the issuing seller.

| After collection | Before | After |
| --- | --- | --- |
| Wallet balance / net spent | 100 / 0 | 50 / 50 |
| Old offer stock | 1 | 0 |
| Old refund case | Closed automatically | Open for review |
| Database monitor | Healthy | Attention |
| Seller collection / repeat attempt | HTTP 200 / 409 | HTTP 200 / 409 |

New pickups record the charged wallet and points in the original redemption transaction. Historical refunds require an exact spending match after accounting for pending and collected pickups, pooled allocations and admin transfers. An unresolved debit rolls back the refund and stock return. The regression verified that a repaired debit allows one refund and one stock return.

On disposable MongoDB 7.0.24 replica sets, `npm run test:integration` passed 165 tests with zero failures or skips. `npm run test:browser` passed 58 account checks. The three new regressions in `Backend/tests/rewardExpiry.integration.test.js` and `Backend/tests/storeWalletMigration.integration.test.js` failed before their respective fixes and passed afterward.

Before rollout, review previously settled incorrect refunds separately. Older pooled imports with positive spending and no recorded store split may require manual allocation before a historical pickup can be refunded. Follow the [refund verification procedure](README.md#pickup-deadline-and-refund-policy). Avoid replaying settled transactions.

---

## Earlier pre-commit system retest — December 17, 2026 (Asia/Manila)

**Hold the release.** Two additional accounting failures reproduced on inconsistent historical records. The normal workflows and dependency audits passed. The test data was synthetic. Whether any live account has these conditions is unknown.

The candidate contained 177 files from the working tree at `0c1ee67`, including 34 modified and 23 untracked files. All matched their source before this report update. Two isolated installs excluded local configuration and installed dependencies from the lockfile. Tests used Node.js 24.22.0, npm 11.19.1 and disposable MongoDB 7.0.24 replica sets. No live connection, real email delivery, staging, commit or push took place.

| Check | Result |
| --- | --- |
| Clean installs and dependency trees | `npm ci` installed 144 packages. `npm ci --omit=dev` installed 108. Both `npm ls` checks passed. |
| Production and full audits | `npm audit --omit=dev` and `npm audit` each returned zero findings. |
| Fast tests | 44 passed. 18 database groups skipped as designed without a test URI. |
| Integration suite | 162 passed, 0 failed, 0 skipped, including the ordered database upgrade commands. |
| Browser suites | 58 account checks and 25 store checks passed. Video upload, review, private and public playback, and navigation passed. |
| Production-only startup and restart on a fresh database | Both expiry workers succeeded on each run. Products, stock, events and stores returned HTTP 200. All 13 pages loaded the session guard in the head and all 122 local asset references returned HTTP 200. |
| Static checks | All 108 JavaScript files parsed. Git whitespace checks and a separate check of untracked files passed. |
| Previous critical cases | Case-variant wallet copies backed by one 100-point purchase retained 100 and rejected a 150-point debit with HTTP 409. After TTL repair, both expired rows survived, 50 points returned and stock increased from 1 to 2. |

### Spec

| Priority | Reproduced behavior | Required regression check |
| --- | --- | --- |
| **Critical · Refund applied to a different debit** | A wallet held 100 earned and 0 spent. A historical 50-point pickup with no debit initially failed to refund. A new 50-point redemption succeeded. On retry, the old refund consumed the new spending, restored the old offer's stock from 0 to 1 and closed the case. The buyer obtained a QR and the seller collected the new reward (HTTP 200). Replay returned 409. The buyer still had 100 points and 0 spent. Monitoring reported healthy. | In `Backend/utils/rewardExpiry.js`, require evidence of the original debit before refunding or releasing inventory. Extend `Backend/tests/reconciliation.integration.test.js` with an intervening purchase. The old case must stay open until reconciled. A valid new purchase must remain charged. |
| **Critical · Overlapping admin and pooled migrations** | In separate fixtures, one 100-point claim had an original balance and a pre-existing, unexplained 100-point copy at the destination seller. Both admin transfer and pooled migration on buyer summary produced 200 spendable points. A 150-point redemption returned 201 and left 50. All migration checks passed. Controls with two genuine purchases also had 200, correctly. | Check independent receipts and spending before `addPoints()` in `Backend/utils/adminWallets.js` and `Backend/utils/storeWallets.js`. Block ambiguous merges for review. Extend `Backend/tests/duplicateCredit.integration.test.js` with both paths and controls. A single purchase must never fund 150 points. |
| High · Legacy owner IDs | A wallet and an enabled offer with the store slug `baguio-station` passed preflight. One buyer summary and both buyers' reward lists then returned 500. Monitoring remained healthy. | Filter invalid owner IDs before user queries in `Backend/routes/buyerRoutes.js` and `Backend/utils/storeRewards.js`. Flag unresolved owners and preserve access to valid offers. |
| High · Offer key collisions | Stage 3 normalized two offers into the same seller and reward key without an existing unique index. All stages passed, then creating the index failed with MongoDB error 11000. | In `Backend/utils/sellerIds.js`, detect conflicting normalized keys before any writes. Require review and verify index creation. |
| High · Administrator index name | An equivalent partial unique index named `legacy_admin` passed preflight. Startup failed with MongoDB error 85. | Align `Backend/utils/adminIndex.js` with `Backend/server.js`. Reuse compatible indexes or flag the conflict before upgrading. |
| Medium · Missing funding store | A historical pickup with no store or deadline stayed ready for pickup. Its QR returned 409 while health reported zero open issues. | Queue it for review in `Backend/utils/reconciliation.js` and show the buyer the review status. Never guess a refund destination. |

### Standards

| Priority | Documented expectation and observed behavior | Next check |
| --- | --- | --- |
| High · Wallet index name | The stage 3 index check in `README.md` passed with a unique buyer/store index named `legacy_wallet`. Preview and apply reported enforcement. Creating the schema index failed with error 85 and a real restart was refused. | Align `Backend/utils/sellerIds.js` with `Backend/models/LoyaltyWallet.js` and `Backend/server.js`. Test both names through restart. |
| High · Product transfer | `README.md` requires every linked pickup to settle. `Backend/controllers/productController.js` returned 409 for a matching owner but allowed transfer with a prior owner's pending pickup (HTTP 200). | Count all pending pickups for the product across owners in transfer and stock checks. |
| Medium · Admin guidance | The documented admin pickup workflow returned 403 for the issuing admin. The pending pickup correctly blocked migration. The guide also says admin-owned inventory can accrue points despite verified-seller requirements. | Clarify settlement and verified seller rules in `README.md`. Preserve seller-only fulfillment. |
| Low · Test isolation | `Backend/tests/adminIndex.integration.test.js` uses a process ID alone for the database name. `README.md` promises unique test names. No collision occurred. | Use a unique suffix and the documented prefix consistently. |

**Review summary.** Six specification findings, led by the incorrect refund and overlapping balances. Four standards findings, led by the wallet index startup failure and product transfer. The expiry workers still duplicate sweep error handling. Consider separating worker monitoring from case management in `Backend/utils/reconciliation.js`.

### Before release

1. Preserve the refund regression checks above and correct the remaining overlapping wallet credit issue. Recheck the remaining failures on an isolated restore of the target database before rollout.
2. Include the 14 untracked backend modules and scripts plus 9 test files in the reviewed change set. A tracked-files-only commit omits required imports. Include both package files.
3. Repeat the clean install, both audits, integration and three browser suites from `Backend` on the exact release revision. Verify startup and restart against the upgraded database as well as a fresh one.

Local diagnostic scripts and logs are under the ignored directory `.tmp/pre17/`. The two accounting cases use `missing-debit.cjs` and `wallet-overlap.cjs`. These scripts print observations against the saved candidate. Compare the results to the expectations above. An exit code of zero only means the diagnostic completed.

---

## Dependency recheck — December 17, 2026 (Asia/Manila)

**The working tree passed. Commit `0c1ee67` still has the original dependency finding.** The same production audit ran against both sets of package files. The committed files were read into an isolated directory without changing branches.

| Source | Production findings | Critical | Mongoose | MongoDB driver | proxy-addr |
| --- | ---: | ---: | --- | --- | --- |
| Commit `0c1ee67` | 6 | 3 | 9.6.2 | 7.2.0 | 2.0.7 |
| Workspace lockfile | 0 | 0 | 9.13.6 | 7.9.1 | 2.0.8 |

The full workspace audit also returned zero findings. All 144 installed package versions matched the lockfile. The integration suite passed 162 tests with no failures or skips on a disposable replica set.

The dependency updates were uncommitted at verification time. Include `Backend/package.json` and `Backend/package-lock.json` together in the release. From `Backend` in a clean checkout of the release commit, run `npm ci`, `npm audit --omit=dev`, `npm audit` and `npm run test:integration`. No live deployment was inspected or changed.

## Dependency audit correction — December 16, 2026 (Asia/Manila)

**Resolved in the workspace and tested with clean installs.** No live deployment or database was changed. Both npm audit commands exited successfully after updating the dependency tree.

| Audit | Before | After |
| --- | --- | --- |
| `npm audit --omit=dev` | 6 affected packages, including 3 critical | 0 |
| `npm audit` | 11 affected packages, including 5 critical | 0 |

| Previously critical production package | Previous version | Verified locked version |
| --- | --- | --- |
| `mongoose` | 9.6.2 | 9.13.6 |
| `mongodb` | 7.2.0 | 7.9.1 |
| `proxy-addr` | 2.0.7 | 2.0.8 |

Express 5.3.0 and Mongoose 9.13.6 bring in the updated runtime dependencies. The lockfile also resolves `body-parser` 2.4.0, `qs` 6.17.2 and `semver` 7.8.6. The test harness now uses `mongodb-memory-server` 12.0.0 and shares the same MongoDB driver as Mongoose. The test database remains MongoDB 7.0.24. The existing `npm run dev` command now uses Node's built-in watcher, removing the flagged nodemon dependency chain. A change to an imported fixture triggered a reload.

| Check on Node.js 24.22.0 and npm 11.19.1 | Result |
| --- | --- |
| Integration suite in a clean install and the refreshed workspace | 162 passed, 0 failed, 0 skipped in each run |
| Account and store browser suites | 58 and 25 checks passed |
| Video browser suite | Upload, review and playback passed |
| Production-only `npm ci --omit=dev` | Startup and restart passed in production mode on a disposable replica set. Both workers reported success and the product and stock feeds returned HTTP 200. |

The audit results reflect the registry advisories available during this run. Recheck the lockfile before rollout. The other open data migration findings in the earlier retest still require attention.

## Legacy TTL index correction — December 16, 2026 (Asia/Manila)

**Fixed and verified on disposable MongoDB 7.0.24 replica sets.** No live database was configured or modified. Existing deployments need the [TTL index checks and repair](README.md#legacy-ttl-indexes) before starting the upgrade. MongoDB can continue deleting records while the app is stopped. Previously deleted pickups and reservations need reconciliation against backups and transaction evidence.

The same timed test ran before and after the change with the TTL monitor polling once per second. Both deadlines passed between application sweeps.

| After the next sweep | Before repair | After repair |
| --- | ---: | ---: |
| Retained reward records | 0 | 1 |
| Retained reservation records | 0 | 1 |
| Buyer wallet | 50 points | 100 points |
| Product stock | 1 unit | 2 units |

The regression tests verified that repeat sweeps did not return points or stock twice. Stages 5 and 6 repair one collection at a time. Their read-only previews detect custom, hidden, partial and zero-second TTL indexes even when normal indexes exist. The repair preserves ordinary indexes and refuses to remove unique or unrelated TTL indexes automatically.

Fresh startup and restart both passed. Adding a legacy TTL index blocked startup. A stage 5 index-only repair removed the affected index, after which the server started, both workers reported success and the public catalog returned HTTP 200. When an unsafe index appeared during operation, the admin panel warned and the affected new transactions returned HTTP 503 without deducting points or stock. Retries of recorded requests and existing refunds still worked.

| Verification with locked dependencies | Result |
| --- | --- |
| `npm run test:integration` | 162 passed, 0 failed, 0 skipped |
| `npm run test:browser` | 58 checks passed |
| `npm run test:stores:browser` | 25 checks passed |
| `npm run test:videos:browser` | Passed |
| Static checks | 106 JavaScript files parsed, 122 local asset paths and all 13 page guards verified, Git whitespace passed |

The dependency audit was addressed in the later correction above.

## Duplicate wallet credit correction — December 16, 2026 (Asia/Manila)

**Fixed and verified on disposable databases.** Stage 3 now checks claimed receipts, point claims and reward debits for each buyer and seller before combining wallet copies. It also checks archived merges from the earlier implementation. No production database was configured or changed. The other findings in the earlier retest remain open.

| Scenario | Verified result |
| --- | --- |
| One 100-point claim, two wallet copies | Preview showed a correction from 200 to 100. Two successive migration runs left one 100-point wallet. A 150-point reward returned HTTP 409 without changing points or stock. |
| Two genuine 100-point purchases with identical wallet totals | The buyer kept all 200 points. One 150-point redemption succeeded, leaving 50. A second attempt failed. |
| Earlier inflated merge followed by a purchase and redemption | The verified current balance fell from 150 to 50. The later credit and debit were preserved. |
| Missing purchase evidence or spending above verified earnings | Stage 3 flagged the buyer and seller for review and refused to write. |
| Pending and already refunded pickups | Pending costs remained reserved. An expired pickup refunded once and subsequent migration preserved the refund. |

The locked dependency install passed 156 integration tests with zero skips and 57 account browser checks. The original diagnostic and a separate command-line preview, apply and repeat check also passed. Regression coverage lives in `Backend/tests/duplicateCredit.integration.test.js` and `Backend/tests/sellerIds.integration.test.js`.

Follow the [wallet reconciliation checks](README.md#wallet-reconciliation-checks) on a restored database before applying stage 3. Merged balances without an archive or remaining duplicate cannot be identified automatically by this migration.

## Earlier retest — December 16, 2026 (Asia/Manila)

**Hold the production upgrade.** The automated suites passed again. Additional tests reproduced incorrect wallet credit, missing refunds and stock returns under legacy TTL indexes, and startup failures on older schemas. These are synthetic reproductions. No production connection or backup was available to establish which conditions exist in the target database.

The retest covered the working tree based on `0c1ee67`, including untracked application files. A separate copy used Node.js 24.22.0, npm 11.19.1, `npm ci` and disposable MongoDB 7.0.24 replica sets. No application code, lockfile or live records changed during this retest.

| Check | Observed |
| --- | --- |
| `npm run test:integration` | 152 passed, 0 failed, 0 skipped |
| `npm run test:browser` and `npm run test:stores:browser` | 57 account checks and 25 store checks passed |
| `npm run test:videos:browser` | Upload, review, playback and navigation passed |
| Ordinary startup and restart | Both workers reported success and the public product endpoint returned HTTP 200 |
| Static checks | 102 JavaScript files parsed, 122 local asset references resolved across 13 HTML pages, all 13 loaded the session guard in the head, Git whitespace passed |
| `npm audit --omit=dev` | Exit 1. Six affected packages, three critical, one high and two moderate |
| `npm audit` including development packages | Exit 1. Eleven affected packages, five critical, two high and four moderate |

The earlier production audit rated `mongoose@9.6.2`, `mongodb@7.2.0` and `proxy-addr@2.0.7` critical, `body-parser@2.2.2` high, and `qs@6.15.1` and `semver@7.8.5` moderate. These are package audit ratings. The retest did not assess application exploitability. The subsequent dependency correction cleared these findings and aligned the local `nodemailer` installation with the locked `10.2.1`.

## Spec

| Priority | Reproduction and observed behavior | Correction and acceptance check |
| --- | --- | --- |
| Critical · Steps 2–3 · Fixed locally | With one 100-point receipt and claim, two copies of its wallet with different seller ID casing previously merged into 200 points. | The corrected migration leaves the control and copied wallet at 100 points each. See the follow-up above. |
| Critical · Steps 5–6 · Fixed locally | Legacy TTL indexes previously deleted both due rows between sweeps. | `Backend/utils/expiryIndexes.js` now detects unsafe indexes and supports separate repairs. The timed retest retained both records and restored points and stock. |
| High · Steps 3 and 8 | A wallet and an enabled reward with legacy store ID `baguio-station` passed every audit. The affected buyer's summary and both buyers' rewards lists changed from HTTP 200 to 500. Health stayed healthy. | In `Backend/routes/buyerRoutes.js:131` and `Backend/utils/storeRewards.js:92–96`, exclude invalid IDs from ObjectId queries and queue unresolved ownership. Keep legitimate catalog slugs separate from wallet owner IDs. |
| High · Step 3 | Without the historical reward unique index, two offers sharing an ID under different seller ID casing became identical keys. All stages passed. Startup index creation failed with MongoDB error 11000. | In `Backend/utils/sellerIds.js:20–33,72–82`, detect post-normalization offer collisions before writing. Require a reviewed mapping and verify index creation. |
| High · Step 4 | A matching partial unique admin index named `legacy_admin` passed preflight. The schema requested `single_admin`, produced error 85 and prevented restart. | Align `Backend/utils/adminIndex.js:10–12` with `Backend/server.js:33`. Reuse a compatible existing index or report the conflict before migration. Test startup with both names. |
| Medium · Steps 1 and 8 | A historical pickup with no store and no deadline stayed ready for pickup. The QR endpoint returned HTTP 409 and the dashboard reported healthy with zero cases. | In `Backend/utils/rewardExpiry.js:19` and `Backend/utils/reconciliation.js:77–119`, flag missing funding stores for manual review and show the buyer a review status. Never infer the refund destination. |

## Standards

| Documented expectation | Result and action |
| --- | --- |
| `README.md:32` requires all linked pickups to settle before transfer | `Backend/controllers/productController.js:64–70` filters by the current store. A pending pickup under a previous owner allowed a third seller transfer with HTTP 200. Matching ownership returned HTTP 409. Check the product ID across owners. |
| `README.md:104` suggests honoring old admin pickups through the existing workflow | The migration correctly blocks a pending admin pickup. The issuing admin received HTTP 403 from the seller-only verification endpoint. Document a supported settlement path and plan for the waiting period before stopping service. |
| `README.md:193` describes unique test database names | Several tests use different prefixes. `Backend/tests/adminIndex.integration.test.js:10–13` uses a process ID alone. Use a random suffix consistently before dropping a test database. No collision occurred in this run. |

Two maintainability observations are separate from these discrepancies. Both expiry modules duplicate index checks. A shared check could validate fields and TTL options. Separating migration, monitoring and case handling in `Backend/utils/reconciliation.js` would let each be tested independently.

**Review summary.** Six spec findings, led by duplicate credit and TTL deletion. Three documented discrepancies, led by the pending pickup transfer. Two additional design observations.

### Reproduction and release criteria

Run the four suites and both audits from `Backend`. Local evidence is in the ignored directory `.tmp/system-retest/2026-12-16-hardening/`. Its `results.json` contains captured output and audit totals. The six standalone probes use disposable data and print observations. Compare their output to the acceptance checks above even when a probe exits successfully.

Before applying any migration, review a restored copy of the target database for ambiguous balances, legacy IDs, conflicting keys and incompatible indexes. Rehearse the documented upgrade in order, verifying each step. Require a successful restart, correct credit and stock totals, and review of every unresolved pickup. Include the required untracked application files in the release.

---

## Earlier database hardening verification — December 16, 2026 (Asia/Manila)

All eight corrections passed local verification against disposable MongoDB 7.0.24 replica sets. No live database connection was configured. No live records were read or changed.

| Order | Check | Verified outcome |
| --- | --- | --- |
| 1 | Admin wallet transfers | Outstanding pickups and mixed-case admin IDs block transfers. Due refunds return to the original wallet. |
| 2 | Wallet accounting | Invalid balances block migration. MongoDB rejects direct writes that break the earned, spent and balance equation. |
| 3 | Seller ID normalization | Case variants and exact duplicate wallet records merge once, preserve totals and support one subsequent refund. |
| 4 | Administrator uniqueness | Concurrent creation permits one admin. Pre-existing conflicts require manual review. |
| 5 | Collection deadlines | Fast and slow application clocks cannot change the outcome of a collection or refund. |
| 6 | Reservation expiry | A 48-hour hold returns stock once. The original owner must still hold the product. |
| 7 | Public stock | Both public catalog endpoints exclude ineligible owners. Admin catalog management remains available. |
| 8 | Reconciliation | Failed operations produce durable cases. Retrying cannot duplicate credits. Inventory notes require a verified admin. Stale worker heartbeats trigger a warning. |

The upgrade test ran the command-line tools against a separate database, checked each stage before continuing and verified that out-of-order startup and migration attempts left earlier data unchanged. See the [ordered database upgrade](README.md#ordered-database-upgrade) before starting an existing deployment.

| Final check | Result |
| --- | --- |
| Fresh copy of the working files with `npm ci` | Locked dependencies installed and `npm ls --depth=0` passed |
| `npm run test:integration` | 152 passed, 0 failed, 0 skipped |
| `npm run test:browser` | 57 checks passed |
| `npm run test:stores:browser` | 25 checks passed |
| `npm run test:videos:browser` | Passed |
| New installation and restart | Both expiry workers reported success. Admin uniqueness and wallet validation were active. |
| Syntax and whitespace | 102 JavaScript files parsed and `git diff --check` passed |

Rehearse on a restored copy of the target database. The 48-hour reservation window is a policy choice. Confirm it before applying stage 6. Check archived balances, duplicate source transactions, missing funding stores and outstanding admin pickups against original purchase records.

---

## Previous retest — October 28, 2026 (Asia/Manila)

The eight prioritized security, account-isolation, verification, buyer-workflow,
and database-testing items have been implemented and checked locally. Tests use
real Express HTTP endpoints and disposable MongoDB replica sets. No application
or production database was used, and no real email was sent.

| Check | Result |
| --- | --- |
| `npm run test:integration` | 63 passed, 0 failed, 0 skipped |
| `npm run test:browser` | 24 checks passed using real API responses and an isolated Edge profile |
| JavaScript syntax | 63 application/test files passed; dependencies and bundled vendors excluded |
| HTML asset references | All local script and stylesheet paths exist |
| `git diff --check` | Passed |
| `npm audit --json` | 0 reported vulnerabilities |
| Startup and admin seeding smoke | Invalid email configuration rejected before startup; explicit seeded admin signed in successfully |

## Prioritized work completed

| Priority | Original finding | Result |
| --- | --- | --- |
| Critical | Fallback admin password and automatic admin creation during login | Removed. Login authenticates existing verified accounts only. Public admin registration is blocked; explicit seeding remains available. |
| High | Previous buyer's receipts and points remained after switching accounts | Buyer records are scoped by authenticated database account. Shared demo data is discarded, active state clears on sign-out/switch, and stale responses cannot populate another account. |
| High | Verification provider rejection was reported as success; failed/expired delivery had no recovery | Provider error results return recoverable HTTP 503. Resend supports pending accounts, expiring hashed tokens, one-use verification, and a 60-second cooldown. |
| High | Server accepted malformed emails and short passwords | Registration validates field types, email format, username length, and passwords of at least 8 characters and at most 72 UTF-8 bytes. Admin seeding enforces its stronger minimum and the same byte limit. |
| High | Local startup omitted email settings and failed during SDK import | Explicit local file-email mode and provider settings are documented in `.env.example`. Configuration is validated before app import. The private outbox cannot be placed inside `Frontend`. |
| Medium | Verification links and redirects were hard-coded | Links use `BACKEND_URL`; successful verification redirects to `FRONTEND_URL`. Production requires HTTPS URLs and provider email mode. |
| Medium | Reservations, receipts, QR claims, points, and rewards depended on browser demo records | Authenticated APIs persist these records. Transactions protect inventory, completion, claims, and point spending; real QR encoding and decoding replace simulations. |
| Testing | Database-backed authenticated workflows remained unverified | Reproducible integration and browser commands start and stop their own disposable replica sets. All database test groups ran successfully. |

## Behavior verified

- An absent admin account cannot be created by attempting either fallback or
  configured admin credentials. Invalid account input and public admin creation
  are rejected through HTTP.
- Real registration writes a private local verification message. Its link
  verifies the account, redirects to the configured frontend, and enables login.
  Expired, replaced, and replayed links fail. Simulated provider rejection can be
  recovered with resend, and concurrent resends respect the cooldown.
- Reserving a kit holds inventory once without producing a receipt or points.
  Competing reservations cannot oversell. Repeated cancellation restores stock
  once. Unverified stores cannot accept new reservations.
- Only the owning store can complete pickup. Repeated completion creates one
  sale and one private buyer receipt, without another stock deduction. Receipt
  prices retain the reservation quote, including fractional currency amounts.
- QR images require the owning buyer's authentication. Forged tokens and another
  buyer's token are rejected. Simultaneous claims credit points once, and
  simultaneous reward redemptions cannot overdraw the wallet.
- The browser journey registered and verified two buyers and a seller, signed in
  through the login form, reserved a kit, completed pickup through the seller UI,
  displayed its real QR, uploaded that QR image into the scanner, claimed 400
  points, and redeemed a 350-point reward, leaving 50 points. Switching to the
  second buyer showed zero points and no receipts or redemptions, even after
  planting legacy demo data in browser storage.
- Buyer pages and the populated receipt/QR modal fit 1440, 390, and 320 px. No
  uncaught JavaScript errors occurred in the browser journey.
- Existing catalog ownership, seller sales, revenue history, events/RSVP
  concurrency, and moderated video upload/review/playback integration tests also
  passed against the disposable database.

## Environment-specific follow-up

- Set production `RESEND_API_KEY`, a verified `EMAIL_FROM`, HTTPS base URLs, and
  the actual database/JWT settings before deployment. Live recipient delivery
  and physical camera scanning were not exercised; the file-email and QR-image
  upload paths were exercised fully.
- Existing pending verification links from before the hashed-token change need
  **Resend verification email**. Existing unverified admin accounts also need
  verification; seeding preserves existing credentials.
- Purchases are settled during in-store pickup. There is no online payment
  provider. Manual walk-in seller sales have no buyer attribution and cannot
  generate buyer loyalty points.
- Rewards use the four server-configured catalog entries and persist pickup
  codes/status. Store fulfillment is handled directly; there is no seller
  pickup-code consumption screen. Seller offer availability remains local to
  each seller account.
- Password reset and exact storefront-map verification remain outside these
  eight prioritized fixes.

## Reproduce and inspect evidence

From `Backend`, run `npm run test:integration` and `npm run test:browser`. Both
commands own their disposable database; they do not use `MONGODB_URI`. See README
for binary caching, browser executable configuration, and local email settings.

Ignored local evidence includes `.tmp/workflow-integration/final-tests.log`,
`.tmp/workflow-integration/final-browser.log`, and the timestamped
`.tmp/browser-workflows/` results and mobile receipt screenshot. Earlier
`.tmp/system-retest/` artifacts contain the original failing probes; the current
tests supersede their fixture-only results.
