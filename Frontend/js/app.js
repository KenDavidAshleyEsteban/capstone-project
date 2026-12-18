(() => {
  "use strict";

  const DATA = window.GUNPLA_DATA;
  const app = document.getElementById("app");
  const page = document.body.dataset.page || "home";
  const session = window.GUNPLA_SESSION;
  const { api: API, currentAccount, sellerHome } = session;
  const sellerProducts = `${sellerHome}?view=products`;
  const sellerStores = `${sellerHome}?view=stores`;
  const sellerRegistration = `${sellerHome}?registration=pending`;
  const pendingSellerKey = "gunpla.sellerRegistration";
  const params = new URLSearchParams(location.search);
  const sellerView = params.get("view");

  const keys = {
    receipts: "gunpla.receipts.v1",
    transactions: "gunpla.transactions.v1",
    redemptions: "gunpla.redemptions.v1",
    inventory: "gunpla.inventory.v1",
    reservations: "gunpla.reservations.v1",
    sellerOffers: "gunpla.sellerOffers.v1"
  };

  const read = (key, fallback) => {
    try {
      const value = JSON.parse(localStorage.getItem(key));
      return value ?? fallback;
    } catch {
      return fallback;
    }
  };

  const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  const money = (value) => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(value);
  const byId = (id) => document.getElementById(id);
  const { feedback, uncertain } = window.GUNPLA_BUYER || {};
  const roleLabels = {
    guest: "Guest",
    admin: "Admin",
    buyer: "Buyer",
    seller: "Seller"
  };
  let navOutsideCloseBound = false;
  let activeStockMonitor;
  let drawPublicProducts;
  let buyerSnapshot = null;
  let pickupTimer;
  let holdDeadlineTimer;
  let stopScanner = () => {};
  let stopPickupQr = () => {};
  let modalRevision = 0;
  const reservationRequests = new Map();
  const sellerRevenueSettings = { period: "daily", days: 28 };

  function currentRole() {
    return currentAccount()?.role || "guest";
  }

  function roleHome(role) {
    if (role === "admin") return "admin-dashboard.html";
    if (role === "seller") return sellerHome;
    return "index.html";
  }

  function signOut() {
    const seller = currentRole() === "seller";
    clearBuyerState();
    app.replaceChildren();
    session.clear();
    if (seller) window.location.replace("index.html");
    else window.location.href = "login.html";
  }

  const icon = window.GUNPLA_ICON;

  function accountChip() {
    const account = currentAccount();

    if (!account) {
      return `<a class="login-chip" href="login.html">${icon("account")} Login</a>`;
    }

    return `<button class="login-chip" id="logoutBtn" type="button">${roleLabels[account.role]} Logout</button>`;
  }

  function getReceipts() {
    return buyerSnapshot?.accountId === currentAccount()?.id ? buyerSnapshot.receipts || [] : [];
  }

  function getTransactions() {
    return buyerSnapshot?.accountId === currentAccount()?.id ? buyerSnapshot.transactions || [] : [];
  }

  function getRedemptions() {
    return buyerSnapshot?.accountId === currentAccount()?.id ? buyerSnapshot.redemptions || [] : [];
  }

  function clearBuyerState() {
    stopPickupQr();
    clearTimeout(pickupTimer);
    buyerSnapshot = null;
    reservationRequests.clear();
    stopScanner();
    // Old demo data is never migrated into a real account.
    [keys.receipts, keys.transactions, keys.redemptions, keys.reservations].forEach((key) => localStorage.removeItem(key));
  }

  function buyerClient() {
    return window.GUNPLA_BUYER.create({ api: API, account: currentAccount(), getAccount: currentAccount });
  }

  async function loadBuyerSummary(onChange) {
    clearTimeout(pickupTimer);
    buyerSnapshot = null;
    const summary = await buyerClient().summary();
    if (summary.accountId !== currentAccount()?.id) throw new Error("Account changed. Sign in again.");
    buyerSnapshot = summary;
    watchPickups(summary, onChange);
    return summary;
  }

  // Check reservation IDs while waiting. Refresh wallet totals at the next reward deadline.
  function watchPickups(summary, onChange = pages[page]) {
    const pending = new Set(summary.reservations.filter(row => row.status === "Reserved").map(row => row.id));
    const nextDeadline = summary.redemptions.reduce((next, item) =>
      item.status === "Ready for pickup" && item.collectBy ? Math.min(next, Date.parse(item.collectBy)) : next, Infinity);
    if (!pending.size && !Number.isFinite(nextDeadline)) return;
    const refreshAt = Date.now() + nextDeadline - (Date.parse(summary.serverTime) || Date.now());
    const client = buyerClient();
    const canRefresh = () => !document.hidden && !byId("modal")?.classList.contains("show")
      && !document.activeElement?.matches("input, select, textarea");
    function schedule() {
      const delay = refreshAt - Date.now();
      const wait = delay > 0 ? delay : 15000;
      pickupTimer = setTimeout(check, pending.size ? Math.min(15000, wait) : wait);
    }
    async function check() {
      if (buyerSnapshot !== summary) return;
      if (canRefresh() && Date.now() >= refreshAt) return onChange();
      if (pending.size && canRefresh()) {
        try {
          const { ids } = await client.pendingReservations();
          if (buyerSnapshot !== summary) return;
          if (canRefresh() && (ids.length !== pending.size || ids.some(id => !pending.has(id)))) {
            return onChange();
          }
        } catch (error) {
          if (error.code === "ACCOUNT_CHANGED" || [401, 403].includes(error.status)) return;
        }
      }
      if (buyerSnapshot === summary) schedule();
    }
    schedule();
  }

  const defaultSellerOffers = [
    {
      id: "offer-nippers",
      name: "Entry Nippers",
      category: "Tool",
      price: 420,
      stock: 14,
      status: "Available",
      description: "Budget side cutters for clean first-kit runner cuts."
    },
    {
      id: "offer-hobby-knife",
      name: "Hobby Knife",
      category: "Tool",
      price: 260,
      stock: 10,
      status: "Available",
      description: "Precision knife for careful nub cleanup and decal trimming."
    },
    {
      id: "offer-sanding-set",
      name: "Sanding Stick Set",
      category: "Supply",
      price: 180,
      stock: 22,
      status: "Available",
      description: "Mixed grit sanding sticks for smoothing gate marks."
    },
    {
      id: "offer-panel-service",
      name: "Panel Lining Service",
      category: "Service",
      price: 350,
      stock: 6,
      status: "Bookable",
      description: "Store-assisted panel lining for one HG or EG kit."
    }
  ];

  function getSellerOffers() {
    const id = currentAccount()?.id;
    return id ? read(`${keys.sellerOffers}:${id}`, defaultSellerOffers) : [];
  }

  function setSellerOffers(offers) {
    const id = currentAccount()?.id;
    if (id) write(`${keys.sellerOffers}:${id}`, offers);
  }

  function navItem(id, label, href) {
    const activePage = page === "seller" && ["products", "stores", "events"].includes(sellerView) ? `seller-${sellerView}` : page;
    const current = activePage === id;
    return `<a class="${current ? "active" : ""}" href="${href}"${current ? ' aria-current="page"' : ""}>${label}</a>`;
  }

  function navMenu(id, label, items) {
    const active = items.some((item) => page === item.id);
    const menuItems = items.map((item) => navItem(item.id, item.label, item.href)).join("");

    return `
      <div class="nav-menu ${active ? "active" : ""}" data-nav-menu="${id}">
        <button class="nav-menu-trigger ${active ? "active" : ""}" type="button" aria-expanded="false" aria-controls="nav-${id}">
          ${label}
        </button>
        <div id="nav-${id}" class="nav-dropdown">
          ${menuItems}
        </div>
      </div>
    `;
  }

  function closeNavMenus(exceptMenu = null) {
    document.querySelectorAll("[data-nav-menu]").forEach((menu) => {
      if (menu === exceptMenu) return;
      menu.classList.remove("open");
      menu.querySelector(".nav-menu-trigger")?.setAttribute("aria-expanded", "false");
    });
  }

  function visibleNavItems() {
    const role = currentRole();
    if (role === "seller") {
      return [
        navItem("seller", "Dashboard", sellerHome),
        navItem("seller-products", "Manage products", sellerProducts),
        navItem("seller-stores", "Store listings", sellerStores),
        navItem("seller-events", "My events", `${sellerHome}?view=events`),
        navMenu("seller-analytics", "Store tools", [
          { id: "seller-pickups", label: "Pickup queue", href: `${sellerHome}#sellerPickups` },
          { id: "seller-sales", label: "Record a sale", href: `${sellerHome}#sellerSales` },
          { id: "seller-rewards", label: "Store rewards", href: `${sellerHome}#sellerRewards` },
          { id: "seller-stock", label: "Stock control", href: `${sellerHome}#sellerStock` },
          { id: "seller-offers", label: "Offers and services", href: `${sellerHome}#sellerOffers` },
          { id: "seller-revenue", label: "Sales analytics", href: `${sellerHome}#sellerRevenue` },
          { id: "seller-predictions", label: "Predictions", href: `${sellerHome}#sellerPredictions` },
          { id: "seller-insights", label: "Insights", href: `${sellerHome}#sellerInsights` }
        ])
      ].join("");
    }

    const publicLinks = [
      { id: "home", label: role === "buyer" ? "My hub" : "Home", href: "index.html" },
      { id: "discover", label: "Discover", href: "discover.html" },
      { id: "guide", label: "Guide", href: "beginner-guide.html" },
      { id: "stores", label: "Stores", href: "store.html" },
      { id: "events", label: "Events", href: "events.html" }
    ];
    const buyerLinks = [
      { id: "receipts", label: "Receipts", href: "receipts.html" },
      { id: "points", label: "Points", href: "points.html" },
      { id: "rewards", label: "Rewards", href: "rewards.html" }
    ];
    const items = publicLinks.map((item) => navItem(item.id, item.label, item.href));

    if (role === "buyer") items.push(navMenu("buyer", "My account", buyerLinks));
    if (role === "admin") {
      return [
        navItem("admin", "Dashboard", "admin-dashboard.html"),
        navItem("video-review", "Video review", "video-review.html"),
        navItem("events", "Events", "events.html"),
        navItem("stores", "Stores", "store.html"),
        navMenu("storefront", "Storefront", publicLinks.slice(0, 3))
      ].join("");
    }

    return items.join("");
  }

  function shell(content, brandOptions) {
    clearTimeout(holdDeadlineTimer);
    stopPickupQr();
    modalRevision += 1;
    stopScanner();
    activeStockMonitor?.stop();
    activeStockMonitor = null;
    const role = currentRole();
    document.body.dataset.role = role;
    const workspace = { guest: "Baguio builders network", buyer: "Buyer hub", seller: "Seller dashboard", admin: "Administration" };
    app.innerHTML = `
      <header class="topbar">
        <div class="nav-wrap">
          <a class="brand" href="${roleHome(role)}"><b><span>GUNPLA</span> HUB</b><small>${workspace[role]}</small></a>
          <button class="menu-btn" id="menuBtn" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="navLinks">${icon("menu")}</button>
          <nav class="nav-links" id="navLinks" aria-label="Main navigation">
            ${visibleNavItems()}
          </nav>
          ${accountChip()}
        </div>
      </header>
      <main id="mainContent" class="container" tabindex="-1">${content}</main>
      <dialog class="modal" id="modal" aria-hidden="true"><div class="modal-card"><button type="button" class="modal-close" id="modalClose" aria-label="Close dialog">${icon("close")}</button><div id="modalBody"></div></div></dialog>
    `;

    window.GUNPLA_LIGHTNING?.(app.querySelector(".brand"), brandOptions);
    byId("menuBtn")?.addEventListener("click", () => {
      setMobileMenu(!byId("navLinks").classList.contains("open"));
    });
    document.querySelectorAll("[data-nav-menu]").forEach((menu) => {
      const trigger = menu.querySelector(".nav-menu-trigger");

      trigger?.addEventListener("click", (event) => {
        event.stopPropagation();
        const isOpen = menu.classList.toggle("open");

        trigger.setAttribute("aria-expanded", String(isOpen));
        closeNavMenus(menu);
      });
      menu.addEventListener("keydown", (event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        if (!menu.classList.contains("open")) trigger.click();
        const links = [...menu.querySelectorAll("a")];
        const current = links.indexOf(document.activeElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? links.length - 1 :
          event.key === "ArrowDown" ? (current + 1) % links.length : (Math.max(0, current) + links.length - 1) % links.length;
        links[next].focus();
      });
      menu.addEventListener("focusout", (event) => {
        if (event.relatedTarget && !menu.contains(event.relatedTarget)) closeNavMenus();
      });
    });

    if (!navOutsideCloseBound) {
      document.addEventListener("focusin", event => {
        if (!event.target.closest("#menuBtn, #navLinks")) setMobileMenu(false);
      });
      document.addEventListener("click", (event) => {
        closeNavMenus();
        if (!event.composedPath().includes(byId("menuBtn"))) setMobileMenu(false);
      });
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !byId("modal")?.open) {
          const expanded = document.querySelector(".nav-menu.open .nav-menu-trigger");
          closeNavMenus();
          if (expanded) expanded.focus();
          else if (byId("navLinks")?.classList.contains("open")) {
            setMobileMenu(false);
            byId("menuBtn")?.focus();
          }
        }
      });
      window.matchMedia("(max-width: 980px)").addEventListener("change", () => setMobileMenu(false));
      navOutsideCloseBound = true;
    }

    byId("logoutBtn")?.addEventListener("click", signOut);
    byId("modalClose")?.addEventListener("click", closeModal);
    byId("modal").addEventListener("cancel", (event) => {
      event.preventDefault();
      closeModal();
    });
    byId("modal")?.addEventListener("click", (event) => {
      if (event.target.id === "modal") closeModal();
    });
  }

  function setMobileMenu(open) {
    if (byId("menuBtn")?.getAttribute("aria-expanded") === String(open)) return;
    byId("navLinks")?.classList.toggle("open", open);
    byId("menuBtn")?.setAttribute("aria-expanded", String(open));
    byId("menuBtn")?.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    if (byId("menuBtn")) byId("menuBtn").innerHTML = icon(open ? "close" : "menu");
    if (!open) closeNavMenus();
  }

  function openModal(html) {
    stopPickupQr();
    modalRevision += 1;
    const dialog = byId("modal");
    const body = byId("modalBody");
    body.innerHTML = html;
    const heading = body.querySelector("h2, h3");
    if (heading) heading.id ||= "modalTitle";
    dialog.setAttribute("aria-labelledby", heading?.id || "modalBody");
    dialog.classList.add("show");
    dialog.setAttribute("aria-hidden", "false");
    if (!dialog.open) dialog.showModal();
    else byId("modalClose").focus({ preventScroll: true });
    dialog.querySelector(".modal-card").scrollTop = 0;
    return modalRevision;
  }

  function closeModal() {
    stopPickupQr();
    modalRevision += 1;
    byId("modal")?.close();
    byId("modal")?.classList.remove("show");
    byId("modal")?.setAttribute("aria-hidden", "true");
  }

  function titleBlock(kicker, title, text) {
    return `<section class="page-head"><p class="kicker">${kicker}</p><h1>${title}</h1><p>${text}</p></section>`;
  }

  function roleListText(roles) {
    return roles.map((role) => roleLabels[role]).join(" or ");
  }

  function requirePageAccess(roles) {
    const role = currentRole();

    if (roles.includes(role)) return true;

    const needs = roleListText(roles);
    const action = role === "guest"
      ? `<a class="primary-btn" href="login.html">Login or create account</a>`
      : `<button class="primary-btn" id="accessSignOut" type="button">Switch account</button>`;

    shell(`
      <section class="auth-card access-card">
        <div>
          <p class="kicker">${roleLabels[role]} access</p>
          <h1>${needs} only.</h1>
          <p>This page is restricted to ${needs.toLowerCase()} accounts.</p>
        </div>
        <div class="access-actions">
          ${action}
          <a class="ghost-btn" href="index.html">Go home</a>
        </div>
      </section>
    `);

    byId("accessSignOut")?.addEventListener("click", signOut);
    return false;
  }

  function requireActionAccess(roles, actionName) {
    const role = currentRole();

    if (roles.includes(role)) return true;

    const needs = roleListText(roles);
    const action = role === "guest"
      ? `<a class="primary-btn" href="login.html${page === "events" ? "?from=events" : ""}">Login or create account</a>`
      : `<button class="primary-btn" id="modalSignOut" type="button">Switch account</button>`;

    openModal(`
      <h2>${needs} account required</h2>
      <p>You need a ${needs.toLowerCase()} account to ${actionName}.</p>
      <div class="modal-actions">
        ${action}
        <button class="ghost-btn" type="button" id="modalStay">Stay here</button>
      </div>
    `);

    byId("modalSignOut")?.addEventListener("click", signOut);
    byId("modalStay")?.addEventListener("click", closeModal);
    return false;
  }

  function escapeHtml(value) {
    const replacements = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    };

    return String(value ?? "").replace(/[&<>"']/g, (char) => replacements[char]);
  }

  function formatBytes(bytes) {
    const size = Number(bytes || 0);
    if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    if (size >= 1024) return `${Math.round(size / 1024)} KB`;
    return `${size} B`;
  }

  function bindGuideVideoFeature() {
    window.GUNPLA_BUILD_VIDEOS.mountGuide({ api: API, account: currentAccount() });
  }

  function renderVideoReview() {
    if (!requirePageAccess(["admin"])) return;
    shell(
      titleBlock("Admin review", "Monitor build video uploads", "Review submitted videos before publishing. Track the uploader, upload date, file size, and approval status.") +
      '<section class="toolbar video-review-toolbar"><label for="videoReviewFilter">Upload status<select id="videoReviewFilter"><option value="pending">Pending review</option><option value="approved">Approved</option><option value="rejected">Rejected</option><option value="uploading">Uploading</option><option value="awaiting-upload">Waiting for file</option><option value="failed">Failed</option><option value="removed">Withdrawn</option><option value="all">All uploads</option></select></label><button id="refreshVideoReview" type="button" class="ghost-btn">Refresh queue</button><a href="beginner-guide.html#buildVideos" class="ghost-btn">Open public gallery</a></section><p id="videoReviewStatus" role="status"></p><section id="videoReviewList" class="guide-video-gallery" aria-label="Video review queue"></section>'
    );
    window.GUNPLA_BUILD_VIDEOS.mountReview({ api: API, account: currentAccount() });
  }

  function getInventoryOverrides() {
    return read(keys.inventory, {});
  }

  function getProductStock(product) {
    if (product._id) return Number(product.stock);
    const overrides = getInventoryOverrides();
    return Number(overrides[product.id]?.stock ?? product.stock);
  }

  function getProductStatus(product) {
    if (product._id) return product.status;
    const overrides = getInventoryOverrides();
    const manualStatus = overrides[product.id]?.status;
    const stock = getProductStock(product);

    if (manualStatus) return manualStatus;
    if (stock <= 0) return product.status === "Pre-order" ? "Pre-order" : "Out of Stock";
    if (stock <= 5) return "Low Stock";
    if (product.status === "Restock Soon") return "Restock Soon";
    return product.status === "Pre-order" ? "Pre-order" : "Available";
  }

  function setProductInventory(productId, stock, status = "") {
    const overrides = getInventoryOverrides();

    overrides[productId] = {
      ...(overrides[productId] || {}),
      stock: Math.max(0, Number(stock) || 0)
    };

    if (status) {
      overrides[productId].status = status;
    } else {
      delete overrides[productId].status;
    }

    write(keys.inventory, overrides);
  }

  function statusClass(status) {
    if (status === "Available") return "green";
    if (status === "Pre-order" || status === "Low Stock" || status === "Restock Soon") return "yellow";
    return "red";
  }

  // A seller can have several directory entries. Never attribute stock to a specific branch.
  const listingsBySeller = new Map();

  function catalogSeller(product) {
    const listings = listingsBySeller.get(product.storeId);
    if (listings?.length === 1) return listings[0].name;
    return product.storeId ? "Seller #" + product.storeId.slice(-6).toUpperCase() : "Local seller";
  }

  function availableForPickup(product) {
    return getProductStock(product) > 0 && ["Available", "Low Stock"].includes(getProductStatus(product));
  }

  function productAction(product, inPreview = false) {
    const available = availableForPickup(product);
    const context = `<span class="sr-only">${escapeHtml(product.name)} · ${escapeHtml(catalogSeller(product))}</span>`;
    if (currentRole() === "admin") return `<a class="ghost-btn" href="admin-dashboard.html?product=${encodeURIComponent(product._id || product.id)}">Review listing ${context} ${icon("arrow")}</a>`;
    if (currentRole() === "guest") {
      if (!inPreview) return `<button type="button" class="primary-btn view-kit" aria-haspopup="dialog">View kit ${context} ${icon("arrow")}</button>`;
      if (available) return `<a class="primary-btn" href="login.html?kit=${encodeURIComponent(product._id || product.id)}">Sign in to reserve ${icon("arrow")}</a>`;
    }
    const request = currentRole() === "buyer" && reservationIntent(product);
    return `<button type="button" class="primary-btn reserve-btn" data-id="${escapeHtml(product.id)}" ${request?.busy ? 'disabled aria-busy="true"' : available ? "" : "disabled"}>
      <span>${request?.busy ? "Reserving…" : !available ? "Pickup unavailable" : request?.id ? "Retry same reservation" : "Reserve Kit"}</span> ${context}
    </button>`;
  }

  function productCard(product) {
    const status = getProductStatus(product);
    const name = escapeHtml(product.name);
    return `
      <article class="product-card" data-product-key="${escapeHtml(product._id || product.id)}">
        <button type="button" class="product-art" aria-label="View details for ${name}" aria-haspopup="dialog">
          <img src="${escapeHtml(safeProductImage(product.image))}" alt="${name}" loading="lazy">
          <span class="pill ${statusClass(status)}">${escapeHtml(status)}</span>
          <span class="preview-icon">${icon("search")}</span>
        </button>
        <div class="product-body">
          <div class="product-spec"><span class="pill">${escapeHtml(product.grade)}</span> ${escapeHtml(product.skill)}</div>
          <h3><button type="button" class="product-title" aria-haspopup="dialog">${name}</button></h3>
          <div class="product-seller">${icon("store")} ${escapeHtml(catalogSeller(product))}</div>
          <div class="card-row"><strong>${money(product.price)}</strong><small>${getProductStock(product)} left</small></div>
          ${productAction(product)}
        </div>
      </article>
    `;
  }

  function previewKit(product) {
    const status = getProductStatus(product);
    const listings = listingsBySeller.get(product.storeId) || [];
    openModal(`
      <section class="kit-preview">
        <div class="product-art">
          <img src="${escapeHtml(safeProductImage(product.image))}" alt="${escapeHtml(product.name)}">
          <span class="pill ${statusClass(status)}">${escapeHtml(status)}</span>
        </div>
        <div>
          <div class="product-spec"><span class="pill">${escapeHtml(product.grade)}</span> ${escapeHtml(product.skill)}</div>
          <h2>${escapeHtml(product.name)}</h2>
          <p class="product-description">${escapeHtml(product.description || "Contact the seller for kit details.")}</p>
          <p>SKU <strong class="kit-sku">${escapeHtml(product.id)}</strong></p>
          <div class="product-seller">${icon("store")} ${escapeHtml(catalogSeller(product))}</div>
          ${listings.length ? `<a class="store-lookup" href="store.html?seller=${encodeURIComponent(product.storeId)}">View seller locations ${icon("arrow")}</a>` : ""}
          <div class="card-row"><strong>${money(product.price)}</strong><small>${getProductStock(product)} left</small></div>
          ${availableForPickup(product) && currentRole() !== "admin" ? "<p>Reservations hold one kit for 48 hours. Pay at pickup.</p>" : ""}
          ${productAction(product, true)}
        </div>
      </section>
    `);
    const reserve = byId("modalBody").querySelector(".reserve-btn");
    reserve?.addEventListener("click", () => reserveProduct(product, reserve));
  }

  function holdTiming(item) {
    const expired = item.status === "Expired";
    const timestamp = item.expiresAt || item.expiredAt;
    if (!timestamp || (!expired && item.status !== "Reserved")) return "";
    const local = new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
    return `<p>${expired ? "Pickup window ended" : "Pick up before"} <time datetime="${escapeHtml(timestamp)}">${local}</time>.</p>`;
  }

  // A deadline can pass while a buyer or seller has a confirmation dialog open.
  // Disable the action without reloading an unrelated stock or reward draft.
  function watchHoldDeadlines(items, serverTime) {
    const offset = (Date.parse(serverTime) || Date.now()) - Date.now();
    const ended = item => item.status !== "Reserved" || Date.parse(item.expiresAt) <= Date.now() + offset;
    const rows = new Map(items.map(item => [item.id, item]));
    function update() {
      let next = Infinity, active = 0;
      document.querySelectorAll("[data-hold-id]").forEach(card => {
        const item = rows.get(card.dataset.holdId);
        if (!item) return;
        if (!ended(item)) {
          active++;
          if (item.expiresAt) next = Math.min(next, Date.parse(item.expiresAt));
          return;
        }
        const badge = card.querySelector(".pill");
        badge.textContent = "Expired";
        badge.classList.remove("green");
        card.querySelector(".hold-timing").innerHTML = holdTiming({ ...item, status: "Expired" });
        card.querySelector(".cancel-reservation, .seller-reservation-actions")?.remove();
        const confirm = byId("confirmReservationUpdate") || byId("confirmCancelReservation");
        if (confirm?.dataset.hold === item.id && !confirm.disabled) {
          confirm.disabled = true;
          confirm.textContent = "Pickup window ended";
        }
      });
      if (byId("activeHoldCount")) byId("activeHoldCount").textContent = active;
      if (Number.isFinite(next)) holdDeadlineTimer = setTimeout(update, Math.max(1, next - Date.now() - offset));
    }
    update();
    return id => ended(rows.get(id));
  }

  function reservationSummary(item, amountLabel) {
    const seller = currentRole() === "seller";
    return `<dl class="transaction-summary">
      <div><dt>Kit</dt><dd>${escapeHtml(item.name)} × ${item.quantity}</dd></div>
      <div><dt>${seller ? "Buyer" : "Store"}</dt><dd>${seller ? escapeHtml(item.customer) : storeLabel(item)}</dd></div>
      <div><dt>Reservation</dt><dd>#${escapeHtml(item.id.slice(-8).toUpperCase())}</dd></div>
      <div class="total"><dt>${amountLabel}</dt><dd>${money(item.amount)}</dd></div>
    </dl>`;
  }

  // A lost response must reuse this tab's original request, including after a reload.
  // Only the opaque ID is persisted. The server decides if the hold exists.
  function reservationIntent(product) {
    const key = `gunpla.reservation.v1:${API}:${currentAccount().id}:${product._id || product.id}`;
    if (!reservationRequests.has(key)) {
      let id;
      try { id = sessionStorage.getItem(key); } catch { /* In-memory retries still work. */ }
      reservationRequests.set(key, { key, id, busy: false });
    }
    return reservationRequests.get(key);
  }

  async function reserveProduct(product, button) {
    if (button.disabled || !requireActionAccess(["buyer"], "reserve kits")) return;
    const request = reservationIntent(product);
    if (request.busy) return;
    const revision = modalRevision;
    const resultNotice = byId("reservationResult");
    const receipts = '<a href="receipts.html">View reservations</a>';
    const buttons = () => [...document.querySelectorAll(".reserve-btn")].filter(el => el.dataset.id === product.id);
    const display = (state, message, html) => {
      if (revision === modalRevision) openModal(html);
      else if (resultNotice.isConnected) {
        feedback(resultNotice, state, message + " ");
        resultNotice.insertAdjacentHTML("beforeend", receipts);
      }
    };
    const retry = Boolean(request.id);
    request.id ||= window.GUNPLA_BUYER.requestId();
    request.busy = true;
    try { sessionStorage.setItem(request.key, request.id); } catch { /* Use the in-memory ID. */ }
    resultNotice.replaceChildren();
    for (const control of buttons()) {
      control.disabled = true;
      control.setAttribute("aria-busy", "true");
      control.firstElementChild.textContent = "Reserving…";
    }
    try {
      const result = await buyerClient().reserve(product._id || product.id, request.id);
      if (!result.id || result.productId !== product.id || !result.status) throw new Error("Incomplete reservation.");
      const held = result.status === "Reserved";
      const heading = held ? (retry ? "Reservation confirmed" : "Reservation created") : `Reservation ${result.status.toLowerCase()}`;
      const summary = reservationSummary(result, held ? "Pay at pickup" : "Reservation total");
      request.id = null;
      if (page === "home") updateBuyerHome();
      display("success", `${heading} for ${result.name}.`,
        `<h2 class="transaction-heading">${icon("check")}${escapeHtml(heading)}</h2>
          ${summary}${holdTiming(result)}
          ${held ? "<p>The 48-hour hold starts when you first reserve. Your receipt and eligible points appear after the seller confirms payment and pickup.</p>" : ""}
          <div class="modal-actions"><a class="primary-btn" href="receipts.html">View reservations ${icon("arrow")}</a></div>`);
    } catch (error) {
      if (error.code === "ACCOUNT_CHANGED") return;
      const unknown = uncertain(error);
      if (!unknown) request.id = null;
      const message = unknown
        ? `We couldn’t confirm the hold for ${product.name}. Check your reservations first. Retrying here reuses the same request.`
        : error.message;
      const state = unknown ? "warning" : "error";
      display(state, message, `<h2>${unknown ? "Check your reservation" : "Unable to reserve kit"}</h2>
        <p data-feedback="${state}" role="status">${escapeHtml(message)}</p>
        <div class="modal-actions"><a class="primary-btn" href="receipts.html">View reservations</a>
          <button class="ghost-btn" type="button" id="returnToKits">Back to kits</button></div>`);
      byId("returnToKits")?.addEventListener("click", closeModal);
    } finally {
      request.busy = false;
      if (!request.id) {
        try { sessionStorage.removeItem(request.key); } catch { /* Already cleared in memory. */ }
      }
      for (const control of buttons()) {
        control.removeAttribute("aria-busy");
        control.disabled = !availableForPickup(product);
        control.firstElementChild.textContent = control.disabled ? "Pickup unavailable" : request.id ? "Retry same reservation" : "Reserve Kit";
      }
      if (byId("modal").open) byId("modal").addEventListener("close", () => activeStockMonitor?.refresh(), { once: true });
      else activeStockMonitor?.refresh();
    }
  }

  async function recordSellerSale(item, account) {
    const sale = await window.GUNPLA_SALES.record(API, currentAccount().token, {
      requestId: item.requestId, type: "offer", name: item.name, category: item.category,
      offerId: item.id, quantity: 1, unitPrice: Number(item.price),
      date: item.date, deductStock: false
    });
    if (currentAccount()?.token !== account.token) return;
    try {
      setSellerOffers(getSellerOffers().map((offer) => {
        if (offer.id !== item.id) return offer;
        const stock = Math.max(0, Number(offer.stock || 0) - 1);
        return { ...offer, stock, status: stock <= 0 ? (offer.category === "Service" ? "Fully Booked" : "Out of Stock") : offer.status };
      }));
    } catch {
      return renderSeller(`Sale ${sale.id} recorded · ${money(sale.amount)}. Check local stock for ${item.name} before selling another unit.`);
    }
    await renderSeller(`Sale ${sale.id} recorded · ${money(sale.amount)} for ${item.name}.`);
  }

  function bindCatalogActions(container) {
    container.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      const card = button?.closest("[data-product-key]");
      if (!card) return;
      const product = DATA.products.find(item => (item._id || item.id) === card.dataset.productKey);
      if (!product) return;
      if (button.classList.contains("reserve-btn")) reserveProduct(product, button);
      else previewKit(product);
    });
  }

  // Keep the buyer's private summary separate from the public, live product feed.
  async function updateBuyerHome() {
    const panel = byId("buyerOverview");
    if (!panel) return;
    // A first reservation may finish before the initial wallet read.
    if (panel.getAttribute("aria-busy") === "true") {
      panel.dataset.refresh = "true";
      return;
    }
    panel.setAttribute("aria-busy", "true");
    try {
      const summary = await loadBuyerSummary(updateBuyerHome);
      if (!panel.isConnected) return;
      const holds = summary.reservations.filter(item => item.status === "Reserved");
      const rewards = summary.redemptions.filter(item => item.status === "Ready for pickup");
      const next = [
        ...holds.map(item => ({ name: item.name, deadline: item.expiresAt, href: "receipts.html" })),
        ...rewards.map(item => ({ name: item.title, deadline: item.collectBy, href: "rewards.html#rewardPickups" }))
      ].filter(item => Number.isFinite(Date.parse(item.deadline)))
        .sort((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline))[0];
      const wallet = summary.wallets.length === 1 ? summary.wallets[0] : null;
      const actions = [
        ["receipt", "My pickups", holds.length, "Active reservations", "receipts.html"],
        ["wallet", "Store points", wallet ? wallet.balance.toLocaleString() + " pts" : summary.wallets.length,
          wallet ? wallet.store : "Separate store wallets", "points.html"],
        ["gift", "Rewards", rewards.length, "Ready to collect", rewards.length ? "rewards.html#rewardPickups" : "rewards.html"]
      ];
      panel.innerHTML = `<div class="buyer-overview-grid">
        ${actions.map(([symbol, title, count, label, href]) => `
          <a class="info-card" href="${href}">
            <span>${icon(symbol)} ${title} ${icon("arrow")}</span>
            <strong>${count}</strong><small>${escapeHtml(label)}</small>
          </a>`).join("")}
      </div>
      ${next ? `<a class="next-pickup" href="${next.href}">${icon("clock")}<span>Pick up <strong>${escapeHtml(next.name)}</strong> by
        <time datetime="${escapeHtml(next.deadline)}">${new Date(next.deadline).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></span>${icon("arrow")}</a>` : ""}`;
    } catch (error) {
      if (!panel.isConnected || error.code === "ACCOUNT_CHANGED") return;
      panel.innerHTML = '<div class="empty" role="alert">Could not load your account. <button type="button" class="ghost-btn">Try again</button></div>';
      panel.querySelector("button").addEventListener("click", updateBuyerHome, { once: true });
    } finally {
      panel.removeAttribute("aria-busy");
      if (panel.isConnected && panel.dataset.refresh) {
        delete panel.dataset.refresh;
        updateBuyerHome();
      }
    }
  }

  function homeIntro() {
    if (currentRole() === "buyer") {
      return `<section class="buyer-welcome">
        <div><p class="kicker">My buyer hub</p>
          <h1>Welcome back${currentAccount().username ? ", " + escapeHtml(currentAccount().username) : ""}</h1>
          <p>Track your reservations and collect rewards from your favorite stores.</p>
        </div>
        <a class="primary-btn" href="discover.html">Browse kits ${icon("arrow")}</a>
      </section>
      <section id="buyerOverview" aria-label="Account overview"><p role="status">Loading your pickups and wallets…</p></section>`;
    }
    if (currentRole() === "admin") {
      return `<section class="buyer-welcome">
        <div><p class="kicker">Administration</p><h1>Storefront overview</h1>
        <p>Check the public listings and open the catalog to correct product details.</p></div>
        <a href="admin-dashboard.html" class="primary-btn">${icon("catalog")} Manage catalog</a>
      </section>`;
    }
    return `
      <section class="hero on-dark">
        <div class="hero-copy">
          <p class="kicker">Baguio City, Philippines</p>
          <h1>Discover. Build. <span>Claim rewards.</span></h1>
          <p class="hero-text">Find Gunpla kits in stock at local stores, reserve your next build, and earn points at pickup.</p>
          <div class="hero-actions">
            <a class="primary-btn" href="discover.html">Browse kits ${icon("arrow")}</a>
            <a class="ghost-btn" href="beginner-guide.html">${icon("book")} Beginner guide</a>
          </div>
        </div>
        <div class="hero-art" aria-hidden="true"><img src="images/HighGradenb1.png" alt="" fetchpriority="high"></div>
      </section>
      <section class="feature-grid" aria-label="Explore Gunpla Hub">
        <a href="store.html">${icon("store")}<div><h2>Local stores</h2><p>Find hobby shops in Baguio.</p></div>${icon("chevron")}</a>
        <a href="events.html">${icon("calendar")}<div><h2>Community events</h2><p>Explore meetups and workshops.</p></div>${icon("chevron")}</a>
        <a href="login.html?register=seller">${icon("chart")}<div><h2>Sell on Gunpla Hub</h2><p>Create a seller account.</p></div>${icon("chevron")}</a>
      </section>`;
  }

  function renderHome() {
    if (currentRole() === "buyer") document.title = "My buyer hub | Gunpla Hub";
    shell(`
      ${homeIntro()}
      <div class="section-head"><h2 id="featuredTitle">Featured kits</h2><a class="ghost-btn" href="discover.html">See all kits ${icon("arrow")}</a></div>
      <section class="product-grid" id="featuredProducts" aria-labelledby="featuredTitle"></section>
      ${stockBar()}
    `);
    if (currentRole() === "buyer") updateBuyerHome();
    const grid = byId("featuredProducts");
    bindCatalogActions(grid);
    drawPublicProducts = () => {
      const ready = DATA.products.filter(availableForPickup);
      const featured = ready.concat(DATA.products.filter(product => !availableForPickup(product))).slice(0, 3);
      grid.innerHTML = featured.map(productCard).join("") || '<div class="empty">No kits listed yet. <a href="beginner-guide.html">Explore the beginner guide</a></div>';
    };
  }

  function stockBar() {
    return `<p id="reservationResult" class="transaction-result" role="status"></p>
      <div class="stock-monitor-bar"><p id="publicStockStatus">Checking stock availability…</p>
        <span id="publicStockNotice" class="sr-only" role="status"></span>
        <button type="button" id="publicStockRefresh" class="ghost-btn" disabled>${icon("refresh")} Check stock now</button></div>`;
  }

  function renderDiscover() {
    shell(`
      <header class="page-head catalog-intro">
        <div><p class="kicker">Local inventory</p><h1>Discover kits</h1></div>
        <a class="ghost-btn" href="beginner-guide.html#gradeGuide">${icon("book")} Compare grades</a>
      </header>
      <form class="kit-filters" role="search" aria-label="Find kits">
        <label class="search">${icon("search")}<input type="search" id="search" aria-label="Search kits or sellers" placeholder="Search kits or sellers"></label>
        <select id="grade" aria-label="Grade"><option value="all">All grades</option><option>EG</option><option>HG</option><option>RG</option><option>MG</option><option>PG</option><option>SD</option><option>RE/100</option><option>Other</option></select>
        <select id="skill" aria-label="Skill level"><option value="all">All levels</option><option>Beginner</option><option>Intermediate</option><option>Advanced</option></select>
        <select id="sort" aria-label="Sort kits"><option value="newest">Newest</option><option value="low">Price ↑</option><option value="high">Price ↓</option><option value="name">Name A–Z</option></select>
        <label class="pickup-filter"><input type="checkbox" id="pickupOnly"> In stock</label>
      </form>
      <div class="catalog-results">
        <p id="kitCount" role="status"></p>
        <button type="button" class="clear-filters" id="clearFilters" hidden>${icon("close")} Clear filters</button>
      </div>
      <section class="product-grid" id="products" aria-label="Matching kits"></section>
      ${stockBar()}
    `);

    const grid = byId("products");
    const form = document.querySelector(".kit-filters");
    const search = byId("search"), grade = byId("grade"), skill = byId("skill");
    const sort = byId("sort"), pickup = byId("pickupOnly");
    const clear = byId("clearFilters");
    let seller = params.get("seller") || "";
    search.value = params.get("q") || "";
    pickup.checked = params.get("stock") === "1";
    for (const select of [grade, skill, sort]) {
      const value = params.get(select.id);
      if ([...select.options].some(option => option.value === value)) select.value = value;
    }
    const comparators = {
      low: (a, b) => a.price - b.price,
      high: (a, b) => b.price - a.price,
      name: (a, b) => a.name.localeCompare(b.name)
    };

    function draw() {
      const query = search.value.trim().toLowerCase();
      const products = DATA.products.filter(product => {
        if (seller && product.storeId !== seller) return false;
        if (pickup.checked && !availableForPickup(product)) return false;
        if (grade.value !== "all" && product.grade !== grade.value) return false;
        if (skill.value !== "all" && product.skill !== skill.value) return false;
        if (!query) return true;
        return [product.name, product.id, product.grade, product.skill, getProductStatus(product),
          catalogSeller(product), ...(listingsBySeller.get(product.storeId) || []).map(item => item.name)]
          .join(" ").toLowerCase().includes(query);
      });
      if (comparators[sort.value]) products.sort(comparators[sort.value]);
      const count = products.length;
      byId("kitCount").textContent = `${count} kit${count === 1 ? "" : "s"}${seller ? " from " + catalogSeller({ storeId: seller }) : ""}`;
      clear.hidden = !(seller || query || pickup.checked || grade.value !== "all" || skill.value !== "all" || sort.value !== "newest");
      grid.innerHTML = products.map(productCard).join("") || `
        <div class="empty">
          ${icon("box")}<h2>${clear.hidden ? "No kits listed yet" : "No matching kits"}</h2>
          ${clear.hidden ? '<a href="beginner-guide.html">Explore grades and build tips</a>' : '<button type="button" class="ghost-btn" id="resetKits">Show all kits</button>'}
        </div>`;
      byId("resetKits")?.addEventListener("click", reset);
    }
    function update() {
      const url = new URL(location.href);
      for (const [key, value] of Object.entries({ q: search.value.trim(), grade: grade.value, skill: skill.value,
        sort: sort.value, stock: pickup.checked ? "1" : "", seller })) {
        const isDefault = (key === "grade" || key === "skill") ? value === "all" : key === "sort" && value === "newest";
        if (value && !isDefault) url.searchParams.set(key, value);
        else url.searchParams.delete(key);
      }
      if (location.protocol !== "file:") history.replaceState(history.state, "", url);
      if (grid.getAttribute("aria-busy") !== "true" && !byId("retryCatalog")) draw();
    }
    function reset() {
      form.reset();
      seller = "";
      update();
      search.focus();
    }
    form.addEventListener("input", update);
    form.addEventListener("submit", event => event.preventDefault());
    clear.addEventListener("click", reset);
    bindCatalogActions(grid);
    drawPublicProducts = draw;
  }

  function renderGuide() {
    const grades = [
      {
        code: "EG",
        name: "Entry Grade",
        scale: "Usually 1/144",
        level: "First kit",
        time: "1 to 2 hours",
        text: "Simple parts, low price, and very little cleanup. Choose this when you want to learn how runners, gates, stickers, and joints work."
      },
      {
        code: "HG",
        name: "High Grade",
        scale: "Usually 1/144",
        level: "Best beginner pick",
        time: "2 to 5 hours",
        text: "The safest starting point for most builders. HG kits are affordable, easy to collect, and detailed enough to practice panel lining and basic cleanup."
      },
      {
        code: "RG",
        name: "Real Grade",
        scale: "Usually 1/144",
        level: "Careful beginner to intermediate",
        time: "5 to 10 hours",
        text: "Small size with high detail. RG kits look impressive, but they use tiny parts and tighter assemblies, so patience matters more than speed."
      },
      {
        code: "MG",
        name: "Master Grade",
        scale: "Usually 1/100",
        level: "Second or third kit",
        time: "8 to 16 hours",
        text: "Larger builds with inner frames and stronger shelf presence. MG is easier to handle than RG in some ways, but it takes more time and space."
      },
      {
        code: "SD",
        name: "Super Deformed",
        scale: "Stylized",
        level: "Casual beginner",
        time: "1 to 3 hours",
        text: "Cute proportions, fewer parts, and quick builds. Good for younger builders or anyone who wants a relaxed desk project."
      },
      {
        code: "PG",
        name: "Perfect Grade",
        scale: "Usually 1/60",
        level: "Advanced",
        time: "20 plus hours",
        text: "Big, expensive, complex, and display-focused. Save this until you know you enjoy long builds and have the tools to clean parts well."
      }
    ];

    const tools = [
      ["Nippers", "Use side cutters made for plastic models. Cut away from the part first, then trim closer."],
      ["Hobby knife", "Shaves tiny nub marks after cutting. Use light pressure and always cut away from your hand."],
      ["Sanding sticks", "Smooth rough nub marks. Start with medium grit, then finish with finer grit."],
      ["Tweezers", "Useful for small stickers, clear pieces, and RG detail parts."],
      ["Panel liner", "Adds shadow into armor grooves. Start lightly and clean excess after it dries."]
    ];

    const steps = [
      ["Read", "Check the manual symbols, runner letters, and part numbers before cutting anything."],
      ["Clip", "Cut each part from the runner with a little plastic gate still attached."],
      ["Clean", "Trim and sand nub marks before assembly so parts sit flush."],
      ["Assemble", "Follow one manual step at a time and avoid forcing tight parts."],
      ["Detail", "Add stickers, panel lines, and simple poses after the main build is stable."],
      ["Display", "Keep spare hands, weapons, and stickers in a small labeled bag or box."]
    ];
    const canUploadVideo = ["buyer", "seller"].includes(currentRole());
    const videoUploadPanel = canUploadVideo
      ? `
        <form class="guide-video-form" id="guideVideoForm">
          <label>Video title<input id="guideVideoTitle" maxlength="80" placeholder="HG Aerial custom build"></label>
          <label>Build grade
            <select id="guideVideoGrade">
              <option>EG</option>
              <option selected>HG</option>
              <option>RG</option>
              <option>MG</option>
              <option>SD</option>
              <option>PG</option>
              <option>Custom</option>
            </select>
          </label>
          <label class="wide">Build notes<textarea id="guideVideoNotes" maxlength="220" placeholder="Paint, panel lining, tools used, or build difficulty"></textarea></label>
          <label class="wide">Build video<input id="guideVideoFile" type="file" accept="video/mp4,video/webm,video/ogg" required></label>
          <p class="guide-upload-help wide">MP4, WebM, or Ogg, up to 100 MB. An admin must approve your video before it appears publicly.</p>
          <progress id="guideUploadProgress" class="wide" value="0" max="100" aria-label="Video upload progress" hidden></progress>
          <p id="guideUploadStatus" class="wide" role="status"></p>
          <button class="primary-btn" type="submit">Submit for review</button>
        </form>
      `
      : currentRole() === "admin" ? `<article class="guide-video-lock"><h3>Build video review</h3><p>Review pending uploads before publishing them to the gallery.</p><a class="primary-btn" href="video-review.html">Open review queue</a></article>` : `
        <article class="guide-video-lock">
          <p class="kicker">Buyer or seller access</p>
          <h3>Login to upload a build video</h3>
          <p>Guests can browse the guide, but Gundam build uploads are reserved for buyer and seller accounts.</p>
          <a class="primary-btn" href="login.html">Login or create account</a>
        </article>
      `;

    shell(`
      <section class="guide-hero">
        <div>
          <p class="kicker">Beginner guide</p>
          <h1>Start building with the <span>right grade.</span></h1>
          <p>Compare model sizes and build times, then choose a grade to find matching kits.</p>
          <div class="hero-actions">
            <a class="primary-btn" href="#gradeGuide">${icon("catalog")} Compare grades</a>
            <a class="ghost-btn" href="#buildFlow">${icon("book")} Build steps</a>
            <a class="ghost-btn" href="#buildVideos">${icon("video")} Build videos</a>
          </div>
        </div>
      </section>

      <section class="section-head" id="gradeGuide">
        <div><p class="kicker">Visual field guide</p><h2>Get to know your next build</h2></div>
      </section>

      <div id="guideInfographics"></div>

      <section class="guide-grade-grid">
        ${grades.map((grade) => `
          <article class="guide-grade-card">
            <div class="guide-grade-code">${grade.code}</div>
            <div>
              <span class="pill ${grade.code === "HG" || grade.code === "EG" ? "green" : grade.code === "PG" ? "red" : "yellow"}">${grade.level}</span>
              <h3>${grade.name}</h3>
              <p>${grade.text}</p>
              <div class="guide-meta">
                <span>${grade.scale}</span>
                <span>${grade.time}</span>
              </div>
              <a class="grade-browse" href="discover.html?grade=${grade.code}">See ${grade.code} kits ${icon("arrow")}</a>
            </div>
          </article>
        `).join("")}
      </section>



      <section class="section-head" id="buildFlow">
        <div>
          <p class="kicker">Build flow</p>
          <h2>A clean way to build</h2>
        </div>
      </section>

      <section class="guide-step-list">
        ${steps.map((step, index) => `
          <article>
            <span>${String(index + 1).padStart(2, "0")}</span>
            <h3>${step[0]}</h3>
            <p>${step[1]}</p>
          </article>
        `).join("")}
      </section>

      <section class="section-head" id="buildVideos">
        <div>
          <p class="kicker">Build showcase</p>
          <h2>Upload Gundam build videos</h2>
        </div>
      </section>

      <section class="guide-video-panel">
        <article class="info-card dark guide-video-uploader">
          <div>
            <p class="kicker">Community upload</p>
            <h3>Share your finished kit or work in progress</h3>
            <p>Buyers and sellers can submit build videos for admin review. Only approved videos appear in the public gallery.</p>
          </div>
          ${videoUploadPanel}
        </article>
        <div class="guide-video-gallery" id="guideVideoGallery">
          <div class="empty">Loading build videos...</div>
        </div>
      </section>

      <section id="guideMyUploads" class="guide-my-uploads" aria-label="My video uploads" hidden></section>

      <section class="guide-columns">
        <article class="info-card dark">
          <p class="kicker">Starter tools</p>
          <h2>What to buy first</h2>
          <div class="guide-tool-list">
            ${tools.map((tool) => `
              <div>
                <b>${tool[0]}</b>
                <p>${tool[1]}</p>
              </div>
            `).join("")}
          </div>
        </article>

        <article class="info-card dark">
          <p class="kicker">Beginner mistakes</p>
          <h2>What to avoid</h2>
          <ul class="guide-checklist">
            <li>Do not twist parts off the runner.</li>
            <li>Do not cut flush against the part on the first cut.</li>
            <li>Do not force pegs if the angle is wrong.</li>
            <li>Do not rush foil stickers around curves.</li>
            <li>Do not start with PG unless you already enjoy long builds.</li>
          </ul>
        </article>
      </section>
    `);
    window.GUNPLA_GUIDE_INFOGRAPHICS.mount({ container: byId("guideInfographics"), grades });
    bindGuideVideoFeature();
  }

  function renderStores() {
    shell(`
      ${currentRole() === "admin"
        ? titleBlock("Administration", "Store directory", "Check public store details and correct listing or map errors.")
        : titleBlock("Store directory", "Local hobby stores", "Find a shop, browse its seller’s kits or plan your visit.")}
      <div id="storeDirectory"></div>
    `);
    window.GUNPLA_STORES.mount({ container: byId("storeDirectory"), api: API, getAccount: currentAccount });
  }

  function renderEvents() {
    const heading = currentRole() === "admin"
      ? titleBlock("Administration", "Events and RSVPs", "Manage published events and review attendance.")
      : titleBlock("Community", "Events in Baguio", currentRole() === "buyer"
          ? "Reserve a seat or check the events you’re attending."
          : "Explore build nights and workshops. Sign in as a buyer to reserve a seat.");
    shell(`${heading}<section id="events" aria-label="Browse community events"></section>`);
    window.GUNPLA_EVENTS.load({ container: byId("events"), api: API, account: currentAccount(),
      requireRsvpAccess: () => requireActionAccess(["buyer", "seller"], "RSVP to an event") });
  }

  function buyerHeading(title, description) {
    return `<header class="buyer-heading">
      ${titleBlock("Buyer account", title, description)}
      <nav class="buyer-links" aria-label="Buyer account">
        ${navItem("receipts", icon("receipt") + " Receipts", "receipts.html")}
        ${navItem("points", icon("wallet") + " Points", "points.html")}
        ${navItem("rewards", icon("gift") + " Rewards", "rewards.html")}
      </nav>
    </header>`;
  }

  function reservationCard(item) {
    const active = item.status === "Reserved";
    const state = item.status === "Completed" ? "green" : item.status === "Expired" ? "red" : "";
    return `<article class="receipt-card reservation-card" ${active ? `data-hold-id="${escapeHtml(item.id)}"` : ""}>
      <img class="reservation-photo" loading="lazy" src="${escapeHtml(safeProductImage(item.image))}" alt="">
      <div>
        <span class="pill ${state}">${escapeHtml(item.status)}</span>
        <h3>${escapeHtml(item.name)}</h3>
        <p>${storeLabel(item)} · ${money(item.amount)} · ${item.quantity} ${item.quantity === 1 ? "item" : "items"}</p>
        <div class="hold-timing">${holdTiming(item)}</div>
        <small>${escapeHtml(item.id)} · ${new Date(item.createdAt).toLocaleDateString()}</small>
      </div>
      ${active ? `<button class="ghost-btn destructive cancel-reservation" data-id="${escapeHtml(item.id)}" type="button" aria-haspopup="dialog"
        aria-label="Cancel reservation for ${escapeHtml(item.name)} at ${storeLabel(item)}, #${escapeHtml(item.id.slice(-8))}">Cancel reservation</button>` : ""}
    </article>`;
  }

  // Buyers and sellers change the same hold. If a response is lost, read its
  // current state before offering another action on the reservation.
  function confirmHoldChange({ item, status, holdEnded, region, setBusy, render }) {
    const complete = status === "Completed";
    const seller = currentRole() === "seller";
    const id = seller ? "confirmReservationUpdate" : "confirmCancelReservation";
    const title = complete ? "Complete pickup?" : "Cancel reservation?";
    const label = complete ? "Confirm completed purchase" : "Confirm cancellation";
    const revision = openModal(`<h2>${title}</h2>
      ${reservationSummary(item, complete ? "Amount due" : "Reservation total")}
      ${holdTiming(item)}
      <p>${complete ? "Confirm only after payment and pickup. This records the sale, issues the receipt and processes loyalty points." :
        "This releases the reserved stock immediately. You’ll need a new reservation to hold this kit again."}</p>
      <p data-feedback="pending" role="status" id="reservationUpdateError"></p>
      <div class="modal-actions">
        <button class="primary-btn${complete ? "" : " destructive"}" id="${id}" data-hold="${escapeHtml(item.id)}" type="button">${label}</button>
        <button class="ghost-btn" id="keepReservation" type="button">Keep reservation</button>
        <button class="primary-btn" id="refreshReservation" type="button" hidden>Refresh reservations</button>
      </div>`);
    const confirm = byId(id);
    const keep = byId("keepReservation");
    const refresh = byId("refreshReservation");
    const notice = byId("reservationUpdateError");
    keep.addEventListener("click", closeModal);
    refresh.addEventListener("click", () => render());
    confirm.addEventListener("click", async () => {
      if (confirm.disabled || revision !== modalRevision) return;
      if (holdEnded(item.id)) return render();
      confirm.disabled = keep.disabled = true;
      confirm.setAttribute("aria-busy", "true");
      setBusy(true);
      const report = (state, message) => {
        feedback(region, state, message);
        if (revision === modalRevision) feedback(notice, state, message);
      };
      report("pending", complete ? "Recording the sale and issuing the receipt…" : "Cancelling the reservation and releasing stock…");
      const client = buyerClient();
      let updated;
      try {
        updated = await client.updateReservation(item.id, status);
        if (updated?.id !== item.id || updated.status !== status) throw new Error("Incomplete reservation update.");
      } catch (error) {
        if (!region.isConnected || error.code === "ACCOUNT_CHANGED") return;
        const unknown = uncertain(error);
        if (unknown) {
          report("pending", "Connection interrupted. Checking the original reservation…");
          try {
            const snapshot = await (seller ? client.reservations() : client.summary());
            updated = snapshot.reservations.find(row => row.id === item.id);
          } catch (checkError) {
            if (checkError.code === "ACCOUNT_CHANGED") return;
            updated = null;
          }
        }
        if (!region.isConnected) return;
        if (updated?.status !== status) {
          const message = unknown ? "We couldn’t confirm the change. Refresh reservations before trying again." : error.message;
          report(unknown ? "warning" : "error", message);
          confirm.hidden = keep.hidden = true;
          refresh.hidden = false;
          if (revision === modalRevision) refresh.focus();
          return;
        }
      } finally {
        setBusy(false);
        confirm.removeAttribute("aria-busy");
      }
      if (!region.isConnected) return;
      const message = complete
        ? `Pickup completed for ${item.name} · ${money(updated.amount)}. Receipt issued and loyalty points processed.`
        : `Reservation cancelled for ${item.name}. The store’s stock has been restored.`;
      await render(message);
    });
  }

  async function renderReceipts(notice = "") {
    if (!requirePageAccess(["buyer"])) return;
    const previousSearch = byId("receiptSearch")?.value || "";
    const previousFilter = byId("receiptFilter")?.value || "all";
    shell(`${buyerHeading("Reservations and receipts", "Track pickup deadlines and find receipts for completed purchases.")}
      <p id="receiptResult" class="transaction-result" role="status"></p>
      <div id="buyerLoading" class="empty" role="status">Loading your purchases…</div>`);
    const region = byId("receiptResult");
    if (typeof notice === "string" && notice) feedback(region, "success", notice);
    let summary;
    try { summary = await loadBuyerSummary(); }
    catch (error) { showBuyerLoadError(error, renderReceipts); return; }
    if (!region.isConnected) return;
    const needsScan = summary.receipts.some(receipt => !receipt.claimed);
    const activeHolds = summary.reservations.filter(item => item.status === "Reserved");
    const pastHolds = summary.reservations.filter(item => item.status !== "Reserved");
    byId("buyerLoading").outerHTML = `
      <div class="receipt-balance info-card">
        <p>${icon("box")} Active reservations <b id="activeHoldCount">${activeHolds.length}</b></p>
        <p>${icon("receipt")} Purchases <b>${summary.receipts.length}</b></p>
        <a href="points.html">${icon("wallet")} Across store wallets <strong>${summary.balance.toLocaleString()} pts</strong>${icon("arrow")}</a>
      </div>
      <section class="buyer-reservations" aria-labelledby="reservationsTitle"><h2 id="reservationsTitle">Reservations</h2>
        <div class="receipt-list">${activeHolds.map(reservationCard).join("") || `<div class="empty">No active reservations. <a class="ghost-btn" href="discover.html">Discover kits ${icon("arrow")}</a></div>`}</div>
        ${pastHolds.length ? `<details class="past-holds"><summary>Past reservations (${pastHolds.length})</summary><div class="receipt-list">${pastHolds.map(reservationCard).join("")}</div></details>` : ""}
      </section>
      <h2>Purchase receipts</h2>
      <section class="toolbar receipt-toolbar">
        <label class="search">${icon("search")}<input type="search" id="receiptSearch" aria-label="Search receipts" placeholder="Kit, receipt or store"></label>
        ${needsScan ? '<select id="receiptFilter" aria-label="Filter receipts"><option value="all">All receipts</option><option value="ready">Older receipts to scan</option><option value="claimed">Processed</option></select>' : ""}
        <button class="ghost-btn" id="refreshReceipts" type="button">${icon("refresh")} Refresh receipts</button></section>
      <section class="receipt-list" id="receipts"></section>`;

    byId("receiptSearch").value = previousSearch;
    if (needsScan) byId("receiptFilter").value = previousFilter;
    const draw = () => {
      const query = byId("receiptSearch").value.trim().toLowerCase();
      const filter = byId("receiptFilter")?.value || "all";
      const items = getReceipts().filter((receipt) => {
        const status = receipt.claimed ? "claimed" : "ready";
        return `${receipt.id} ${receipt.store} ${receipt.items}`.toLowerCase().includes(query) && (filter === "all" || filter === status);
      });
      byId("receipts").innerHTML = items.map((receipt) => {
        const credit = receipt.needsReview ? "Points need review" : receipt.points ? `+${receipt.points.toLocaleString()} pts credited` : "0 pts earned";
        return `<article class="receipt-card">
          <div class="receipt-icon" aria-hidden="true">${icon(receipt.claimed ? "receipt" : "qr")}</div>
          <div><span class="pill ${receipt.claimed && !receipt.needsReview ? "green" : "yellow"}">${receipt.claimed ? credit : "Scan to claim points"}</span>
            <h3>${escapeHtml(receipt.items)}</h3>
            <p>${storeLabel(receipt)} · ${money(receipt.amount)}</p>
            <small>${escapeHtml(receipt.date)} · ${escapeHtml(receipt.id)}</small>
          </div>
          <button class="primary-btn view-receipt" type="button" aria-haspopup="dialog" data-id="${escapeHtml(receipt.id)}">${receipt.claimed ? "View receipt" : "View QR"}
            <span class="sr-only">for ${escapeHtml(receipt.items)}, ${storeLabel(receipt)}, #${escapeHtml(receipt.id.slice(-8))}</span></button>
        </article>`;
      }).join("") || (query || filter !== "all"
        ? '<div class="empty">No matching receipts. <button type="button" class="ghost-btn" id="clearReceiptFilters">Clear filters</button></div>'
        : '<div class="empty">Receipts appear here once the store confirms payment and pickup.</div>');
      byId("clearReceiptFilters")?.addEventListener("click", () => {
        byId("receiptSearch").value = "";
        if (needsScan) byId("receiptFilter").value = "all";
        draw();
        byId("receiptSearch").focus();
      });
      document.querySelectorAll(".view-receipt").forEach((button) => button.addEventListener("click", () => showReceipt(button.dataset.id)));
    };

    const holdEnded = watchHoldDeadlines(summary.reservations, summary.serverTime);
    document.querySelectorAll(".cancel-reservation").forEach((button) => button.addEventListener("click", () => {
      if (holdEnded(button.dataset.id)) return renderReceipts();
      const item = activeHolds.find(row => row.id === button.dataset.id);
      confirmHoldChange({
        item, status: "Cancelled", holdEnded, region, render: renderReceipts,
        setBusy(busy) {
          button.disabled = busy;
          byId("refreshReceipts").disabled = busy;
        }
      });
    }));

    ["receiptSearch", "receiptFilter"].forEach((id) => byId(id)?.addEventListener("input", draw));
    byId("refreshReceipts").addEventListener("click", renderReceipts);
    draw();
  }

  function showBuyerLoadError(error, retry) {
    if (error.code === "ACCOUNT_CHANGED") return;
    const target = byId("buyerLoading");
    if (!target) return;
    const message = uncertain(error) ? "We couldn’t load your account. Check your connection and try again." : error.message;
    target.innerHTML = `<p role="alert" class="transaction-result" data-feedback="error">${escapeHtml(message)}</p><button type="button" id="retryBuyer" class="primary-btn">Try again</button>`;
    byId("retryBuyer").addEventListener("click", retry);
  }

  async function showReceipt(id) {
    const receipt = getReceipts().find((item) => item.id === id);
    if (!receipt) return;
    const revision = openModal(`<div${receipt.claimed ? "" : ' class="qr-modal"'}>
      ${receipt.claimed ? "" : '<div id="receiptQr"><p role="status">Loading receipt QR…</p></div>'}
      <div class="receipt-details"><h2>${receipt.claimed ? "Purchase receipt" : "Receipt QR"}</h2>
        <p>${storeLabel(receipt)} · ${escapeHtml(receipt.items)}<br><b>${money(receipt.amount)}</b> · ${receipt.points} pts</p>
        <small>${escapeHtml(receipt.date)} · ${escapeHtml(receipt.id)}</small>
        ${receipt.claimed ? `<p>${receipt.needsReview ? "These points need a receipt review. Contact an admin for help." : receipt.points ? "Points credited to this store’s wallet." : "Purchases below ₱10 earn 0 points."}</p><a class="primary-btn" href="points.html?store=${encodeURIComponent(receipt.storeId)}">View points</a>` : `<div id="receiptQrActions" hidden><p>This older receipt still needs a scan. Save the image and upload it in the scanner, or scan it from another device.</p><div class="receipt-qr-actions"><a id="saveReceiptQr" class="primary-btn" download="${escapeHtml(receipt.id)}.png">Save QR image</a><a class="ghost-btn" href="scanqr.html">Open scanner</a></div></div>`}
      </div></div>`);
    if (receipt.claimed) return;
    try {
      const url = await buyerClient().receiptQr(receipt.id);
      if (revision !== modalRevision) return;
      const image = new Image();
      image.src = url;
      image.alt = "QR code for claiming points from this receipt";
      const qr = byId("receiptQr");
      qr.classList.add("receipt-qr");
      qr.replaceChildren(image);
      byId("saveReceiptQr").href = url;
      byId("receiptQrActions").hidden = false;
    } catch (error) {
      if (revision !== modalRevision || error.code === "ACCOUNT_CHANGED") return;
      byId("receiptQr").innerHTML = `<p role="alert">${escapeHtml(error.message)}</p>`;
    }
  }

  function renderScan() {
    if (!requirePageAccess(["buyer"])) return;

    shell(`${buyerHeading("Claim receipt points", "Only older receipts need a scan. New pickups earn points automatically.")}
      <div class="scan-layout">
        <section class="info-card scan-panel" aria-labelledby="scannerTitle">
          <h2 id="scannerTitle">${icon("qr")} Receipt scanner</h2>
          <div class="scan-actions"><button class="ghost-btn" id="cameraStart" type="button">Start camera</button><button class="ghost-btn" id="cameraStop" type="button" hidden>Stop camera</button></div>
          <div class="scanner" id="cameraPreview" hidden><video id="scanVideo" playsinline muted aria-label="Receipt QR camera preview"></video></div>
          <label for="scanFile">Or upload a saved QR image<input id="scanFile" type="file" accept="image/*"></label>
          <div><p id="scanStatus" role="status"></p>
            <div class="scan-actions"><button class="primary-btn" id="scanBtn" type="button" disabled>Claim receipt points</button><a class="ghost-btn" id="scanPoints" href="points.html" hidden>View points</a></div></div>
        </section>
        <aside class="scan-guide">
          <h2>Where is my receipt QR?</h2>
          <ol>
            <li>Open Receipts and look for <strong>Scan to claim points</strong>.</li>
            <li>Select <strong>View QR</strong> and save the image, or open it on a second device.</li>
            <li>Upload the image or scan it here, then claim your points.</li>
          </ol>
          <a class="ghost-btn" href="receipts.html">Find your receipt ${icon("arrow")}</a>
        </aside>
      </div>`);
    bindReceiptScanner();
  }

  function bindReceiptScanner() {
    const status = byId("scanStatus");
    const start = byId("cameraStart");
    const fileInput = byId("scanFile");
    const claim = byId("scanBtn");
    const pointsLink = byId("scanPoints");
    const owner = currentAccount();
    let scannedToken = "";
    const active = () => claim.isConnected && currentAccount()?.token === owner.token;
    const clearScan = () => {
      scannedToken = "";
      claim.disabled = true;
      pointsLink.hidden = true;
    };
    const scanner = window.GUNPLA_BUYER.bindQrScanner({
      kind: "receipt", video: byId("scanVideo"), preview: byId("cameraPreview"), stop: byId("cameraStop"),
      status, start, fileInput, active, clearScan,
      found(value) {
        if (!/^gh1\.[\w-]{43}\.[\w-]{43}$/.test(value)) return false;
        scannedToken = value;
        claim.disabled = false;
        feedback(status, "success", "Receipt QR read. Select Claim receipt points to verify it.");
        claim.focus();
        return true;
      }
    });
    stopScanner = () => {
      scanner.destroy();
      stopScanner = () => {};
    };
    claim.addEventListener("click", async () => {
      if (!active() || claim.disabled || !scannedToken) return;
      claim.disabled = true;
      start.disabled = true;
      fileInput.disabled = true;
      claim.setAttribute("aria-busy", "true");
      feedback(status, "pending", "Checking your receipt and store wallet…");
      try {
        const result = await buyerClient().claim(scannedToken);
        if (!active()) return;
        if (!result.receipt?.storeId || !result.transaction || !Number.isFinite(result.balance)) throw new Error("Incomplete receipt.");
        clearScan();
        const message = result.alreadyClaimed ? "This receipt was already claimed." : `${result.transaction.points} points added.`;
        feedback(status, result.alreadyClaimed ? "warning" : "success", `${message} Your balance at ${result.receipt.store} is ${result.balance.toLocaleString()} points.`);
        pointsLink.href = `points.html?store=${encodeURIComponent(result.receipt.storeId)}`;
        pointsLink.hidden = false;
      } catch (error) {
        if (active()) {
          if ([400, 404, 409].includes(error.status)) clearScan();
          if (uncertain(error)) {
            feedback(status, "warning", "Claim unconfirmed. Check your points or retry this receipt. It can only earn points once.");
            pointsLink.href = "points.html";
            pointsLink.hidden = false;
          } else feedback(status, "error", error.message);
        }
      } finally {
        if (active()) {
          start.disabled = false;
          fileInput.disabled = false;
          claim.removeAttribute("aria-busy");
          claim.disabled = !scannedToken;
        }
      }
    });
  }

  function storeLabel(item) {
    const suffix = item.storeId ? ` · #${item.storeId.slice(-6).toUpperCase()}` : " · Earlier program";
    return escapeHtml(item.store + suffix);
  }

  function reviewNotice(summary) {
    if (summary.legacyReviewBalance == null) return "";
    return `<p class="wallet-review" role="status">Your previous balance (${summary.legacyReviewBalance.toLocaleString()} pts) needs a receipt review. Contact an admin for help. You can still use your new store points.</p>`;
  }

  function walletCard(wallet) {
    const balance = wallet.balance;
    const tier = balance >= 1000 ? "Gold" : balance >= 500 ? "Silver" : "Starter";
    const target = balance < 500 ? 500 : 1000;
    const progress = balance >= target ? "Top tier" : `${target - balance} pts to ${target === 500 ? "Silver" : "Gold"}`;
    return `<article class="wallet on-dark" data-store-id="${escapeHtml(wallet.storeId)}">
      <h3>${icon("store")} ${storeLabel(wallet)}</h3>
      <div><small>Available here</small><h2>${balance.toLocaleString()} pts</h2></div>
      <div class="wallet-tier">
        <span>${tier} Builder</span><small>${progress}</small>
        <progress aria-label="${storeLabel(wallet)} points toward ${target === 500 ? "Silver" : "Gold"} Builder" aria-valuetext="${progress}" max="${target}" value="${Math.min(target, balance)}"></progress>
      </div>
      <p>${wallet.lifetimeEarned.toLocaleString()} earned · ${wallet.lifetimeSpent.toLocaleString()} spent</p>
      <a class="primary-btn" href="rewards.html?store=${encodeURIComponent(wallet.storeId)}" aria-label="View store rewards at ${storeLabel(wallet)}">View store rewards ${icon("arrow")}</a>
    </article>`;
  }

  async function renderPoints() {
    if (!requirePageAccess(["buyer"])) return;
    shell(`${buyerHeading("Store wallets", "Earn 1 point per ₱10 at pickup. Spend points at the store where you earned them.")}<div id="buyerLoading" class="empty" role="status">Loading your points…</div>`);
    let summary;
    try { summary = await loadBuyerSummary(); }
    catch (error) { showBuyerLoadError(error, renderPoints); return; }
    const selected = summary.wallets.find(wallet => wallet.storeId === params.get("store"));
    const wallets = selected ? [selected] : summary.wallets;
    const activity = [
      ...getTransactions().map(item => ({ ...item, label: `+${item.points} pts`, description: `Receipt · ${item.receiptId}` })),
      ...getRedemptions().map(item => ({ ...item, spent: true, label: `−${item.cost} pts`, description: item.title })),
      ...getRedemptions().filter(item => item.refundedAt).map(item => ({
        ...item, date: item.refundedAt, label: `+${item.cost} pts`, description: `Pickup refund · ${item.title}`
      }))
    ].filter(item => !selected || item.storeId === selected.storeId).sort((a, b) => new Date(b.date) - new Date(a.date));
    byId("buyerLoading").outerHTML = `
      ${reviewNotice(summary)}
      ${summary.legacyReviewBalance == null && summary.redemptions.some(item => !item.storeId) ? "<p>Redemptions from the earlier combined wallet count against your oldest earnings first.</p>" : ""}
      ${selected ? `<a class="ghost-btn all-wallets" href="points.html">${icon("arrowLeft")} All store wallets</a>` : ""}
      <div class="points-layout">
        <section class="store-wallets" aria-label="Store balances">
          ${wallets.map(walletCard).join("") || `<article class="wallet on-dark">
            <h3>${icon("wallet")} Your balance</h3><h2>0 pts</h2>
            <p>Your first completed pickup will start a store wallet.</p>
            <a class="primary-btn" href="discover.html">Discover kits ${icon("arrow")}</a>
          </article>`}
        </section>
        <section class="activity-panel info-card" aria-labelledby="activityTitle">
          <h2 id="activityTitle">Point activity</h2>
          <div class="history-list">${activity.map(item => `
            <article>
              <div><strong>${storeLabel(item)}</strong><small>${escapeHtml(item.description)} · ${new Date(item.date).toLocaleDateString()}</small></div>
              <b class="${item.spent ? "spent" : "earned"}">${escapeHtml(item.label)}</b>
            </article>`).join("") || '<p class="empty">Points earned, rewards redeemed and refunds will appear here.</p>'}</div>
        </section>
      </div>`;
  }

  function rewardCard(reward, balance) {
    const needed = reward.cost - balance;
    const soldOut = reward.stock === 0;
    return `<article class="info-card">
      <div class="reward-meta">
        <span class="pill">${icon("gift")} ${reward.cost.toLocaleString()} pts</span>
        ${reward.stock == null ? "" : `<b class="reward-remaining ${soldOut ? "sold-out" : ""}">${soldOut ? "Sold out" : `${reward.stock.toLocaleString()} left`}</b>`}
      </div>
      <h3>${escapeHtml(reward.title)}</h3>
      <p>${escapeHtml(reward.description)}</p>
      <small>${soldOut ? "Check again after the store restocks." : needed > 0 ? `Earn ${needed.toLocaleString()} more points here` : `${(-needed).toLocaleString()} pts left after redemption`}</small>
      <button class="primary-btn redeem-btn" type="button" data-id="${escapeHtml(reward.id)}"
        aria-haspopup="dialog" aria-label="Redeem ${escapeHtml(reward.title)} for ${reward.cost.toLocaleString()} points at ${storeLabel(reward)}"
        data-store-id="${escapeHtml(reward.storeId)}" ${soldOut || needed > 0 ? "disabled" : ""}>Redeem</button>
    </article>`;
  }

  function pickupDeadline(item) {
    if (!item.collectBy) return "";
    const localTime = new Date(item.collectBy).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
    return `<small>Collect by <strong><time datetime="${escapeHtml(item.collectBy)}">${localTime}</time></strong>. If you miss pickup, all ${item.cost.toLocaleString()} points return to your wallet at this store.</small>`;
  }

  function refundMessage(item) {
    return `${item.cost.toLocaleString()} points returned to your wallet at ${storeLabel(item)} on ${new Date(item.refundedAt).toLocaleString()}.`;
  }

  function pickupRecord(item) {
    const collected = item.status === "Collected";
    const method = item.fulfillmentMethod === "qr" ? "QR scan" : item.fulfillmentMethod === "manual" ? "Manual code" : "";
    const state = collected ? "green" : item.status === "Refund pending" ? "yellow" : item.status === "Expired" ? "red" : "";
    return `<article data-pickup-id="${escapeHtml(item.id)}">
      <span class="pill ${state}">${escapeHtml(item.status)}</span>
      <h3>${escapeHtml(item.title)}</h3><span>${storeLabel(item)}</span>
      ${item.description ? `<span>${escapeHtml(item.description)}</span>` : ""}
      <small>#${escapeHtml(item.id.slice(-8).toUpperCase())} · ${item.cost.toLocaleString()} pts · Redeemed ${new Date(item.date).toLocaleDateString()}</small>
      ${collected ? `<small>Collected ${new Date(item.collectedAt).toLocaleString()} ${method ? "· " + method : ""}</small>`
        : item.status === "Expired" ? `<small>${refundMessage(item)}</small>`
        : item.status === "Refund pending" ? "<small>Pickup ended. Your refund is pending. Refresh later to check your wallet.</small>"
        : item.storeId ? `${pickupDeadline(item)}<button type="button" class="primary-btn show-pickup-qr" data-id="${escapeHtml(item.id)}"
            aria-haspopup="dialog" aria-label="Show pickup QR for ${escapeHtml(item.title)} at ${storeLabel(item)}, #${escapeHtml(item.id.slice(-8))}">${icon("qr")} Show pickup QR</button>`
        : `<small>Earlier reward · Contact the store with reference ${escapeHtml(item.code)} for manual review.</small>`}
    </article>`;
  }

  function showPickupQr(item, balance, recovered = false) {
    const client = buyerClient();
    const owner = currentAccount();
    const revision = openModal(`<section class="pickup-pass" aria-label="Reward pickup">
      <h2 class="transaction-heading">${balance == null ? "" : icon("check")}${recovered ? "Original pickup found" : balance == null ? "Reward pickup" : "Reward redeemed"}</h2>
      ${balance == null ? "" : `<p class="pickup-balance">${recovered ? "No additional points were spent." : `${item.cost.toLocaleString()} points spent`} · ${balance.toLocaleString()} pts left here</p>`}
      <h3>${escapeHtml(item.title)}</h3><p>${storeLabel(item)}</p>
      <small>Pickup #${escapeHtml(item.id.slice(-8).toUpperCase())}</small>
      ${pickupDeadline(item)}
      <img hidden id="pickupQrImage" alt="Single-use reward QR to show the issuing store">
      <p id="pickupQrStatus" role="status">Preparing your QR…</p>
      <span id="pickupCountdown"></span>
      <button type="button" id="refreshPickupQr" class="ghost-btn" hidden>Refresh QR</button>
      <details hidden><summary>Use a manual code instead</summary><strong>${escapeHtml(item.code)}</strong>
        <p>Keep this code private. The QR and manual code share one pickup.</p></details>
    </section>`);
    const image = byId("pickupQrImage");
    const notice = byId("pickupQrStatus");
    const countdown = byId("pickupCountdown");
    const refresh = byId("refreshPickupQr");
    const manual = byId("modalBody").querySelector("details");
    const active = () => revision === modalRevision && image.isConnected && currentAccount()?.token === owner?.token;
    let qrDeadline = 0, collectBy = 0, checking = false, loading = false;

    function collected(record) {
      const saved = getRedemptions().find(row => row.id === item.id);
      if (saved) Object.assign(saved, record);
      const row = Array.from(document.querySelectorAll("[data-pickup-id]")).find(el => el.dataset.pickupId === item.id);
      if (row) row.outerHTML = pickupRecord({ ...item, ...record });
      openModal(`<h2 class="transaction-heading">${icon("check")}Pickup confirmed</h2><p>${escapeHtml(item.title)} was collected at ${storeLabel(item)} on ${new Date(record.collectedAt).toLocaleString()}.</p>
        <p data-feedback="success" role="status">Pickup #${escapeHtml(item.id.slice(-8).toUpperCase())} is complete. The QR and manual code can no longer be used.</p>`);
    }
    async function checkStatus() {
      if (!active() || document.hidden || checking) return;
      checking = true;
      const started = Date.now();
      try {
        const status = await client.pickupStatus(item.id);
        if (!active()) return;
        if (status.status === "Collected") collected(status);
        else if (["Expired", "Refund pending"].includes(status.status)) renderRewards(item.id);
        else if (status.status === "Ready for pickup" && status.collectBy && status.serverTime) {
          collectBy = started + Date.parse(status.collectBy) - Date.parse(status.serverTime);
          manual.hidden = collectBy <= Date.now();
          if (!manual.hidden && !qrDeadline && !loading && refresh.hidden) {
            feedback(notice, "warning", "Refresh your QR or use your manual pickup code.");
            refresh.hidden = false;
          }
        }
      } catch (error) {
        if (active() && error.status === 409) return renderRewards(item.id);
        if (active() && [401, 403, 404].includes(error.status)) closeModal();
        else if (active() && !qrDeadline && !collectBy && !loading) {
          feedback(notice, "warning", "We couldn’t verify this pickup. Reconnect to check its status.");
        }
      } finally { checking = false; }
    }
    function tick() {
      if (!active()) { if (revision === modalRevision) closeModal(); return; }
      if (collectBy && Date.now() >= collectBy) {
        qrDeadline = collectBy = 0;
        refresh.hidden = manual.hidden = image.hidden = true;
        image.removeAttribute("src");
        countdown.textContent = "";
        feedback(notice, "pending", "Pickup window ended. Checking the final status…");
        checkStatus();
        return;
      }
      if (!qrDeadline) return;
      const seconds = Math.ceil((qrDeadline - Date.now()) / 1000);
      if (seconds > 0) {
        countdown.textContent = `QR expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        return;
      }
      qrDeadline = 0;
      image.hidden = true;
      image.removeAttribute("src");
      countdown.textContent = "";
      feedback(notice, "warning", "QR expired. Refresh it for free. Your pickup deadline stays the same.");
      refresh.hidden = false;
    }
    async function load() {
      if (loading) return;
      loading = true;
      refresh.hidden = true;
      feedback(notice, "pending", "Preparing your QR…");
      const started = Date.now();
      try {
        const qr = await client.rewardQr(item.id);
        if (!active()) return;
        image.src = qr.image;
        image.hidden = false;
        manual.hidden = false;
        qrDeadline = started + Date.parse(qr.expiresAt) - Date.parse(qr.serverTime);
        collectBy = started + Date.parse(qr.collectBy) - Date.parse(qr.serverTime);
        delete notice.dataset.feedback;
        notice.textContent = "Show this QR to the seller at pickup. It can be used once.";
        tick();
      } catch (error) {
        if (!active()) return;
        if (error.status === 409) {
          manual.hidden = true;
          feedback(notice, "warning", error.message);
          await checkStatus();
          return;
        }
        if ([401, 403, 404].includes(error.status)) { closeModal(); return; }
        feedback(notice, "warning", "QR unavailable. Retry or use your manual code once your pickup is verified.");
        refresh.hidden = false;
        checkStatus();
      } finally { loading = false; }
    }
    const timer = setInterval(tick, 1000);
    const poll = setInterval(checkStatus, 4000);
    const resume = () => { if (!document.hidden) { tick(); checkStatus(); } };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pagehide", closeModal);
    stopPickupQr = () => {
      clearInterval(timer);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pagehide", closeModal);
      image.closest(".pickup-pass")?.remove();
      stopPickupQr = () => {};
    };
    refresh.addEventListener("click", load);
    load();
  }

  async function renderRewards(expiredId, outcome) {
    if (!requirePageAccess(["buyer"])) return;
    shell(`${buyerHeading("Store rewards", "Use points from the same store to redeem a reward and collect it in person.")}
      ${outcome ? '<p id="redemptionResult" data-feedback="success" role="status" class="transaction-result">Redemption found. Refreshing your pickups and wallet…</p>' : ""}
      <div id="buyerLoading" class="empty" role="status">Loading your rewards…</div>`);
    const loading = byId("buyerLoading");
    const resultNotice = byId("redemptionResult");
    let summary, catalog;
    try { [summary, catalog] = await Promise.all([loadBuyerSummary(), buyerClient().rewards()]); }
    catch (error) {
      if (!loading.isConnected) return;
      if (resultNotice) feedback(resultNotice, "success", "Your redemption is saved. Refresh to see your pickup. You don’t need to redeem again.");
      showBuyerLoadError(error, () => renderRewards(expiredId, outcome));
      return;
    }
    if (!loading.isConnected) return;
    resultNotice?.remove();
    const stores = new Map(summary.wallets.map(wallet => [wallet.storeId, { ...wallet, offers: [] }]));
    for (const reward of catalog.rewards) {
      const { store, storeId } = reward;
      if (!stores.has(storeId)) stores.set(storeId, { store, storeId, balance: 0, offers: [] });
      stores.get(storeId).offers.push(reward);
    }
    const selected = stores.get(params.get("store"));
    const visible = selected ? [selected] : [...stores.values()];
    // Keep active pickups within reach even when browsing a different store.
    const pickups = [...getRedemptions()].sort((a, b) =>
      Number(b.status === "Ready for pickup") - Number(a.status === "Ready for pickup"));
    const expired = summary.redemptions.find(item => item.id === expiredId && item.status === "Expired");
    const refundPending = summary.redemptions.find(item => item.id === expiredId && item.status === "Refund pending");
    byId("buyerLoading").outerHTML = `
      ${reviewNotice(summary)}
      ${expired ? `<p class="transaction-result" data-feedback="success" role="status">Pickup expired. ${refundMessage(expired)}</p>` : ""}
      ${refundPending ? `<p class="transaction-result" data-feedback="warning" role="status">Pickup ended for ${escapeHtml(refundPending.title)}. Your ${refundPending.cost.toLocaleString()} point refund is pending. Refresh later to check your balance.</p>` : ""}
      <section id="pendingRedemptions" class="wallet-review" aria-live="polite" hidden></section>
      <div class="reward-tools">
        ${selected ? `<a class="ghost-btn" href="rewards.html">${icon("arrowLeft")} All store rewards</a>` : ""}
        ${pickups.length ? `<a class="ghost-btn" href="#rewardPickups">${icon("qr")} My pickups</a>` : ""}
        <button class="ghost-btn" type="button" id="refreshRewards">${icon("refresh")} Refresh rewards</button>
      </div>
      <div class="reward-layout">
        <div class="reward-catalog">
          ${visible.map(wallet => `<section class="store-rewards">
            <div class="reward-store-heading">
              <h2>${storeLabel(wallet)}</h2>
              <p class="buyer-balance">${icon("wallet")} Available here <b>${wallet.balance.toLocaleString()} pts</b></p>
            </div>
            ${wallet.offers.length ? `<div class="reward-grid">${wallet.offers.map(item => rewardCard(item, wallet.balance)).join("")}</div>` : '<p class="empty">This store has no active rewards yet. Your points are saved.</p>'}
          </section>`).join("") || '<div class="empty">No stores are offering rewards yet. <a href="points.html">View store wallets</a></div>'}
        </div>
        <section id="rewardPickups" tabindex="-1" aria-labelledby="pickupHeading">
          <h2 id="pickupHeading">My pickups</h2>
          <div class="history-list">${pickups.map(pickupRecord).join("") || `<div class="empty">
            ${icon("qr")}<h3>No pickups yet</h3>
            <p>After you redeem a reward, open its QR here and show it to the seller at pickup.</p>
          </div>`}</div>
        </section>
      </div>`;
    document.querySelectorAll(".show-pickup-qr").forEach(button => button.addEventListener("click", () => {
      const item = getRedemptions().find(row => row.id === button.dataset.id);
      if (item) showPickupQr(item);
    }));
    byId("refreshRewards").addEventListener("click", renderRewards);
    if (location.hash === "#rewardPickups") byId("rewardPickups").focus();
    await bindRedemptionActions(stores, catalog.collectionDays, summary, outcome, Boolean(expired));
  }

  async function bindRedemptionActions(stores, collectionDays, summary, outcome, showingRefund) {
    const client = buyerClient();
    const panel = byId("pendingRedemptions");
    const offerFor = row => stores.get(row.storeId)?.offers.find(item => item.id === row.rewardId);
    function refreshPending() {
      if (!panel.isConnected) return [];
      panel.replaceChildren();
      let pending;
      try { pending = client.pendingRedemptions(); }
      catch {
        panel.hidden = false;
        panel.textContent = "Pending requests cannot be checked. Enable browser storage and reload before redeeming.";
        document.querySelectorAll(".redeem-btn").forEach(button => { button.disabled = true; });
        return [];
      }
      panel.hidden = pending.length === 0;
      for (const row of pending) {
        const reward = offerFor(row);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ghost-btn";
        if (!panel.childElementCount) button.id = "checkPendingRedemption";
        button.textContent = "Check redemption status" + (reward ? " · " + reward.title : "");
        button.addEventListener("click", () => confirmReward(reward, row));
        panel.append(button);
      }
      return pending;
    }

    function confirmReward(reward, pending) {
      const wallet = reward && stores.get(reward.storeId);
      const available = reward && reward.stock !== 0 && wallet.balance >= reward.cost;
      const terms = available ? `<dl class="transaction-summary">
          <div><dt>Store</dt><dd>${storeLabel(reward)}</dd></div>
          <div><dt>Available here</dt><dd>${wallet.balance.toLocaleString()} pts</dd></div>
          <div><dt>Reward cost</dt><dd>−${reward.cost.toLocaleString()} points</dd></div>
          <div class="total"><dt>After redemption</dt><dd>${(wallet.balance - reward.cost).toLocaleString()} points left</dd></div>
        </dl>
        <p>Pick up <strong>within ${collectionDays} days</strong>. Miss the deadline and all ${reward.cost.toLocaleString()} points return to this store’s wallet. Refreshing the five-minute QR won’t extend the deadline.</p>` : "";
      const revision = openModal(`<h2>${pending ? "Checking redemption" : "Redeem " + escapeHtml(reward.title) + "?"}</h2>
        <div id="rewardTerms" ${pending ? "hidden" : ""}>${terms}</div>
        <p id="redeemError" role="status" data-feedback="pending"></p>
        <div class="modal-actions"><button class="primary-btn" id="confirmRedeem" type="button">Confirm redemption</button>
          <button class="ghost-btn" id="dismissRedemption" type="button">Back to rewards</button></div>`);
      byId("dismissRedemption").addEventListener("click", closeModal);
      const confirm = byId("confirmRedeem");
      const notice = byId("redeemError");
      let checking = Boolean(pending);
      async function proceed() {
        if (confirm.disabled || modalRevision !== revision) return;
        confirm.disabled = true;
        confirm.textContent = checking ? "Checking status…" : "Redeeming…";
        confirm.setAttribute("aria-busy", "true");
        feedback(notice, "pending", checking ? "Checking the original request. This won’t spend points." : "Checking your wallet and reserving the reward…");
        try {
          const result = checking ? await client.checkRedemption(pending) : await client.redeem(reward, pending?.requestId);
          if (modalRevision !== revision) return;
          if (result) return await renderRewards(result.redemption.id, result);
          // No committed record yet. Never submit a purchase on a status check.
          checking = !available;
          byId("modalBody").querySelector("h2").textContent = available ? "Retry " + reward.title + "?" : "Redemption not confirmed";
          byId("rewardTerms").hidden = !available;
          feedback(notice, "warning", "No completed request was found. " + (!available
            ? "This reward is currently unavailable. Check again later."
            : reward.revision !== pending.revision ? "The offer changed. Review the current terms before retrying."
            : "Retrying uses the original request to prevent a second charge."));
          confirm.textContent = available ? "Retry redemption" : "Check status";
        } catch (error) {
          if (modalRevision !== revision || error.code === "ACCOUNT_CHANGED") return;
          if (!checking && [400, 404, 409].includes(error.status)) {
            openModal(`<h2>Reward unavailable</h2><p role="alert" data-feedback="error">${escapeHtml(error.message)}</p><button class="primary-btn" id="reloadRewards">Refresh rewards</button>`);
            byId("reloadRewards").addEventListener("click", renderRewards);
            return;
          }
          pending ||= refreshPending().find(row => row.storeId === reward.storeId && row.rewardId === reward.id);
          if (!pending) {
            feedback(notice, "error", "Could not save or check this request. Refresh rewards before trying again.");
            confirm.hidden = true;
            return;
          }
          checking = true;
          byId("rewardTerms").hidden = true;
          byId("modalBody").querySelector("h2").textContent = "Check your redemption";
          feedback(notice, "warning", "Redemption unconfirmed. Check the original request before trying again. Checking won’t spend more points.");
          confirm.textContent = "Check status";
        } finally {
          refreshPending();
          confirm.removeAttribute("aria-busy");
          confirm.disabled = false;
        }
      }
      confirm.addEventListener("click", proceed);
      if (checking) proceed();
    }

    document.querySelectorAll(".redeem-btn").forEach(button => button.addEventListener("click", () => {
      const { storeId, id } = button.dataset;
      const pending = refreshPending().find(row => row.storeId === storeId && row.rewardId === id);
      if (!button.disabled) confirmReward(offerFor({ storeId, rewardId: id }), pending);
    }));
    if (outcome) {
      const item = summary.redemptions.find(row => row.id === outcome.redemption.id) || outcome.redemption;
      if (item.status === "Ready for pickup") showPickupQr(item, stores.get(item.storeId)?.balance ?? outcome.balance, outcome.recovered);
      if (item.status === "Collected") openModal("<h2>Reward already collected</h2><p>This pickup code has already been used.</p>");
      // Keep the key until the authenticated buyer has received the result.
      try { await client.acknowledgeRedemption(outcome.requestId); }
      catch (error) {
        if (error.code === "ACCOUNT_CHANGED") return;
        // Storage may have become unavailable. Keep offering read-only recovery.
      }
      refreshPending();
    } else {
      const [pending] = refreshPending();
      if (pending && !showingRefund) confirmReward(offerFor(pending), pending);
    }
  }

  function sellerStockRow(product) {
    return `<form class="seller-table-row seller-stock-form" data-id="${escapeHtml(product.id)}" data-current-stock="${product.liveStock}">
      <span class="seller-product-name"><b>${escapeHtml(product.name)}</b><small>${escapeHtml(product.grade)} · ${escapeHtml(product.skill)}</small></span>
      <span class="seller-product-status"><em class="pill ${statusClass(product.liveStatus)}">${escapeHtml(product.liveStatus)}</em></span>
      <label class="seller-quantity"><span>Available units</span><input name="stock" required type="number" min="0" max="1000000" step="1" value="${product.liveStock}" aria-label="${escapeHtml(product.name)} stock"></label>
      <span class="seller-demand"><b>${product.demandScore}</b><small>Demand score</small></span>
      <span class="seller-row-actions">
        <button class="ghost-btn seller-view-product" type="button" aria-haspopup="dialog" aria-label="View ${escapeHtml(product.name)}" data-id="${escapeHtml(product.id)}">View</button>
        <button class="ghost-btn" type="button" aria-label="Reset stock for ${escapeHtml(product.name)}" data-stock-reset hidden>Reset</button>
        <button class="primary-btn" type="submit" aria-label="Save stock for ${escapeHtml(product.name)}">Save</button>
      </span>
      <span class="stock-row-error" role="status" hidden></span>
    </form>`;
  }

  async function renderSeller(notice = "", initialLoad = false) {
    if (!requirePageAccess(["seller"])) return;

    const sellerAccount = currentAccount();
    let liveProductsList = [];
    let storeOwner;
    let recordedSales = [];
    let revenueSales = [];
    let reservations = [];
    let reservationTime;
    const receipt = typeof notice === "string" && notice
      ? `<p id="sellerSavedNotice" data-feedback="success" role="status">${escapeHtml(notice)}</p>` : "";
    // The header is rebuilt again after the request, including after a sale.
    shell(`${receipt}<div class="empty" role="status">Loading your store dashboard…</div>`, { delayFirstStrike: true });
    
    try {
      const options = { headers: { Authorization: `Bearer ${sellerAccount.token}` }, cache: "no-store", signal: AbortSignal.timeout(15000) };
      const [response, salesResponse, reservationData] = await Promise.all([
        fetch(`${API}/admin/dashboard`, options),
        fetch(`${API}/sales?days=366`, options),
        buyerClient().reservations()
      ]);
      if (currentAccount()?.token !== sellerAccount.token) return;
      reservationTime = reservationData.serverTime;
      reservations = reservationData.reservations;
      if (!salesResponse.ok) throw new Error("Unable to load completed sales.");
      revenueSales = (await salesResponse.json()).sales;
      const today = window.GUNPLA_SALES.today();
      const cutoff = new Date(`${today}T00:00:00Z`);
      cutoff.setUTCDate(cutoff.getUTCDate() - 27);
      recordedSales = revenueSales.filter((sale) => sale.date >= cutoff.toISOString().slice(0, 10) && sale.date <= today);
      if (!response.ok) throw new Error("Unable to load your store inventory.");
      const dashboard = await response.json();
      if (currentAccount()?.token !== sellerAccount.token) return;
      liveProductsList = dashboard.products;
      storeOwner = dashboard.user;
    } catch (error) {
      if (currentAccount()?.token !== sellerAccount.token || error.code === "ACCOUNT_CHANGED") return;
      shell(`${receipt}<section class="info-card"><h2>Unable to load your store inventory</h2>
        <p data-feedback="warning" role="status">${receipt ? "Your update was saved. Refresh the dashboard to see it." : "Check your connection and sign in again if your session expired."}</p>
        <button type="button" id="retryDashboard" class="primary-btn">Refresh dashboard</button>
        <a class="ghost-btn" href="${sellerProducts}">Open product catalog</a></section>`, { delayFirstStrike: true });
      byId("retryDashboard").addEventListener("click", () => renderSeller(notice));
      return;
    }

    const receipts = recordedSales;
    const sellerOffers = getSellerOffers();
    const sellerOfferReceipts = receipts.filter((receipt) => receipt.source === "seller-offer");
    const offerSales = sellerOfferReceipts.reduce((sum, receipt) => sum + Number(receipt.amount || 0), 0);
    const serviceSales = sellerOfferReceipts
      .filter((receipt) => receipt.category === "Service")
      .reduce((sum, receipt) => sum + Number(receipt.amount || 0), 0);
    const lowStockOffers = sellerOffers.filter((offer) => offer.category !== "Service" && Number(offer.stock || 0) <= 3);

    const products = liveProductsList.map((product) => ({
      ...product,
      liveStock: Number(product.stock),
      liveStatus: product.status,
      soldCount: receipts.reduce((sum, receipt) => sum + receipt.lineItems.filter((line) => line.productId === product.id).reduce((quantity, line) => quantity + line.quantity, 0), 0)
    }));

    const sales = receipts.reduce((sum, receipt) => sum + Number(receipt.amount), 0);
    const demandRows = products.map((product) => {
      const receiptHits = product.soldCount;

      const reservationHits = reservations.filter((item) =>
        item.productId === product.id ||
        String(item.name || "").toLowerCase().includes(String(product.name).toLowerCase())
      ).length;

      const lowStockBoost = product.liveStock <= 5 ? 18 : 0;
      const preorderBoost = product.liveStatus === "Pre-order" ? 14 : 0;

      return {
        ...product,
        demandScore: receiptHits * 16 + reservationHits * 20 + lowStockBoost + preorderBoost
      };
    }).sort((a, b) => b.demandScore - a.demandScore);

    // Keep the overview and the stock editor in sync after an automatic refresh.
    function drawInventoryOverview() {
      const low = products.filter(product => product.liveStock <= 5)
        .sort((a, b) => a.liveStock - b.liveStock || b.soldCount - a.soldCount);
      const estimate = low.reduce((sum, product) => sum + (12 - product.liveStock) * product.price, 0);
      const health = products.length ? Math.round((products.length - low.length) / products.length * 100) : 0;
      byId("sellerStockHealth").textContent = products.length ? health + "%" : "—";
      byId("sellerLowStockCount").textContent = products.length
        ? `${low.length} of ${products.length} kits at 5 units or less`
        : "No kits listed";
      byId("sellerRestockEstimate").textContent = money(estimate);
      byId("sellerRestockActions").innerHTML = low.map(product => `
        <button type="button" class="seller-restock-link" data-restock="${escapeHtml(product.id)}">
          <span class="pill ${product.liveStock ? "yellow" : "red"}">${product.liveStock} left</span>
          <span>${escapeHtml(product.name)}</span>
          <span class="seller-restock-edit">Edit ${icon("arrow")}</span>
        </button>`).join("") || (products.length
        ? '<p class="empty">All kits have more than 5 units available.</p>'
        : `<p class="empty">No inventory yet. <a href="${sellerProducts}">List your first kit</a></p>`);

      const top = demandRows[0];
      byId("sellerTopDemandGrade").textContent = top?.grade || "—";
      byId("sellerTopDemandName").textContent = top?.name || "No product data yet";
      const grades = ["EG", "HG", "RG", "MG"].map(grade => ({
        grade,
        value: receipts.reduce((sum, receipt) => sum + receipt.lineItems.filter(line => line.grade === grade)
          .reduce((units, line) => units + line.quantity, 0), 0) + low.filter(product => product.grade === grade).length
      }));
      const peak = Math.max(1, ...grades.map(item => item.value));
      byId("sellerGradeInterest").innerHTML = grades.map(item => `
        <div class="seller-bar-row compact">
          <span>${item.grade}</span>
          <div><i style="width:${item.value / peak * 100}%"></i></div>
          <strong>${item.value}</strong>
        </div>`).join("");
    }

    const actionFor = (product) => {
      if (product.liveStock === 0) return "Move to pre-order or restock now";
      if (product.liveStock <= 3) return "Urgent restock needed";
      if (product.liveStock <= 5) return "Monitor and prepare reorder";
      if (product.soldCount === 0 && product.liveStock >= 12) return "Promote or bundle with tools";
      return "Stock level is healthy";
    };

    shell(`
      <section class="seller-command" id="sellerOverview">
        <div>
          <p class="kicker">${escapeHtml(storeOwner.storeName || "Seller dashboard")}</p>
          <h1>Sales and inventory</h1>
        </div>
        <div class="seller-actions">
          <a class="primary-btn" href="#sellerSales">${icon("receipt")} Record a sale</a>
          <a class="ghost-btn" href="${sellerProducts}">${icon("box")} Manage products</a>
          <a class="ghost-btn" href="#sellerRewards">${icon("gift")} Store rewards</a>
          <a class="ghost-btn" href="#sellerPredictions">${icon("chart")} View predictions</a>
        </div>
      </section>

      ${receipt}
      <section class="metric-grid seller-metric-grid" aria-label="Store overview">
        <article class="seller-sales-total on-dark">
          <a href="#sellerRevenue">
            <span>${icon("chart")} Sales · last 28 days</span>
            <b>${money(sales)}</b>
            <small>${receipts.length} ${receipts.length === 1 ? "receipt" : "receipts"} · View revenue ${icon("arrow")}</small>
          </a>
        </article>
        <article>
          <a href="#sellerPickups">
            <span>${icon("clock")} Active reservations</span>
            <b id="activeHoldCount">0</b>
            <small><span id="completedPickupCount"></span> ${icon("arrow")}</small>
          </a>
        </article>
        <article>
          <a href="#sellerStock">
            <span>${icon("box")} Stock health</span>
            <b id="sellerStockHealth"></b>
            <small><span id="sellerLowStockCount"></span> ${icon("arrow")}</small>
          </a>
        </article>
        <article>
          <a href="#sellerRestock">
            <span>${icon("wallet")} Restock value</span>
            <b id="sellerRestockEstimate"></b>
            <small>Refill to 12 at retail prices ${icon("arrow")}</small>
          </a>
        </article>
      </section>

      <section class="seller-grid seller-priorities" aria-label="Tasks">
        <article class="info-card seller-panel" id="sellerPickups" aria-labelledby="sellerPickupsTitle">
          <div class="seller-panel-head">
            <div>
              <h2 id="sellerPickupsTitle">Pickup queue</h2>
              <p>48-hour holds, earliest deadline first.</p>
            </div>
            <button type="button" class="seller-section-link" id="refreshPickups" aria-controls="pickupQueue" aria-label="Refresh pickup queue">${icon("refresh")} Refresh</button>
          </div>
          <p id="pickupQueueStatus" role="status"></p>
          <div id="pickupQueue"></div>
        </article>
        <article class="info-card seller-panel" id="sellerRestock" aria-labelledby="sellerRestockTitle">
          <div class="seller-panel-head">
            <div>
              <h2 id="sellerRestockTitle">Restock priorities</h2>
              <p>Kits with 5 units or less, starting with the lowest stock.</p>
            </div>
            <a class="seller-section-link" href="#sellerStock">All stock ${icon("arrow")}</a>
          </div>
          <div id="sellerRestockActions"></div>
        </article>
      </section>

      <section class="seller-sales-panel" id="sellerSales" aria-labelledby="sellerSalesTitle"></section>

      <section class="seller-predictions" id="sellerPredictions" aria-labelledby="sellerPredictionsTitle"></section>

      <section class="seller-sales-panel" id="sellerRewards" aria-labelledby="sellerRewardsTitle">
        <p class="kicker">Loyalty</p>
        <h2 id="sellerRewardsTitle">Store rewards</h2>
        <p>Buyers see <strong>${storeLabel({ storeId: storeOwner.id, store: storeOwner.storeName || `${storeOwner.username}'s store` })}</strong> on their wallet.</p>
        <p>Set your own point costs and choose how to track stock. Pausing or archiving a reward keeps existing pickup codes valid.</p>
        <div id="sellerRewardPickup"></div>
        <div id="sellerRewardEditor"></div>
      </section>

      <section class="seller-offer-panel" id="sellerOffers">
        <div class="seller-panel-head">
          <div>
            <p class="kicker">Other sales</p>
            <h2>Tools, supplies, and services</h2>
            <p>Record sales of extra tools, materials and services. This browser saves your offer listings.</p>
          </div>
          <span class="pill">${sellerOffers.length} listings</span>
        </div>

        <dl class="seller-offer-summary">
          <div><dt>Add-on sales · 28 days</dt><dd>${money(offerSales)}</dd></div>
          <div><dt>Service revenue · 28 days</dt><dd>${money(serviceSales)}</dd></div>
          <div><dt>Supplies at 3 units or less</dt><dd>${lowStockOffers.length}</dd></div>
        </dl>

        <form class="seller-offer-form" id="sellerOfferForm">
          <label>Offer name<input id="offerName" required placeholder="Nippers, hobby knife, panel lining"></label>
          <label>Category
            <select id="offerCategory" required>
              <option>Tool</option>
              <option>Supply</option>
              <option>Service</option>
              <option>Add-on</option>
            </select>
          </label>
          <label>Price<input id="offerPrice" required type="number" min="1" placeholder="350"></label>
          <label>Stock / slots<input id="offerStock" required type="number" min="0" placeholder="10"></label>
          <label class="wide">Description<input id="offerDescription" required placeholder="Short seller note for this offer"></label>
          <button class="primary-btn">Add offer</button>
        </form>

        <div class="seller-offer-grid">
          ${sellerOffers.map((offer) => `
            <article class="seller-offer-card">
              <div class="seller-offer-top">
                <span class="pill">${escapeHtml(offer.category)}</span>
                <strong>${money(offer.price)}</strong>
              </div>
              <h3>${escapeHtml(offer.name)}</h3>
              <p>${escapeHtml(offer.description)}</p>
              <small>${Number(offer.stock)} ${offer.category === "Service" ? "service slots" : "units in stock"} · ${escapeHtml(offer.status)}</small>
              <p role="status" class="offer-result"></p>
              <div class="seller-offer-actions">
                <button class="primary-btn seller-offer-sale" type="button" data-id="${escapeHtml(offer.id)}" ${Number(offer.stock || 0) <= 0 ? "disabled" : ""}>Record sale</button>
                <button class="ghost-btn destructive seller-offer-delete" type="button" data-id="${escapeHtml(offer.id)}">Remove</button>
              </div>
            </article>
          `).join("")}
        </div>
      </section>

      <section class="seller-grid" aria-label="Sales analytics">
        <article class="info-card seller-panel wide" id="sellerRevenue" aria-labelledby="receiptRevenueTitle"></article>
        <article class="info-card seller-panel" id="sellerInsights">
          <p class="kicker">Buyer demand</p>
          <h2>Grade interest</h2>
          <div id="sellerGradeInterest"></div>
          <p class="seller-note">Each bar counts units sold in the last 28 days plus listings with 5 units or less.</p>
          <div class="seller-demand-leader">
            <h3>Top demand signal</h3>
            <span class="pill" id="sellerTopDemandGrade"></span>
            <strong id="sellerTopDemandName"></strong>
            <p>Scores reflect sales, reservations, low stock and pre-orders.</p>
          </div>
          <a class="seller-section-link" href="#sellerPredictions">View predictions ${icon("arrow")}</a>
        </article>
      </section>

      <section class="info-card seller-panel" id="sellerStock" aria-labelledby="sellerStockTitle">
        <div class="seller-panel-head">
          <div>
            <p class="kicker">Inventory</p>
            <h2 id="sellerStockTitle">Stock control</h2>
            <p>Update available units after setting aside any reserved kits.</p>
          </div>
          <a class="seller-section-link" href="${sellerProducts}">Manage products ${icon("arrow")}</a>
        </div>
        <div class="stock-monitor-bar"><p id="sellerStockSync">Checking stock…</p><span class="sr-only" role="status"></span>
          <button id="sellerStockRefresh" class="ghost-btn" type="button">Check stock now</button></div>
        <details class="seller-stock-summary"><summary>Stock totals and alerts</summary><div id="sellerStockSnapshot"></div></details>
        <p id="sellerStockFeedback" role="status"></p>
        <div class="seller-table">
          <div class="seller-table-head" aria-hidden="true">
            <span>Product</span><span>Status</span><span>Available</span><span>Demand</span><span>Actions</span>
          </div>
          <div id="sellerStockRows"></div>
        </div>
      </section>
      <a class="seller-section-link seller-back" href="#sellerOverview">Back to overview ${icon("arrow")}</a>
    `, { delayFirstStrike: !initialLoad });

    const queue = byId("pickupQueue");
    const refreshPickups = byId("refreshPickups");
    const pickupStatus = byId("pickupQueueStatus");
    function queueIsCurrent() {
      const account = currentAccount();
      return queue.isConnected && account?.role === "seller" && account.token === sellerAccount.token;
    }
    function setQueueBusy(busy) {
      refreshPickups.disabled = busy;
      queue.inert = busy;
    }
    let holdEnded;
    function drawPickups(serverTime) {
      const active = reservations.filter(item => item.status === "Reserved")
        .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
      const expired = reservations.filter(item => item.status === "Expired");
      const completed = reservations.filter(item => item.status === "Completed").length;
      byId("completedPickupCount").textContent = `${completed} completed pickup${completed === 1 ? "" : "s"}`;
      queue.innerHTML = `
        <div class="seller-list seller-pickup-list">
          ${active.map(item => `
            <div data-hold-id="${escapeHtml(item.id)}">
              <span class="pill green">Reserved</span>
              <b>${escapeHtml(item.name)} × ${item.quantity} · ${money(item.amount)}</b>
              <small id="hold-${escapeHtml(item.id)}">${escapeHtml(item.customer || "Buyer")} · #${escapeHtml(item.id.slice(-8).toUpperCase())} · ${new Date(item.createdAt).toLocaleDateString()}</small>
              <div class="hold-timing">${holdTiming(item)}</div>
              <div class="seller-reservation-actions">
                <button class="primary-btn seller-reservation-action" data-id="${escapeHtml(item.id)}" aria-describedby="hold-${escapeHtml(item.id)}" aria-haspopup="dialog" data-status="Completed" type="button">Complete pickup</button>
                <button class="ghost-btn destructive seller-reservation-action" data-id="${escapeHtml(item.id)}" aria-describedby="hold-${escapeHtml(item.id)}" aria-haspopup="dialog" data-status="Cancelled" type="button">Cancel reservation</button>
              </div>
            </div>
          `).join("") || `<p class="empty">${icon("check")} No active reservations.</p>`}
        </div>
        ${expired.length ? `<details class="seller-expired">
          <summary>Expired reservations (${expired.length})</summary>
          <div class="seller-list">${expired.map(item => `<div>
            <span class="pill">Expired</span>
            <b>${escapeHtml(item.name)}</b>
            <small>${escapeHtml(item.customer || "Buyer")} · ${escapeHtml(item.id)}</small>
            ${holdTiming(item)}
          </div>`).join("")}</div>
        </details>` : ""}`;
      clearTimeout(holdDeadlineTimer);
      holdEnded = watchHoldDeadlines(active, serverTime);
    }
    drawPickups(reservationTime);
    // Keep edits to stock, offers and rewards intact while checking for new holds.
    refreshPickups.addEventListener("click", async () => {
      if (refreshPickups.disabled || !queueIsCurrent()) return;
      setQueueBusy(true);
      feedback(pickupStatus, "pending", "Checking reservations…");
      try {
        const latest = await buyerClient().reservations();
        if (!queueIsCurrent()) return;
        if (!Array.isArray(latest.reservations)) throw new Error("Invalid reservation list");
        reservations = latest.reservations;
        drawPickups(latest.serverTime);
        feedback(pickupStatus, "success", "Pickup queue updated.");
        activeStockMonitor?.refresh();
      } catch (error) {
        if (queueIsCurrent() && error.code !== "ACCOUNT_CHANGED") feedback(pickupStatus, "warning", "Could not refresh. Showing earlier reservations. Try again.");
      } finally {
        setQueueBusy(false);
      }
    });
    queue.addEventListener("click", (event) => {
      const button = event.target.closest(".seller-reservation-action");
      if (!button || queue.inert || !queueIsCurrent()) return;
      const reservation = reservations.find((item) => item.id === button.dataset.id);
      if (holdEnded(reservation.id)) return openModal("<h2>Pickup window ended</h2>");
      confirmHoldChange({
        item: reservation, status: button.dataset.status, holdEnded,
        region: pickupStatus, setBusy: setQueueBusy, render: renderSeller
      });
    });

    const rewardEditor = window.GUNPLA_SELLER_REWARDS.mount({ container: byId("sellerRewardEditor"), pickup: byId("sellerRewardPickup"), client: buyerClient(), escapeHtml });
    stopScanner = () => { rewardEditor.destroy(); stopScanner = () => {}; };
    const saleEditor = window.GUNPLA_SALES.mount({ container: byId("sellerSales"), products: liveProductsList, receipts: recordedSales, api: API, token: sellerAccount.token,
      onSaved: (sale) => renderSeller(`Sale ${sale.id} recorded · ${money(sale.amount)}. ${sale.deductStock ? "Stock deducted." : "Stock unchanged."}`) });

    window.GUNPLA_REVENUE.mount({ container: byId("sellerRevenue"), receipts: revenueSales, storeId: storeOwner.id, settings: sellerRevenueSettings });

    window.GUNPLA_PREDICTIONS.mount({
      container: byId("sellerPredictions"), products: liveProductsList,
      receipts: recordedSales, storeId: storeOwner.id
    });

    byId("sellerOfferForm")?.addEventListener("submit", (event) => {
      event.preventDefault();

      const category = byId("offerCategory").value;
      const offer = {
        id: `offer-${Date.now()}`,
        name: byId("offerName").value.trim(),
        category,
        price: Math.max(1, Number(byId("offerPrice").value) || 0),
        stock: Math.max(0, Number(byId("offerStock").value) || 0),
        status: category === "Service" ? "Bookable" : "Available",
        description: byId("offerDescription").value.trim()
      };

      setSellerOffers([offer, ...getSellerOffers()]);
      renderSeller();
    });

    document.querySelectorAll(".seller-offer-sale").forEach((button) => {
      button.addEventListener("click", async () => {
        const offer = getSellerOffers().find((item) => item.id === button.dataset.id);
        if (!offer || button.disabled) return;
        const card = button.closest(".seller-offer-card");
        const notice = card.querySelector(".offer-result");
        const remove = card.querySelector(".seller-offer-delete");
        button.dataset.requestId ||= window.GUNPLA_SALES.requestId();
        button.dataset.date ||= window.GUNPLA_SALES.today();
        button.disabled = remove.disabled = true;
        button.setAttribute("aria-busy", "true");
        feedback(notice, "pending", `Recording ${money(offer.price)} for ${offer.name}…`);
        try { await recordSellerSale({ ...offer, requestId: button.dataset.requestId, date: button.dataset.date }, sellerAccount); }
        catch (error) {
          feedback(notice, error.uncertain ? "warning" : "error", error.message);
          button.textContent = error.uncertain ? "Retry same sale" : "Record sale";
          button.removeAttribute("aria-busy");
          button.disabled = false;
          remove.disabled = !!error.uncertain;
        }
      });
    });

    document.querySelectorAll(".seller-offer-delete").forEach((button) => {
      button.addEventListener("click", () => {
        const offers = getSellerOffers().filter((item) => item.id !== button.dataset.id);
        setSellerOffers(offers);
        renderSeller();
      });
    });

    byId("sellerRestockActions").addEventListener("click", event => {
      const trigger = event.target.closest("[data-restock]");
      if (!trigger) return;
      const row = Array.from(byId("sellerStockRows").children).find(item => item.dataset.id === trigger.dataset.restock);
      if (!row) return;
      row.scrollIntoView({ block: "center" });
      row.elements.stock.focus({ preventScroll: true });
      row.elements.stock.select();
    });

    function drawStockRows() {
      drawInventoryOverview();
      window.GUNPLA_STOCK_MONITOR.summary(byId("sellerStockSnapshot"), products);
      byId("sellerStockRows").innerHTML = demandRows.map(sellerStockRow).join("") || '<p class="empty">Add a kit to start editing stock.</p>';
      document.querySelectorAll(".seller-stock-form").forEach((form) => {
        const input = form.querySelector("input[name=stock]");
        form.addEventListener("input", () => {
          form.querySelector(".stock-row-error").hidden = true;
          form.dataset.dirty = String(Number(input.value) !== Number(form.dataset.currentStock));
          form.querySelector("[data-stock-reset]").hidden = form.dataset.dirty !== "true";
        });
        form.querySelector("[data-stock-reset]").addEventListener("click", () => {
          input.value = form.dataset.currentStock;
          form.dataset.dirty = "false";
          form.querySelector("[data-stock-reset]").hidden = true;
          form.querySelector(".stock-row-error").hidden = true;
          activeStockMonitor?.refresh();
        });
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          if (form.dataset.saving === "true" || !form.reportValidity()) return;
          const product = liveProductsList.find((item) => String(item.id) === form.dataset.id);
          if (!product) return;
          form.dataset.saving = "true";
          const notice = form.querySelector(".stock-row-error");
          const submit = form.querySelector('button[type="submit"]');
          const quantity = input.valueAsNumber;
          byId("sellerStockFeedback").textContent = "";
          submit.setAttribute("aria-busy", "true");
          submit.textContent = "Saving…";
          const controls = [...form.elements];
          controls.forEach(control => { control.disabled = true; });
          notice.hidden = false;
          feedback(notice, "pending", `Saving stock for ${product.name}…`);
          try {
            const response = await fetch(API + "/products/" + encodeURIComponent(product._id), {
              method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + sellerAccount.token },
              signal: AbortSignal.timeout(15000),
              // The quick editor changes quantity only. Keep the seller's manual availability setting.
              body: JSON.stringify({ stock: quantity, expectedVersion: product.__v })
            });
            const saved = await response.json().catch(() => ({}));
            if (!form.isConnected || sellerAccount.token !== currentAccount()?.token) return;
            if (!response.ok) throw Object.assign(new Error(saved.message || "Unable to save stock."), { status: response.status });
            if (saved._id !== product._id || saved.stock !== quantity) throw new Error("Invalid stock response.");
            const message = `Stock saved for ${product.name}. ${form.dataset.currentStock} → ${saved.stock} available · ${saved.status}.`;
            feedback(byId("sellerStockFeedback"), "success", message);
            form.dataset.currentStock = String(saved.stock);
            form.dataset.dirty = "false";
            form.querySelector("[data-stock-reset]").hidden = true;
            notice.hidden = true;
          } catch (error) {
            const check = uncertain(error) || error.status === 409;
            const message = uncertain(error) ? "Stock update unconfirmed." : error.message;
            feedback(notice, check ? "warning" : "error", message + (check ? " Select Reset to check the latest stock before editing again." : ""));
            if (check) form.querySelector("[data-stock-reset]").hidden = false;
            return;
          } finally {
            form.dataset.saving = "false";
            submit.removeAttribute("aria-busy");
            submit.textContent = "Save";
            controls.forEach(control => { control.disabled = false; });
          }
          activeStockMonitor?.refresh();
        });
      });
    document.querySelectorAll(".seller-view-product").forEach((button) => {
      button.addEventListener("click", () => {
        const product = demandRows.find((item) => item.id === button.dataset.id);
        if (!product) return;

        openModal(`
          <h2>${escapeHtml(product.name)}</h2>
          <p>${escapeHtml(product.description || "")}</p>
          <p><b>Status:</b> ${product.liveStatus} · <b>Stock:</b> ${product.liveStock} · <b>Demand score:</b> ${product.demandScore}</p>
          <p><b>Recommended seller action:</b> ${actionFor(product)}</p>
        `);
      });
    });
    }
    drawStockRows();

    const applyStock = (snapshot, rewardVersions) => {
      rewardEditor.sync(snapshot, rewardVersions);
      const previous = new Map(liveProductsList.map((product) => [String(product._id), product]));
      const previousIds = [...previous.keys()].sort().join(",");
      const nextIds = snapshot.map((product) => String(product._id)).sort().join(",");
      const changed = window.GUNPLA_STOCK_MONITOR.merge(liveProductsList, snapshot);
      if (!changed && previousIds === nextIds) return 0;
      liveProductsList.splice(0, liveProductsList.length, ...snapshot.map((product) => Object.assign(previous.get(String(product._id)) || {}, product)));
      products.splice(0, products.length, ...liveProductsList.map((product) => ({ ...product, liveStock: Number(product.stock), liveStatus: product.status,
        soldCount: receipts.reduce((sum, receipt) => sum + receipt.lineItems.filter((line) => line.productId === product.id).reduce((units, line) => units + line.quantity, 0), 0) })));
      demandRows.splice(0, demandRows.length, ...products.map((product) => ({ ...product,
        demandScore: product.soldCount * 16 + reservations.filter((item) => item.productId === product.id).length * 20 + (product.liveStock <= 5 ? 18 : 0) + (product.liveStatus === "Pre-order" ? 14 : 0)
      })).sort((a, b) => b.demandScore - a.demandScore));
      drawStockRows();
      saleEditor.sync();

      byId("predictionHorizon").dispatchEvent(new Event("change"));
      return changed || 1;
    };
    activeStockMonitor = window.GUNPLA_STOCK_MONITOR.create({
      url: API + "/admin/stock?rewards=1", token: sellerAccount.token,
      canUpdate: () => !document.querySelector('.seller-stock-form[data-dirty="true"], .seller-stock-form[data-saving="true"]')
        && byId("sellerSaleForm")?.dataset.saving !== "true" && !document.querySelector('.seller-offer-sale:disabled[data-request-id]') && !byId("modal").classList.contains("show"),
      onData: applyStock,
      statusElement: byId("sellerStockSync")
    });
    byId("sellerStockRefresh").addEventListener("click", () => activeStockMonitor.checkNow());
    activeStockMonitor.start();

    // Fragment links from other dashboard views arrive before the API-backed sections exist.
    if (initialLoad && location.hash) {
      const section = byId(location.hash.slice(1));
      if (section?.matches('main section[id^="seller"], main article[id^="seller"]')) {
        section.tabIndex = -1;
        section.focus({ preventScroll: true });
        section.scrollIntoView({ block: "start" });
      }
    }
  }

  function responseMessage(data, fallback) {
    if (typeof data === "string") return data;
    return data?.message || fallback;
  }

  function renderSellerPage() {
    if (currentRole() !== "seller" && params.get("registration") === "pending") {
      const pending = JSON.parse(sessionStorage.getItem(pendingSellerKey)) || {};
      shell(`
        <section class="auth-card access-card">
          <div><h1>Verify your seller email</h1><p>Use the link in your email, then sign in to start managing your store.</p>
            <div class="access-actions"><a class="primary-btn" href="login.html">Sign in</a></div>
          </div>
          ${verificationForm()}
        </section>`);
      bindVerificationRecovery()(pending.email, "", Math.ceil((pending.resendAt - Date.now()) / 1000));
      return;
    }

    if (!requirePageAccess(["seller"])) return;
    if (sellerView === "products") {
      byId("catalogStyles").media = "all";
      window.GUNPLA_CATALOG(app, { seller: true, signOut });
    } else if (sellerView === "events") {
      shell('<div id="eventManager"></div>');
      window.GUNPLA_EVENT_MANAGER.mountSeller({ container: byId("eventManager"), api: API, account: currentAccount() });
    } else if (sellerView === "stores") {
      shell(`${titleBlock("Seller dashboard", "Store listings", "Manage your listings and map pins.")}<div id="storeDirectory"></div>`);
      window.GUNPLA_STORES.mount({ container: byId("storeDirectory"), api: API, getAccount: currentAccount, ownListings: true });
    } else {
      renderSeller("", true);
    }
  }

  function verificationForm() {
    return `
  <section class="verification-recovery" id="verificationRecovery" hidden aria-labelledby="verificationTitle">
    <h2 id="verificationTitle">Verify your email</h2>
    <p>Check your inbox and spam folder for your verification link. If delivery failed or the link expired, request another email here.</p>
    <form class="auth-form" id="resendVerificationForm"><label>Email<input required type="email" id="verificationEmail" autocomplete="email" placeholder="builder@email.com"></label><button class="ghost-btn" type="submit" id="resendVerificationBtn">Resend verification email</button></form>
    <p id="verificationStatus" role="status" aria-live="polite"></p>
  </section>`;
  }

  function bindVerificationRecovery() {
    let retryAvailableAt = 0;
    let cooldownTimer;
    const recoveryForm = byId("resendVerificationForm");
    const updateResend = () => {
      if (!recoveryForm.isConnected) { clearInterval(cooldownTimer); return; }
      const remaining = Math.max(0, Math.ceil((retryAvailableAt - Date.now()) / 1000));
      const button = byId("resendVerificationBtn");
      button.disabled = remaining > 0;
      button.textContent = remaining ? `Resend available in ${remaining}s` : "Resend verification email";
      if (!remaining) { clearInterval(cooldownTimer); cooldownTimer = null; }
    };
    const showVerification = (email, message, retryAfterSeconds = 0) => {
      byId("verificationRecovery").hidden = false;
      byId("verificationEmail").value = email || "";
      byId("verificationStatus").textContent = message;
      retryAvailableAt = Date.now() + Math.max(0, Number(retryAfterSeconds) || 0) * 1000;
      clearInterval(cooldownTimer);
      updateResend();
      if (retryAvailableAt > Date.now()) cooldownTimer = setInterval(updateResend, 1000);
    };
    byId("resendVerificationForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = byId("resendVerificationBtn");
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = "Sending…";
      byId("verificationStatus").textContent = "Requesting a verification email…";
      const email = byId("verificationEmail").value.trim();
      try {
        const response = await fetch(`${API}/auth/resend-verification`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }), signal: AbortSignal.timeout(20000)
        });
        const data = await response.json().catch(() => ({}));
        if (!form.isConnected) return;
        showVerification(email, responseMessage(data, response.ok ? "If this account needs verification, a new email has been sent." : "Unable to send verification email. Try again."), data.retryAfterSeconds ?? (response.ok ? 60 : 0));
      } catch {
        if (form.isConnected) showVerification(email, "Unable to contact the server. You can retry sending the verification email.");
      }
    });

    return showVerification;
  }

  function renderAuth() {
    const activeAccount = currentAccount();
    const passwordField = (id, register) => `
      <div class="password-field">
        <label for="${id}">Password</label>
        <div>
          <input id="${id}" required type="password" ${register ? 'minlength="8" maxlength="72" autocomplete="new-password" placeholder="At least 8 characters" aria-describedby="passwordHint"' : 'autocomplete="current-password" placeholder="Password"'}>
          <button type="button" class="password-toggle" aria-controls="${id}" aria-label="Show password">${icon("eye")}</button>
        </div>
      </div>`;

    shell(`
      <section class="auth-card auth-rbac">
        <div class="auth-copy on-dark">
          <h1>Welcome to Gunpla Hub</h1>
          ${activeAccount ? `<div class="role-summary"><span class="pill green">${roleLabels[currentRole()]}</span>
            <small>${escapeHtml(activeAccount.email)}</small></div>` : '<p id="accessHint">Sign in to reserve kits, earn store points or manage your shop.</p>'}
          <div class="auth-actions">
            ${activeAccount ? `<a class="ghost-btn" href="${roleHome(currentRole())}">Return to ${currentRole() === "admin" ? "dashboard" : "my hub"}</a><button class="ghost-btn" id="authLogout" type="button">Logout</button>`
              : `<a class="ghost-btn" id="guestAccess" href="index.html">Continue as Guest ${icon("arrow")}</a>`}
          </div>
        </div>

        <div class="auth-forms">
          <div class="auth-tabs" role="group" aria-label="Account access mode">
            <button class="auth-tab active" type="button" data-auth-tab="login" aria-pressed="true" aria-controls="loginForm">Login</button>
            <button class="auth-tab" type="button" data-auth-tab="register" aria-pressed="false" aria-controls="registerForm">Create account</button>
          </div>

          <form class="auth-form" id="loginForm">
            <label>Email<input required type="email" id="loginEmail" autocomplete="email" placeholder="builder@email.com"></label>
            ${passwordField("loginPassword", false)}
            <button class="primary-btn" type="submit">Login</button>
          </form>

          <form class="auth-form hidden" id="registerForm">
            <label>Account type
              <select id="registerRole" required>
                <option value="buyer">Buyer</option>
                <option value="seller">Seller</option>
              </select>
            </label>
            <label>Username<input required type="text" id="registerUsername" autocomplete="username" placeholder="Gunpla builder"></label>
            <label>Email<input required type="email" id="registerEmail" autocomplete="email" placeholder="builder@email.com"></label>
            ${passwordField("registerPassword", true)}
            <small id="passwordHint">Use at least 8 characters. Passwords may contain up to 72 UTF-8 bytes.</small>
            <div class="seller-register-fields hidden" id="sellerRegisterFields">
              <label>Store name<input type="text" id="registerStoreName" placeholder="Baguio Hobby Garage"></label>
              <label>Store location<input type="text" id="registerStoreLocation" placeholder="Session Road, Baguio City"></label>
            </div>
            <button class="primary-btn" type="submit">Create account</button>
          </form>
          <p class="auth-status" id="authStatus" role="status" aria-live="polite"></p>
          ${verificationForm()}
        </div>
      </section>
    `);

    byId("authLogout")?.addEventListener("click", signOut);
    byId("guestAccess")?.addEventListener("click", () => {
      clearBuyerState();
      session.clear();
    });

    const authStatus = byId("authStatus");
    if (params.get("verified") === "true") authStatus.textContent = "Email verified. You can now log in.";
    const showVerification = bindVerificationRecovery();
    const updateAccessHint = () => {
      const hint = byId("accessHint");
      if (!hint) return;
      hint.textContent = !byId("loginForm").classList.contains("hidden")
        ? "Sign in to reserve kits, earn store points or manage your shop."
        : byId("registerRole").value === "seller"
          ? "A seller account opens a dedicated dashboard for inventory, pickups, rewards and events."
          : "A buyer account lets you reserve kits, join events and earn points at each store.";
    };
    const syncSellerRegisterFields = () => {
      const isSeller = byId("registerRole")?.value === "seller";
      updateAccessHint();
      const sellerFields = byId("sellerRegisterFields");
      const storeName = byId("registerStoreName");
      const storeLocation = byId("registerStoreLocation");

      sellerFields?.classList.toggle("hidden", !isSeller);
      [storeName, storeLocation].forEach((input) => {
        if (!input) return;
        input.required = isSeller;
        if (!isSeller) input.value = "";
      });
    };

    document.querySelectorAll(".password-toggle").forEach(button => {
      button.addEventListener("click", () => {
        const field = byId(button.getAttribute("aria-controls"));
        const reveal = field.type === "password";
        field.type = reveal ? "text" : "password";
        button.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
        button.innerHTML = icon(reveal ? "eyeOff" : "eye");
      });
    });
    byId("registerRole")?.addEventListener("change", syncSellerRegisterFields);
    syncSellerRegisterFields();

    document.querySelectorAll(".auth-tab").forEach((button) => {
      button.addEventListener("click", () => {
        const activeTab = button.dataset.authTab;

        document.querySelectorAll(".auth-tab").forEach((item) => {
          const active = item.dataset.authTab === activeTab;
          item.classList.toggle("active", active);
          item.setAttribute("aria-pressed", String(active));
        });

        byId("loginForm").classList.toggle("hidden", activeTab !== "login");
        byId("registerForm").classList.toggle("hidden", activeTab !== "register");
        document.querySelectorAll('.password-toggle[aria-label="Hide password"]').forEach(toggle => toggle.click());
        updateAccessHint();
      });
    });

    if (!activeAccount && params.get("register") === "seller" && !params.has("verified")) {
      byId("registerRole").value = "seller";
      syncSellerRegisterFields();
      document.querySelector('[data-auth-tab="register"]').click();
    }

    byId("loginForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = form.querySelector("button[type=submit]");
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = "Logging in…";
      authStatus.textContent = "Signing in…";
      const payload = {
        email: byId("loginEmail").value.trim(),
        password: byId("loginPassword").value
      };

      try {
        const response = await fetch(`${API}/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload), signal: AbortSignal.timeout(20000)
        });

        const data = await response.json().catch(() => ({}));
        if (!form.isConnected) return;

        if (!response.ok) {
          authStatus.textContent = responseMessage(data, "Invalid credentials. Check your email and password.");
          if (data.verificationRequired || data.code === "VERIFICATION_REQUIRED") showVerification(data.email || payload.email, "Verify your email before logging in. You can request another verification email here.", data.retryAfterSeconds);
          return;
        }

        clearBuyerState();
        const account = session.save(data);
        if (account.role === "seller") {
          sessionStorage.removeItem(pendingSellerKey);
          session.enforceRoute();
          return;
        }
        renderAuth();
        const admin = account.role === "admin";
        const kit = !admin && params.get("kit");
        const eventReturn = !admin && params.get("from") === "events";
        const destination = kit ? `discover.html?kit=${encodeURIComponent(kit)}` : eventReturn ? "events.html" : roleHome(account.role);
        const label = kit ? "Return to kit" : eventReturn ? "Return to events" : admin ? "Open admin dashboard" : "Open my hub";
        openModal(`<h2>${roleLabels[account.role]} login successful</h2>
          <p>${admin ? "Review community submissions and manage inventory across stores." : "View your pickups, store points and rewards in your buyer hub."}</p>
          <a class="primary-btn" href="${destination}">${label} ${icon("arrow")}</a>`);
      } catch (error) {
        if (form.isConnected) authStatus.textContent = error.message === "The server returned an invalid session. Please sign in again." ? error.message : "Unable to contact the authentication server. Check your connection and try again.";
      } finally { button.disabled = false; button.textContent = "Login"; }
    });

    byId("registerForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = form.querySelector("button[type=submit]");
      if (button.disabled) return;

      const payload = {
        role: byId("registerRole").value,
        username: byId("registerUsername").value,
        email: byId("registerEmail").value.trim(),
        password: byId("registerPassword").value
      };
      if (new TextEncoder().encode(payload.password).length > 72) {
        authStatus.textContent = "Password must contain no more than 72 UTF-8 bytes. Use a shorter password.";
        return;
      }
      button.disabled = true;
      button.textContent = "Creating account…";
      authStatus.textContent = "Creating your account and requesting verification email…";

      if (payload.role === "seller") {
        payload.storeName = byId("registerStoreName").value.trim();
        payload.storeLocation = byId("registerStoreLocation").value.trim();
      }

      try {
        const response = await fetch(`${API}/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload), signal: AbortSignal.timeout(20000)
        });

        const data = await response.json().catch(() => ({}));
        if (!form.isConnected) return;

        if (!response.ok) {
          authStatus.textContent = responseMessage(data, "Unable to create account. Check the form and try again.");
          if (data.verificationRequired || ["VERIFICATION_EMAIL_FAILED", "VERIFICATION_REQUIRED"].includes(data.code)) showVerification(data.email || payload.email, data.code === "VERIFICATION_EMAIL_FAILED" ? "Your account is saved, but email delivery failed. Retry sending the verification email below." : "This account is waiting for verification. Request another email below.", data.retryAfterSeconds);
          return;
        }

        if (payload.role === "seller") {
          sessionStorage.setItem(pendingSellerKey, JSON.stringify({
            email: data.email || payload.email,
            resendAt: Date.now() + (data.retryAfterSeconds ?? 60) * 1000
          }));
          location.replace(sellerRegistration);
          return;
        }

        authStatus.textContent = responseMessage(data, "Account created. Check your email to verify it before logging in.");
        showVerification(data.email || payload.email, "Check your inbox and spam folder for your verification link.", data.retryAfterSeconds ?? 60);
        byId("loginEmail").value = payload.email;
        byId("registerPassword").value = "";
      } catch {
        if (form.isConnected) {
          authStatus.textContent = "The registration response could not be received. Check your email for a verification link, or request another email below.";
          showVerification(payload.email, "If your account was created, you can recover verification email delivery here.");
        }
      } finally { button.disabled = false; button.textContent = "Create account"; }
    });
  }

  const pages = {
    home: renderHome,
    discover: renderDiscover,
    guide: renderGuide,
    stores: renderStores,
    events: renderEvents,
    receipts: renderReceipts,
    scan: renderScan,
    points: renderPoints,
    rewards: renderRewards,
    seller: renderSellerPage,
    "video-review": renderVideoReview,
    login: renderAuth
  };

  function safeProductImage(value) {
    if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(value || "")) return value;
    if (/^\.\.\/images\/[\w.-]+\.(png|jpe?g|webp|gif|svg)$/i.test(value || "")) return value;
    try {
      const url = new URL(value);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* Use a placeholder for unsupported photos. */ }
    return "images/product-placeholder.svg";
  }

  function refreshCatalog() {
    const focused = document.activeElement;
    const key = focused.closest?.("[data-product-key]")?.dataset.productKey;
    drawPublicProducts();
    if (key) {
      const card = [...document.querySelectorAll("[data-product-key]")].find(item => item.dataset.productKey === key);
      const target = focused.matches(".reserve-btn, .view-kit, a.ghost-btn") ? ".reserve-btn:enabled, .view-kit, a.ghost-btn" : focused.matches(".product-title") ? ".product-title" : ".product-art";
      (card?.querySelector(target) || card?.querySelector(".product-art") || byId("search"))?.focus({ preventScroll: true });
    }
  }

  // Directory names are optional. A map outage must not block product discovery.
  async function loadCatalogListings(container) {
    try {
      const response = await fetch(API + "/stores", { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!response.ok) return;
      const stores = await response.json();
      if (!container.isConnected || !Array.isArray(stores)) return;
      for (const store of stores) {
        if (!store.ownerId) continue;
        if (!listingsBySeller.has(store.ownerId)) listingsBySeller.set(store.ownerId, []);
        listingsBySeller.get(store.ownerId).push(store);
      }
    } catch { return; }
    if (container.getAttribute("aria-busy") !== "false" || !listingsBySeller.size) return;
    if (byId("modal").open) byId("modal").addEventListener("close", refreshCatalog, { once: true });
    else refreshCatalog();
  }

  function bindPublicStockMonitoring() {
    const refresh = byId("publicStockRefresh");
    activeStockMonitor = window.GUNPLA_STOCK_MONITOR.create({
      url: API + "/products/stock",
      statusElement: byId("publicStockStatus"),
      canUpdate: () => !byId("modal").classList.contains("show"),
      onData: async (snapshot) => {
        // Snapshots omit images and descriptions. Keep the current versions
        // untouched until a full read succeeds, so the next poll can retry.
        const { key, merge } = window.GUNPLA_STOCK_MONITOR;
        const versions = new Map(DATA.products.map(item => [key(item), item.updatedAt]));
        const changes = snapshot.filter(item => !versions.has(key(item)) || versions.get(key(item)) !== item.updatedAt).length;
        let changed;
        if (changes || versions.size !== snapshot.length) {
          const response = await fetch(API + "/products", { cache: "no-store", signal: AbortSignal.timeout(10000) });
          if (!response.ok) throw new Error("Unable to refresh the catalog.");
          const products = await response.json();
          if (!Array.isArray(products)) throw new Error("Invalid catalog");
          if (!refresh.isConnected || byId("modal").open) return 0;
          DATA.products = products;
          changed = Math.max(changes, versions.size - snapshot.length);
        } else changed = merge(DATA.products, snapshot);
        if (changed) refreshCatalog();
        return changed;
      },
      onState: state => { refresh.disabled = state.status === "checking" && document.activeElement !== refresh; }
    });
    refresh.addEventListener("click", () => activeStockMonitor.checkNow());
    activeStockMonitor.start();
  }

  async function loadProducts(container) {
    container.setAttribute("aria-busy", "true");
    container.innerHTML = '<div class="empty" role="status">Loading products…</div>';
    byId("publicStockStatus").parentElement.hidden = true;
    try {
      const response = await fetch(`${API}/products`, { signal: AbortSignal.timeout(15000), cache: "no-store" });
      if (!response.ok) throw new Error("Unable to load products");
      const products = await response.json();
      if (!Array.isArray(products)) throw new Error("Invalid catalog");
      DATA.products = products;
    } catch {
      container.removeAttribute("aria-busy");
      container.innerHTML = `<div class="empty" role="alert">Unable to load products. Check your connection and <button class="ghost-btn" id="retryCatalog">try again</button>.</div>`;
      byId("retryCatalog").addEventListener("click", () => loadProducts(container));
      return;
    }
    if (!container.isConnected) return;
    container.setAttribute("aria-busy", "false");
    drawPublicProducts();
    byId("publicStockStatus").parentElement.hidden = false;
    bindPublicStockMonitoring();
    if (page === "discover" && params.has("kit")) {
      const kit = DATA.products.find(item => (item._id || item.id) === params.get("kit"));
      if (kit) previewKit(kit);
      else openModal("<h2>Listing unavailable</h2><p>This kit is no longer listed. Browse the current catalog for other options.</p>");
      const url = new URL(location.href);
      url.searchParams.delete("kit");
      if (url.protocol !== "file:") history.replaceState(history.state, "", url);
    }
  }

  function startPage() {
    (pages[page] || renderHome)();
    if (["home", "discover"].includes(page)) {
      DATA.products = [];
      const container = byId(page === "home" ? "featuredProducts" : "products");
      loadProducts(container);
      loadCatalogListings(container);
    }
  }

  document.addEventListener("error", (event) => {
    if (event.target.matches?.(".product-art img") && !event.target.src.endsWith("/product-placeholder.svg")) {
      event.target.src = "images/product-placeholder.svg";
    }
  }, true);
  session.ready.then((allowed) => {
    if (!allowed) return;
    clearBuyerState();
    startPage();
  });
})();
