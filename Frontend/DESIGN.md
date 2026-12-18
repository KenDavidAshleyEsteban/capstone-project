# Gunpla Hub design system

Use [base.css](css/base.css) for the shared palette, typography, components and focus states. Keep layout rules specific to a route in its own stylesheet. [responsive.css](css/responsive.css) contains the shared navigation and grid breakpoints. The catalog workspace has its own sidebar and breakpoints in [admin-dashboard.css](css/admin-dashboard.css).

## Role experiences

| Visitor | Starting point | Main tasks | Visual cues |
| --- | --- | --- | --- |
| Guest | `index.html` | Compare grades, preview kits, find stores and browse events. Start a buyer or seller registration. | Illustrated cover, cobalt actions and public shortcuts |
| Buyer | `index.html` | Check the next pickup, open receipts, view each store wallet and collect rewards. | Personalized heading, navy wallet summary and blue account navigation |
| Seller | `seller-dashboard.html` | Review pending pickups and restock priorities, record sales, manage listings, rewards and events. | Store name, teal actions and inventory metrics |
| Administrator | `admin-dashboard.html` | Moderate videos, events and store information, manage stock across sellers and review database health. | Navy sidebar, violet actions and moderation shortcuts |

Use the validated session role to choose the interface. `data-role` changes workspace colors only. The session guard keeps sellers inside the dashboard and the server authorizes each protected action. Public kit previews return buyers to the selected kit after sign-in. Buyers must explicitly reserve the kit.

Store links filter by seller. A seller with multiple listings can have several locations, so never imply that a particular branch has the stock. Display a single store balance only for a single wallet. When several exist, direct buyers to their separate balances.

## Foundations

| Use | CSS variables | Guidance |
| --- | --- | --- |
| Page and panels | `--bg`, `--surface`, `--subtle` | Use a light gray page, white cards and subtle fills. Use navy for illustrated covers, a key metric or the administration sidebar. |
| Text | `--text`, `--body`, `--muted` | Use navy for headings, slate for body copy and muted slate for secondary details. |
| Actions | `--primary`, `--primary-hover`, `--primary-soft` | Use the role accent for the main action and its pale fill for selected items. |
| Feedback | `--success`, `--warning`, `--danger` | Pair each with the matching `-soft` background and a clear text label. Use `--accent` for the red brand detail. |
| Type | `--display`, `--font` | Space Grotesk for headings and Inter for controls and body copy. Both use local variable fonts under [vendor/fonts](vendor/fonts/). Use tabular numerals for prices and counts. |
| Scale | `--type-title`, `--type-section`, `--type-sm`, `--type-xs` | Use one page heading, then section and card headings in order. Reserve the smallest size for metadata. |
| Spacing | `--space-1` through `--space-6`, `--space-8` | Each unit is 4 px. Use 8 px inside a control, 12–16 px between controls and 20–32 px between groups. |
| Edges | `--radius-control`, `--radius-inner`, `--radius-card` | Use 10 px for controls, 12 px for nested surfaces and 16 px for cards. |
| Interaction | `--control-size`, `--focus`, `--ease` | Keep controls at least 44 px tall. Preserve keyboard focus. Apply transitions only when the user allows motion. |

## Component patterns

Use the shared shell in [app.js](js/app.js) for public, buyer and seller pages. Keep the session guard in the head before rendering. Load [icons.js](js/icons.js) before the page scripts. The catalog uses the same brand, buttons, icons and forms with its own navigation.

```html
<section class="page-head">
  <p class="kicker">Seller dashboard</p>
  <h1>Store listings</h1>
  <p>Manage your listings and map pins.</p>
</section>

<article class="info-card">
  <span class="pill yellow">Low stock</span>
  <h2>High Grade kits</h2>
  <div class="button-stack">
    <a class="ghost-btn" href="seller-dashboard.html">Dashboard</a>
    <a class="primary-btn" href="seller-dashboard.html?view=products">Manage products</a>
  </div>
</article>
```

- Use links for navigation and buttons for actions. Add `.destructive` to the button that cancels, removes, or archives an item. Keep the button that dismisses a dialog neutral.
- Use `.pill.green`, `.pill.yellow`, and `.pill.red` for success, caution, and blocked states. Always include the state in text. A plain `.pill` is informational.
- Use `.empty` for an empty list. Keep loading, success and failure messages close to the action and announce them with `role="status"` or `role="alert"`.
- Use `window.GUNPLA_ICON("store")` in a template for decorative icons. Give icon-only controls an accessible name. Mark the current page with `aria-current="page"`.
- Keep the logo linked to the current role’s home page. Its decorative lightning plays automatically for 1.2 seconds every 12 seconds. Reduced motion uses a gentle stationary glow. Forced colors mode disables the effect. Use `delayFirstStrike` when rebuilding the seller dashboard after a transaction.
- Use `.on-dark` on illustrated navy panels for light secondary buttons and focus rings. Keep photos clear of controls at every width.

## Transaction feedback

- Use a `.transaction-summary` description list for the item, store or buyer, reference and amount. Put the final price or remaining store balance in the `.total` row. Name the action on the confirmation button and provide a neutral way back.
- Keep a nearby `role="status"` element for the result. Set `data-feedback` to `pending`, `success`, `warning` or `error`. The shared `GUNPLA_BUYER.feedback(element, state, message)` writes plain text. Critical errors can use `role="alert"`.
- Disable duplicate submissions and mark the active button `aria-busy="true"` during a write. Name what is being saved. Include the server-confirmed amount or stock count when available. Preserve the confirmation if refreshing the view fails.
- A connection loss can leave the outcome unknown. Offer a read-only status check first. A retry must reuse the same request identifier and payload when the API supports it. For changes without request IDs, show the current records for review.
- Keep QR validity, collection deadlines and refunds separate. Only show points as returned after the server confirms the refund. Never put a pickup code or account token into a status message.

## Check a change

Use the [defense checklist](../DEFENSE_CHECKLIST.md) for a complete role-by-role walkthrough.

1. Test at 320, 390, 768, 981, 1024 and 1440 px. Open the compact menu at 980 px and below. Wide data tables should scroll inside their panels.
2. Tab through navigation, forms and dialogs. Verify focus visibility, disabled actions, long names, currency values and empty results.
3. Check guest discovery, buyer receipts and rewards, seller management, and the admin catalog. Ensure the seller logo and links stay in the seller workspace.
4. From `Backend`, run `npm run test:browser`, `npm run test:stores:browser` and `npm run test:videos:browser` for workflow regressions.
5. Test a delayed response, a business rejection, and a response lost after commit. Check the original record and stock or wallet balance after recovery. With reduced motion enabled, progress must be clear from the text alone.
