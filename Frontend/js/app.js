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
    return "discover.html";
  }

  function signOut() {
    const seller = currentRole() === "seller";
    clearBuyerState();
    app.replaceChildren();
    session.clear();
    if (seller) window.location.replace("index.html");
    else window.location.href = "login.html";
  }

  function accountChip() {
    const account = currentAccount();

    if (!account) {
      return `<a class="login-chip" href="login.html">Login</a>`;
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

  async function loadBuyerSummary() {
    clearTimeout(pickupTimer);
    buyerSnapshot = null;
    const summary = await buyerClient().summary();
    if (summary.accountId !== currentAccount()?.id) throw new Error("Account changed. Sign in again.");
    buyerSnapshot = summary;
    watchPickups(summary);
    return summary;
  }

  // Check only pending IDs while a buyer is waiting, without downloading receipt history on every poll.
  function watchPickups(summary) {
    const pending = new Set(summary.reservations.filter(row => row.status === "Reserved").map(row => row.id));
    if (!pending.size) return;
    const client = buyerClient();
    const canRefresh = () => !document.hidden && !byId("modal")?.classList.contains("show")
      && !document.activeElement?.matches("input, select, textarea");
    async function check() {
      if (buyerSnapshot !== summary) return;
      if (canRefresh()) {
        try {
          const { ids } = await client.pendingReservations();
          if (buyerSnapshot !== summary) return;
          if (canRefresh() && (ids.length !== pending.size || ids.some(id => !pending.has(id)))) {
            return pages[page]();
          }
        } catch (error) {
          if (error.code === "ACCOUNT_CHANGED" || [401, 403].includes(error.status)) return;
        }
      }
      if (buyerSnapshot === summary) pickupTimer = setTimeout(check, 15000);
    }
    pickupTimer = setTimeout(check, 15000);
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

  function navItem(id, label, href, role = "") {
    const roleAttr = role ? ` role="${role}"` : "";
    const activePage = page === "seller" && ["products", "stores", "events"].includes(sellerView) ? `seller-${sellerView}` : page;
    return `<a class="${activePage === id ? "active" : ""}" href="${href}"${roleAttr}>${label}</a>`;
  }

  function navMenu(id, label, items) {
    const active = items.some((item) => page === item.id);
    const menuItems = items.map((item) => navItem(item.id, item.label, item.href, "menuitem")).join("");

    return `
      <div class="nav-menu ${active ? "active" : ""}" data-nav-menu="${id}">
        <button class="nav-menu-trigger ${active ? "active" : ""}" type="button" aria-expanded="false">
          ${label}
        </button>
        <div class="nav-dropdown" role="menu" aria-label="${label} menu">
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
        navMenu("seller-analytics", "Analytics", [
          { id: "seller-predictions", label: "Predictions", href: `${sellerHome}#sellerPredictions` },
          { id: "seller-offers", label: "Offers & Services", href: `${sellerHome}#sellerOffers` },
          { id: "seller-rewards", label: "Store rewards", href: `${sellerHome}#sellerRewards` },
          { id: "seller-stock", label: "Stock Control", href: `${sellerHome}#sellerStock` },
          { id: "seller-insights", label: "Insights", href: `${sellerHome}#sellerInsights` }
        ])
      ].join("");
    }

    const publicLinks = [
      { id: "home", label: "Home", href: "index.html" },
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

    if (role === "buyer") items.push(navMenu("buyer", "Buyer", buyerLinks));
    if (role === "admin") {
      items.push(navItem("admin", "Admin dashboard", "admin-dashboard.html"));
      items.push(navItem("video-review", "Video review", "video-review.html"));
    }

    return items.join("");
  }

  function shell(content) {
    stopPickupQr();
    modalRevision += 1;
    stopScanner();
    activeStockMonitor?.stop();
    activeStockMonitor = null;
    const isSeller = currentRole() === "seller";
    app.innerHTML = `
      <header class="topbar">
        <div class="nav-wrap">
          <a class="brand" href="${isSeller ? sellerHome : "index.html"}"><b><span>GUNPLA</span> HUB</b><small>${isSeller ? "Seller dashboard" : "Baguio builders network"}</small></a>
          <button class="menu-btn" id="menuBtn" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="navLinks">☰</button>
          <nav class="nav-links" id="navLinks" aria-label="Main navigation">
            ${visibleNavItems()}
          </nav>
          ${accountChip()}
        </div>
      </header>
      <main id="mainContent" class="container">${content}</main>
      <div class="modal" id="modal" aria-hidden="true"><div class="modal-card"><button class="modal-close" id="modalClose">×</button><div id="modalBody"></div></div></div>
    `;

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
    });

    if (!navOutsideCloseBound) {
      document.addEventListener("click", (event) => {
        closeNavMenus();
        if (!event.target.closest(".nav-wrap")) setMobileMenu(false);
      });
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          closeNavMenus();
          if (byId("navLinks")?.classList.contains("open")) {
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
    byId("modal")?.addEventListener("click", (event) => {
      if (event.target.id === "modal") closeModal();
    });
  }

  function setMobileMenu(open) {
    byId("navLinks")?.classList.toggle("open", open);
    byId("menuBtn")?.setAttribute("aria-expanded", String(open));
    byId("menuBtn")?.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    if (!open) closeNavMenus();
  }

  function openModal(html) {
    stopPickupQr();
    modalRevision += 1;
    byId("modalBody").innerHTML = html;
    byId("modal").classList.add("show");
    byId("modal").setAttribute("aria-hidden", "false");
    return modalRevision;
  }

  function closeModal() {
    stopPickupQr();
    modalRevision += 1;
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
      ? `<a class="primary-btn" href="login.html">Login or create account</a>`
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

  function productCard(product) {
    const store = DATA.stores.find((item) => item.id === product.storeId);
    const stock = getProductStock(product);
    const status = getProductStatus(product);

    return `
      <article class="product-card" data-product-key="${escapeHtml(product._id || product.id)}">
        <div class="product-art">
          <img src="${escapeHtml(safeProductImage(product.image))}" alt="${escapeHtml(product.name)}">
        </div>

        <div class="product-body">
          <div class="card-row">
            <span class="pill ${statusClass(status)}">${escapeHtml(status)}</span>
            <span class="pill">${escapeHtml(product.grade)}</span>
          </div>

          <h3>${escapeHtml(product.name)}</h3>
          <p>${escapeHtml(product.description || "")}</p>

          <div class="card-row">
            <strong>${money(product.price)}</strong>
            <small>${store?.name || "Local store"} · ${stock} left</small>
          </div>

          <button class="primary-btn reserve-btn" data-id="${escapeHtml(product.id)}" ${status === "Out of Stock" ? "disabled" : ""}>
            ${status === "Pre-order" ? "Pre-order Kit" : "Reserve Kit"}
          </button>
        </div>
      </article>
    `;
  }

  async function reserveProduct(product, button) {
    if (!requireActionAccess(["buyer"], "reserve kits")) return;
    button.disabled = true;
    const requestKey = `${currentAccount().id}:${product._id || product.id}`;
    if (!reservationRequests.has(requestKey)) reservationRequests.set(requestKey, window.GUNPLA_BUYER.requestId());
    try {
      const result = await buyerClient().reserve(product._id || product.id, reservationRequests.get(requestKey));
      reservationRequests.delete(requestKey);
      openModal(`<h2>Reservation created</h2><p>${escapeHtml(result.reservation?.name || product.name)} is reserved for pickup. Once the store confirms payment and pickup, your receipt and loyalty points will appear automatically.</p><a class="primary-btn" href="receipts.html">View reservations</a>`);
      activeStockMonitor?.refresh();
    } catch (error) {
      if (error.status && error.status < 500) reservationRequests.delete(requestKey);
      if (error.code !== "ACCOUNT_CHANGED") openModal(`<h2>Unable to reserve kit</h2><p>${escapeHtml(error.message)}</p>`);
    } finally { if (button.isConnected) button.disabled = false; }
  }

  async function recordSellerSale(item) {
    const sale = await window.GUNPLA_SALES.record(API, currentAccount().token, {
      requestId: item.requestId, type: "offer", name: item.name, category: item.category,
      offerId: item.id, quantity: 1, unitPrice: Number(item.price),
      date: window.GUNPLA_SALES.today(), deductStock: false
    });
    setSellerOffers(getSellerOffers().map((offer) => {
      if (offer.id !== item.id) return offer;
      const stock = Math.max(0, Number(offer.stock || 0) - 1);
      return { ...offer, stock, status: stock <= 0 ? (offer.category === "Service" ? "Fully Booked" : "Out of Stock") : offer.status };
    }));
    await renderSeller("Sale " + sale.id + " recorded. Sales analytics have been refreshed.");
  }

  function bindReserveButtons() {
    document.querySelectorAll(".reserve-btn").forEach((button) => {
      button.addEventListener("click", () => {
        const product = DATA.products.find((item) => item.id === button.dataset.id);
        if (product) reserveProduct(product, button);
      });
    });
  }

  function renderHome() {
    shell(`
      <section class="hero">
        <div>
          <p class="kicker">Local hobby commerce platform</p>
          <h1>Discover. Build. Claim rewards.</h1>
          <p class="hero-text">Find kits at local stores in Baguio, check live stock, and earn loyalty points automatically when you pick up your order.</p>
          <div class="hero-actions"><a class="primary-btn" href="discover.html">Browse kits</a><a class="ghost-btn" href="beginner-guide.html">Beginner guide</a><a class="ghost-btn" href="seller-dashboard.html">View seller dashboard</a></div>
        </div>
      </section>
      <section class="feature-grid">
        <article><span>01</span>      <h3>Less searching</h3><p>One organized catalog replaces scattered social media posts.</p></article>
        <article><span>02</span>      <h3>Less waste</h3><p>Store analytics help avoid overstocking and missed demand.</p></article>
        <article><span>03</span>      <h3>Store points</h3><p>Earn 1 point per ₱10 on pickup. Redeem points at the same store.</p></article>
      </section>
      <section class="section-head"><div><p class="kicker">Featured kits</p><h2>Built for beginners and collectors</h2></div><a class="ghost-btn" href="discover.html">See all</a></section>
      <section class="product-grid" id="featuredProducts">${DATA.products.slice(0, 3).map(productCard).join("") || `<div class="empty">No kits listed yet.</div>`}</section>
      <div class="stock-monitor-bar"><p id="publicStockStatus" role="status">Checking stock availability…</p><button type="button" id="publicStockRefresh" class="ghost-btn">Check stock now</button></div>
    `);
    drawPublicProducts = () => {
      byId("featuredProducts").innerHTML = DATA.products.slice(0, 3).map(productCard).join("") || '<div class="empty">No kits listed yet.</div>';
      bindReserveButtons();
    };
    bindReserveButtons();
  }

  function renderDiscover() {
    shell(`
      ${titleBlock("Product discovery", "Find the right kit faster", "Search by name, grade, skill level, availability, or local store.")}
      <section class="toolbar"><input id="search" placeholder="Search kits"><select id="grade"><option value="all">All grades</option><option>EG</option><option>HG</option><option>RG</option><option>MG</option><option>PG</option><option>SD</option><option>RE/100</option><option>Other</option></select><select id="skill"><option value="all">All skill levels</option><option>Beginner</option><option>Intermediate</option><option>Advanced</option></select></section>
      <section class="product-grid" id="products"></section>
      <div class="stock-monitor-bar"><p id="publicStockStatus" role="status">Checking stock availability…</p><button type="button" id="publicStockRefresh" class="ghost-btn">Check stock now</button></div>
    `);

    const draw = () => {
      const search = byId("search").value.toLowerCase();
      const grade = byId("grade").value;
      const skill = byId("skill").value;
      const products = DATA.products.filter((product) => {
        const text = `${product.name} ${product.grade} ${product.skill} ${product.status}`.toLowerCase();
        return text.includes(search) && (grade === "all" || product.grade === grade) && (skill === "all" || product.skill === skill);
      });
      byId("products").innerHTML = products.map(productCard).join("") || `<div class="empty">No kits found.</div>`;
      bindReserveButtons();
    };

    ["search", "grade", "skill"].forEach((id) => byId(id).addEventListener("input", draw));
    drawPublicProducts = draw;
    draw();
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
          <p>Learn the difference between EG, HG, RG, MG, and other Gunpla grades, then follow a simple build flow that helps beginners avoid broken parts, stress marks, and wasted money.</p>
          <div class="hero-actions">
            <a class="primary-btn" href="#gradeGuide">Compare grades</a>
            <a class="ghost-btn" href="#buildFlow">Build steps</a>
            <a class="ghost-btn" href="#buildVideos">Build videos</a>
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
      ${titleBlock("Store directory", "Your local hobby stores", "Find hobby stores and get directions for your next visit.")}
      <div id="storeDirectory"></div>
    `);
    window.GUNPLA_STORES.mount({ container: byId("storeDirectory"), api: API, getAccount: currentAccount });
  }

  function renderEvents() {
    shell(`${titleBlock("Community events", "Build nights, workshops, and showcases", "Explore event schedules, venues, activities, and registration details.")}<section id="events" aria-label="Browse community events"></section>`);
    window.GUNPLA_EVENTS.load({ container: byId("events"), api: API, account: currentAccount(),
      requireRsvpAccess: () => requireActionAccess(["buyer", "seller"], "RSVP to an event") });
  }

  async function renderReceipts() {
    if (!requirePageAccess(["buyer"])) return;
    const previousSearch = byId("receiptSearch")?.value || "";
    const previousFilter = byId("receiptFilter")?.value || "all";
    shell(`${titleBlock("Your purchases", "Reservations and digital receipts", "Earn 1 point per ₱10 automatically when the store confirms payment and pickup.")}<div id="buyerLoading" class="empty" role="status">Loading your purchases…</div>`);
    let summary;
    try { summary = await loadBuyerSummary(); }
    catch (error) { showBuyerLoadError(error, renderReceipts); return; }
    const needsScan = summary.receipts.some(receipt => !receipt.claimed);
    byId("buyerLoading").outerHTML = `
      <div class="receipt-balance"><p role="status">Total across separate store wallets <strong>${summary.balance.toLocaleString()} pts</strong></p>
        <a class="ghost-btn" href="points.html">View store wallets</a></div>
      <section class="buyer-reservations" aria-labelledby="reservationsTitle"><h2 id="reservationsTitle">Your reservations</h2><div class="receipt-list">${summary.reservations.map((item) => `<article class="receipt-card reservation-card"><div><span class="pill">${escapeHtml(item.status)}</span><h3>${escapeHtml(item.name)}</h3><p>${escapeHtml(item.store)} · ${money(item.amount)} · ${item.quantity} item(s)</p><small>${escapeHtml(item.id)} · ${new Date(item.createdAt).toLocaleDateString()}</small></div>${item.status === "Reserved" ? `<button class="ghost-btn cancel-reservation" data-id="${escapeHtml(item.id)}" type="button">Cancel reservation</button>` : ""}</article>`).join("") || `<div class="empty">No reservations yet. <a href="discover.html">Discover kits</a></div>`}</div></section>
      <h2>Completed purchase receipts</h2>
      <section class="toolbar receipt-toolbar"><input id="receiptSearch" aria-label="Search receipts" placeholder="Search receipt or store">
        ${needsScan ? '<select id="receiptFilter" aria-label="Filter receipts"><option value="all">All receipts</option><option value="ready">Older receipts to scan</option><option value="claimed">Processed</option></select>' : ""}
        <button class="ghost-btn" id="refreshReceipts" type="button">Refresh receipts</button></section>
      <section class="receipt-list" id="receipts"></section>`;

    byId("receiptSearch").value = previousSearch;
    if (needsScan) byId("receiptFilter").value = previousFilter;
    const draw = () => {
      const query = byId("receiptSearch").value.toLowerCase();
      const filter = byId("receiptFilter")?.value || "all";
      const items = getReceipts().filter((receipt) => {
        const status = receipt.claimed ? "claimed" : "ready";
        return `${receipt.id} ${receipt.store} ${receipt.items}`.toLowerCase().includes(query) && (filter === "all" || filter === status);
      });
      byId("receipts").innerHTML = items.map((receipt) => {
        const credit = receipt.needsReview ? "Points need review" : receipt.points ? `+${receipt.points.toLocaleString()} pts credited` : "0 pts earned";
        return `<article class="receipt-card">
          <div class="receipt-icon" aria-hidden="true">${receipt.claimed ? "✓" : "QR"}</div>
          <div><span class="pill green">${receipt.claimed ? credit : "Scan to claim points"}</span>
            <h3>${escapeHtml(receipt.items)}</h3>
            <p>${storeLabel(receipt)} · ${money(receipt.amount)}</p>
            <small>${escapeHtml(receipt.date)} · ${escapeHtml(receipt.id)}</small>
          </div>
          <button class="primary-btn view-receipt" type="button" data-id="${escapeHtml(receipt.id)}">${receipt.claimed ? "View receipt" : "View QR"}</button>
        </article>`;
      }).join("") || `<div class="empty">No receipts found.</div>`;
      document.querySelectorAll(".view-receipt").forEach((button) => button.addEventListener("click", () => showReceipt(button.dataset.id)));
    };

    document.querySelectorAll(".cancel-reservation").forEach((button) => button.addEventListener("click", () => {
      openModal(`<h2>Cancel reservation?</h2><p>The reserved unit will be returned to the store's available stock.</p><button class="primary-btn" type="button" id="confirmCancelReservation">Cancel reservation</button>`);
      byId("confirmCancelReservation").addEventListener("click", async (event) => {
        event.target.disabled = true;
        try { await buyerClient().updateReservation(button.dataset.id, "Cancelled"); await renderReceipts(); }
        catch (error) { if (error.code !== "ACCOUNT_CHANGED") openModal(`<h2>Unable to cancel</h2><p>${escapeHtml(error.message)}</p>`); }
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
    target.innerHTML = `<p role="alert">${escapeHtml(error.message || "Unable to load your account.")}</p><button type="button" id="retryBuyer" class="primary-btn">Try again</button>`;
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

    shell(`${titleBlock("Older receipts", "Claim uncredited points", "Scan an older receipt or upload its saved QR image. New pickups earn points automatically.")}
      <section class="info-card dark scan-panel" aria-label="Receipt scanner">
        <div class="scan-actions"><button class="ghost-btn" id="cameraStart" type="button">Start camera</button><button class="ghost-btn" id="cameraStop" type="button" hidden>Stop camera</button></div>
        <div class="scanner" id="cameraPreview" hidden><video id="scanVideo" playsinline muted aria-label="Receipt QR camera preview"></video></div>
        <label for="scanFile">Upload QR image<input id="scanFile" type="file" accept="image/*"></label>
        <div><p id="scanStatus" role="status"></p>
          <div class="scan-actions"><button class="primary-btn" id="scanBtn" type="button" disabled>Claim receipt points</button><a class="ghost-btn" id="scanPoints" href="points.html" hidden>View points</a></div></div>
        <a href="receipts.html">Find your receipt QR</a>
      </section>`);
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
        status.textContent = "Receipt QR read. Select Claim receipt points.";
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
      status.textContent = "Validating your receipt…";
      try {
        const result = await buyerClient().claim(scannedToken);
        if (!active()) return;
        clearScan();
        const message = result.alreadyClaimed ? "This receipt was already claimed." : `${result.transaction.points} points added.`;
        status.textContent = `${message} Your balance at ${result.receipt.store} is ${result.balance} points.`;
        pointsLink.href = `points.html?store=${encodeURIComponent(result.receipt.storeId)}`;
        pointsLink.hidden = false;
      } catch (error) {
        if (active()) {
          if ([400, 404, 409].includes(error.status)) clearScan();
          status.textContent = error.message;
        }
      } finally {
        if (active()) {
          start.disabled = false;
          fileInput.disabled = false;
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

  async function renderPoints() {
    if (!requirePageAccess(["buyer"])) return;
    shell(`${titleBlock("Loyalty points", "Your store wallets", "Earn 1 point per ₱10 when the store confirms pickup. Spend points only at the store where you earned them.")}<div id="buyerLoading" class="empty" role="status">Loading your points…</div>`);
    let summary;
    try { summary = await loadBuyerSummary(); }
    catch (error) { showBuyerLoadError(error, renderPoints); return; }
    const selected = summary.wallets.find(wallet => wallet.storeId === params.get("store"));
    const wallets = selected ? [selected] : summary.wallets;
    const activity = [
      ...getTransactions().map(item => ({ ...item, label: `+${item.points} pts`, description: item.receiptId })),
      ...getRedemptions().map(item => ({ ...item, label: `−${item.cost} pts`, description: item.title }))
    ].filter(item => !selected || item.storeId === selected.storeId).sort((a, b) => new Date(b.date) - new Date(a.date));
    byId("buyerLoading").outerHTML = `
      ${reviewNotice(summary)}
      ${summary.legacyReviewBalance == null && summary.redemptions.some(item => !item.storeId) ? "<p>Redemptions from the earlier combined wallet count against your oldest earnings first.</p>" : ""}
      ${selected ? '<a class="ghost-btn" href="points.html">All store wallets</a>' : ""}
      <section class="store-wallets" aria-label="Store balances">
        ${wallets.map(wallet => `<article class="wallet" data-store-id="${escapeHtml(wallet.storeId)}">
          <h3>${storeLabel(wallet)}</h3>
          <h2>${wallet.balance.toLocaleString()} pts</h2>
          <div class="wallet-tier">
            ${wallet.balance >= 1000 ? "Gold Builder" : wallet.balance >= 500 ? "Silver Builder" : "Starter Builder"}
            <progress aria-label="Progress toward Gold Builder at this store" max="1000" value="${Math.min(1000, wallet.balance)}"></progress>
          </div>
          <p>${wallet.lifetimeEarned.toLocaleString()} earned · ${wallet.lifetimeSpent.toLocaleString()} spent</p>
          <a class="primary-btn" href="rewards.html?store=${encodeURIComponent(wallet.storeId)}">View store rewards</a>
        </article>`).join("") || `<article class="wallet"><h2>0 pts</h2><p>Your first completed pickup will start a store wallet.</p><a class="ghost-btn" href="discover.html">Discover kits</a></article>`}
      </section>
      <h2>Point activity</h2>
      <section class="history-list" aria-label="Point activity">${activity.map(item => `
        <article><b>${escapeHtml(item.label)}</b><span>${storeLabel(item)}</span>
          <small>${escapeHtml(item.description)} · ${new Date(item.date).toLocaleDateString()}</small></article>`).join("") || '<div class="empty">No point activity yet.</div>'}</section>`;
  }

  function rewardCard(reward, balance) {
    const needed = reward.cost - balance;
    const soldOut = reward.stock === 0;
    return `<article class="info-card">
      <span class="pill yellow">${reward.cost} pts</span><h3>${escapeHtml(reward.title)}</h3>
      <p>${escapeHtml(reward.description)}</p>
      ${reward.stock == null ? "" : `<b class="reward-remaining">${soldOut ? "Sold out" : `${reward.stock.toLocaleString()} left`}</b>`}
      <small>${soldOut ? "Check again after the store restocks." : needed > 0 ? `Earn ${needed.toLocaleString()} more points here` : `${(-needed).toLocaleString()} pts left after redemption`}</small>
      <button class="primary-btn redeem-btn" type="button" data-id="${escapeHtml(reward.id)}"
        data-store-id="${escapeHtml(reward.storeId)}" ${soldOut || needed > 0 ? "disabled" : ""}>Redeem</button>
    </article>`;
  }

  function pickupRecord(item) {
    const collected = item.status === "Collected";
    const method = item.fulfillmentMethod === "qr" ? "QR scan" : item.fulfillmentMethod === "manual" ? "Manual code" : "";
    return `<article data-pickup-id="${escapeHtml(item.id)}">
      <b>${escapeHtml(item.title)}</b><span>${storeLabel(item)} · ${escapeHtml(item.status)}</span>
      ${item.description ? `<span>${escapeHtml(item.description)}</span>` : ""}
      <small>#${escapeHtml(item.id.slice(-8).toUpperCase())} · ${item.cost.toLocaleString()} pts · Redeemed ${new Date(item.date).toLocaleDateString()}</small>
      ${collected ? `<small>Collected ${new Date(item.collectedAt).toLocaleString()} ${method ? "· " + method : ""}</small>`
        : item.storeId ? `<button type="button" class="primary-btn show-pickup-qr" data-id="${escapeHtml(item.id)}">Show pickup QR</button>`
        : `<small>Earlier reward · Contact the store with reference ${escapeHtml(item.code)} for manual review.</small>`}
    </article>`;
  }

  function showPickupQr(item, balance) {
    const client = buyerClient();
    const owner = currentAccount();
    const revision = openModal(`<section class="pickup-pass" aria-label="Reward pickup">
      <h2>${balance == null ? "Reward pickup" : "Reward redeemed"}</h2>
      <h3>${escapeHtml(item.title)}</h3><p>${storeLabel(item)}</p>
      <small>Pickup #${escapeHtml(item.id.slice(-8).toUpperCase())}</small>
      <img hidden id="pickupQrImage" alt="Single-use reward QR to show the issuing store">
      <p id="pickupQrStatus" role="status">Preparing your QR…</p>
      <span id="pickupCountdown"></span>
      <button type="button" id="refreshPickupQr" class="ghost-btn" hidden>Refresh QR</button>
      <details><summary>Use a manual code instead</summary><strong>${escapeHtml(item.code)}</strong>
        <p>Keep this code private. The QR and manual code share one pickup.</p></details>
      ${balance == null ? "" : `<p>Remaining store balance: ${balance.toLocaleString()} pts</p>`}
    </section>`);
    const image = byId("pickupQrImage");
    const notice = byId("pickupQrStatus");
    const countdown = byId("pickupCountdown");
    const refresh = byId("refreshPickupQr");
    const active = () => revision === modalRevision && image.isConnected && currentAccount()?.token === owner?.token;
    let deadline = 0, checking = false;

    function collected(record) {
      const saved = getRedemptions().find(row => row.id === item.id);
      if (saved) Object.assign(saved, record);
      const row = Array.from(document.querySelectorAll("[data-pickup-id]")).find(el => el.dataset.pickupId === item.id);
      if (row) row.outerHTML = pickupRecord({ ...item, ...record });
      openModal(`<h2>Pickup confirmed</h2><p>${escapeHtml(item.title)} was collected at ${storeLabel(item)} on ${new Date(record.collectedAt).toLocaleString()}.</p>`);
    }
    async function checkStatus() {
      if (!active() || document.hidden || checking) return;
      checking = true;
      try {
        const status = await client.pickupStatus(item.id);
        if (active() && status.status === "Collected") collected(status);
      } catch (error) {
        if (active() && [401, 403, 404].includes(error.status)) closeModal();
      } finally { checking = false; }
    }
    function tick() {
      if (!active()) { if (revision === modalRevision) closeModal(); return; }
      if (!deadline) return;
      const seconds = Math.ceil((deadline - Date.now()) / 1000);
      if (seconds > 0) {
        countdown.textContent = `QR expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        return;
      }
      deadline = 0;
      image.hidden = true;
      image.removeAttribute("src");
      countdown.textContent = "";
      notice.textContent = "QR expired. Refresh it at no additional point cost.";
      refresh.hidden = false;
    }
    async function load() {
      refresh.hidden = true;
      notice.textContent = "Preparing your QR…";
      const started = Date.now();
      try {
        const qr = await client.rewardQr(item.id);
        if (!active()) return;
        image.src = qr.image;
        image.hidden = false;
        deadline = started + Date.parse(qr.expiresAt) - Date.parse(qr.serverTime);
        notice.textContent = "Show this QR to the seller at pickup. It can be used once.";
        tick();
      } catch (error) {
        if (!active()) return;
        if (error.status === 409) {
          byId("modalBody").querySelector("details").remove();
          notice.textContent = error.message;
          await checkStatus();
          return;
        }
        if ([401, 403, 404].includes(error.status)) { closeModal(); return; }
        notice.textContent = "QR unavailable. Retry or use your manual pickup code.";
        refresh.hidden = false;
      }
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

  async function renderRewards() {
    if (!requirePageAccess(["buyer"])) return;
    shell(`${titleBlock("Rewards", "Redeem points at your store", "Each store chooses its rewards. Points from different stores cannot be combined.")}<div id="buyerLoading" class="empty" role="status">Loading your rewards…</div>`);
    let summary, catalog;
    try { [summary, catalog] = await Promise.all([loadBuyerSummary(), buyerClient().rewards()]); }
    catch (error) { showBuyerLoadError(error, renderRewards); return; }
    const stores = new Map(summary.wallets.map(wallet => [wallet.storeId, { ...wallet, offers: [] }]));
    for (const reward of catalog.rewards) {
      const { store, storeId } = reward;
      if (!stores.has(storeId)) stores.set(storeId, { store, storeId, balance: 0, offers: [] });
      stores.get(storeId).offers.push(reward);
    }
    const selected = stores.get(params.get("store"));
    const visible = selected ? [selected] : [...stores.values()];
    byId("buyerLoading").outerHTML = `
      ${reviewNotice(summary)}
      <a class="ghost-btn" href="${selected ? "rewards.html" : "points.html"}">${selected ? "All store rewards" : "View store wallets"}</a>
      <button class="ghost-btn" type="button" id="refreshRewards">Refresh rewards</button>
      ${visible.map(wallet => `<section class="store-rewards">
        <h2>${storeLabel(wallet)}</h2>
        <p class="buyer-balance">Available here <b>${wallet.balance.toLocaleString()} pts</b></p>
        ${wallet.offers.length ? `<div class="reward-grid">${wallet.offers.map(item => rewardCard(item, wallet.balance)).join("")}</div>` : "<p>This store has no active rewards yet. Your points are saved.</p>"}
      </section>`).join("") || '<div class="empty">No stores are offering rewards yet.</div>'}
      <h2>Your reward pickup records</h2>
      <section class="history-list">${getRedemptions().map(pickupRecord).join("") || '<div class="empty">No rewards redeemed yet.</div>'}</section>`;
    document.querySelectorAll(".show-pickup-qr").forEach(button => button.addEventListener("click", () => {
      const item = getRedemptions().find(row => row.id === button.dataset.id);
      if (item) showPickupQr(item);
    }));
    byId("refreshRewards").addEventListener("click", renderRewards);
    document.querySelectorAll(".redeem-btn").forEach(button => button.addEventListener("click", () => {
      const wallet = stores.get(button.dataset.storeId);
      const reward = wallet.offers.find(item => item.id === button.dataset.id);
      openModal(`<h2>Redeem ${escapeHtml(reward.title)}?</h2><p>Spend ${reward.cost} points at ${storeLabel(reward)}. You'll have ${(wallet.balance - reward.cost).toLocaleString()} points left at this store.</p><button class="primary-btn" id="confirmRedeem" type="button">Confirm redemption</button>`);
      const requestId = window.GUNPLA_BUYER.requestId();
      byId("confirmRedeem").addEventListener("click", async (event) => {
        const confirm = event.target;
        confirm.disabled = true;
        try {
          const result = await buyerClient().redeem(reward.storeId, reward.id, requestId, reward.revision);
          await renderRewards();
          if (result.redemption.collectedAt) {
            openModal("<h2>Reward already collected</h2><p>This pickup code has already been used.</p>");
            return;
          }
          showPickupQr(result.redemption, result.balance);
        } catch (error) {
          if (error.code !== "ACCOUNT_CHANGED") {
            if ([404, 409].includes(error.status)) {
              openModal(`<h2>Reward unavailable</h2><p>${escapeHtml(error.message)}</p><button class="primary-btn" id="reloadRewards">Refresh rewards</button>`);
              byId("reloadRewards").addEventListener("click", renderRewards);
              return;
            }
            let notice = byId("redeemError");
            if (!notice) { notice = document.createElement("p"); notice.id = "redeemError"; notice.setAttribute("role", "alert"); confirm.before(notice); }
            notice.textContent = error.message;
            confirm.disabled = false;
          }
        }
      });
    }));
  }

  function sellerStockRow(product) {
    return `<form class="seller-table-row seller-stock-form" data-id="${escapeHtml(product.id)}" data-current-stock="${product.liveStock}">
      <span><b>${escapeHtml(product.name)}</b><small>${escapeHtml(product.grade)} · ${escapeHtml(product.skill)}</small></span>
      <span><em class="pill ${statusClass(product.liveStatus)}">${escapeHtml(product.liveStatus)}</em></span>
      <span><input name="stock" type="number" min="0" max="1000000" step="1" value="${product.liveStock}" aria-label="${escapeHtml(product.name)} stock"></span>
      <span><b>${product.demandScore}</b><small>score</small></span>
      <span class="seller-row-actions"><button class="ghost-btn seller-view-product" type="button" data-id="${escapeHtml(product.id)}">View</button><button class="ghost-btn" type="button" data-stock-reset hidden>Reset</button><button class="primary-btn" type="submit">Save</button></span>
      <span class="stock-row-error" role="alert" hidden></span>
    </form>`;
  }

  async function renderSeller(notice = "") {
    if (!requirePageAccess(["seller"])) return;

    const sellerAccount = currentAccount();
    let liveProductsList = [];
    let storeOwner;
    let recordedSales = [];
    let revenueSales = [];
    let reservations = [];
    shell(`<div class="empty" role="status">Loading your store dashboard…</div>`);
    
    try {
      const [response, salesResponse, reservationData] = await Promise.all([
        fetch(`${API}/admin/dashboard`, { headers: { Authorization: `Bearer ${sellerAccount.token}` }, cache: "no-store" }),
        fetch(`${API}/sales?days=366`, { headers: { Authorization: `Bearer ${sellerAccount.token}` }, cache: "no-store" }),
        buyerClient().reservations()
      ]);
      if (currentAccount()?.token !== sellerAccount.token) return;
      reservations = reservationData.reservations.map((item) => ({ ...item, date: new Date(item.createdAt).toLocaleDateString(), customer: item.customer || "Buyer" }));
      if (!salesResponse.ok) throw new Error("Unable to load completed sales.");
      revenueSales = (await salesResponse.json()).sales;
      const today = window.GUNPLA_SALES.today();
      const cutoff = new Date(`${today}T00:00:00Z`);
      cutoff.setUTCDate(cutoff.getUTCDate() - 27);
      recordedSales = revenueSales.filter((sale) => sale.date >= cutoff.toISOString().slice(0, 10) && sale.date <= today);
      if (!response.ok) throw new Error("Unable to load your store inventory.");
      const dashboard = await response.json();
      liveProductsList = dashboard.products;
      storeOwner = dashboard.user;
    } catch (error) {
      if (currentAccount()?.token !== sellerAccount.token || error.code === "ACCOUNT_CHANGED") return;
      shell(`<section class="info-card dark"><h2>Unable to load your store inventory</h2><p>Check your connection and sign in again if your session expired.</p><a class="primary-btn" href="${sellerProducts}">Open product catalog</a></section>`);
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
    const lowStockProducts = products.filter((product) => product.liveStock <= 5);
    const activeReservations = reservations.filter((item) => item.status === "Reserved");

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

    const topProduct = demandRows[0];

    const restockEstimate = lowStockProducts.reduce((sum, product) => {
      return sum + Math.max(0, 12 - product.liveStock) * product.price;
    }, 0);

    const stockHealth = Math.max(
      0,
      products.length ? Math.round(((products.length - lowStockProducts.length) / products.length) * 100) : 0
    );

    const gradeDemand = ["EG", "HG", "RG", "MG"].map((grade) => {
      const value =
        receipts.reduce((sum, receipt) => sum + receipt.lineItems.filter((line) => line.grade === grade).reduce((units, line) => units + line.quantity, 0), 0) +
        products.filter((product) => product.grade === grade && product.liveStock <= 5).length;

      return { grade, value };
    });

    const maxGradeDemand = Math.max(1, ...gradeDemand.map((item) => item.value));

    const actionFor = (product) => {
      if (product.liveStock === 0) return "Move to pre-order or restock now";
      if (product.liveStock <= 3) return "Urgent restock needed";
      if (product.liveStock <= 5) return "Monitor and prepare reorder";
      if (product.soldCount === 0 && product.liveStock >= 12) return "Promote or bundle with tools";
      return "Stock level is healthy";
    };

    shell(`
      ${titleBlock(
        "Seller analytics",
        "Data analytics for sales and inventory",
        "Track sales, see where demand is heading, and plan your next restock."
      )}

      <section class="seller-command">
        <div>
          <p class="kicker">Store overview</p>
          <h2>Your next restock, backed by data</h2>
          <p>
            Monitor sales performance, explore product demand, and look ahead with sales and stock predictions.
            Completed sales and inventory are saved to your store. Record a sale below to include it in analytics and predictions.
          </p>
        </div>

        <div class="seller-actions">
          <a class="primary-btn" href="${sellerProducts}">Add & edit products</a>
          <a class="ghost-btn" href="#sellerPredictions">View predictions</a>
          <a class="primary-btn" href="#sellerSales">Record completed sale</a>
          <a class="ghost-btn" href="#sellerRewards">Store rewards</a>
        </div>
      </section>

      <p id="sellerSavedNotice" role="status">${typeof notice === "string" ? escapeHtml(notice) : ""}</p>
      <section class="metric-grid seller-metric-grid">
        <article>
          <span>Sales · last 28 days</span>
          <b>${money(sales)}</b>
          <small>${receipts.length} digital receipts</small>
        </article>

        <article>
          <span>Active reservations</span>
          <b>${activeReservations.length}</b>
          <small>Reservation and pre-order queue</small>
        </article>

        <article>
          <span>Stock health</span>
          <b id="sellerStockHealth">${stockHealth}%</b>
          <small id="sellerLowStockCount">${lowStockProducts.length} low-stock kits</small>
        </article>

        <article>
          <span>Completed pickups</span>
          <b>${reservations.filter((item) => item.status === "Completed").length}</b>
          <small>Server-confirmed purchases with buyer receipts</small>
        </article>

        <article>
          <span>Top demand signal</span>
          <b id="sellerTopDemandGrade">${topProduct?.grade || "--"}</b>
          <small id="sellerTopDemandName">${escapeHtml(topProduct?.name || "No product data yet")}</small>
        </article>

        <article>
          <span>Restock budget signal</span>
          <b id="sellerRestockEstimate">${money(restockEstimate)}</b>
          <small>Estimated value to refill low stock to 12 units</small>
        </article>

        <article>
          <span>Tools and services</span>
          <b>${money(offerSales)}</b>
          <small>${sellerOfferReceipts.length} add-on receipts</small>
        </article>

        <article>
          <span>Service revenue</span>
          <b>${money(serviceSales)}</b>
          <small>${sellerOffers.filter((offer) => offer.category === "Service").length} service listings</small>
        </article>

        <article>
          <span>Add-on stock risk</span>
          <b>${lowStockOffers.length}</b>
          <small>Tools or supplies at 3 units or less</small>
        </article>
      </section>

      <section class="seller-sales-panel" id="sellerSales" aria-labelledby="sellerSalesTitle"></section>

      <section class="seller-predictions" id="sellerPredictions" aria-labelledby="sellerPredictionsTitle"></section>

      <section class="seller-sales-panel" id="sellerRewards" aria-labelledby="sellerRewardsTitle">
        <h2 id="sellerRewardsTitle">Store rewards</h2>
        <p>Buyer wallet label: <strong>${storeLabel({ storeId: storeOwner.id, store: storeOwner.storeName || `${storeOwner.username}'s store` })}</strong></p>
        <p>Set your own point costs and choose how to track stock. Pausing or archiving a reward keeps existing pickup codes valid.</p>
        <div id="sellerRewardPickup"></div>
        <div id="sellerRewardEditor"></div>
      </section>

      <section class="seller-offer-panel" id="sellerOffers">
        <div class="seller-panel-head">
          <div>
            <p class="kicker">Other sales</p>
            <h2>Tools, supplies, and services</h2>
            <p>List add-on items like nippers, hobby knives, sanding tools, or paid services such as panel lining and build assistance.</p>
          </div>
          <span class="pill green">${sellerOffers.length} active offers</span>
        </div>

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
                <span class="pill ${offer.category === "Service" ? "yellow" : Number(offer.stock || 0) <= 3 ? "red" : "green"}">${offer.category}</span>
                <strong>${money(offer.price)}</strong>
              </div>
              <h3>${offer.name}</h3>
              <p>${offer.description}</p>
              <small>${offer.category === "Service" ? `${offer.stock} service slots` : `${offer.stock} units in stock`} Â· ${offer.status}</small>
              <div class="seller-offer-actions">
                <button class="primary-btn seller-offer-sale" type="button" data-id="${offer.id}" ${Number(offer.stock || 0) <= 0 ? "disabled" : ""}>Record sale</button>
                <button class="ghost-btn seller-offer-delete" type="button" data-id="${offer.id}">Remove</button>
              </div>
            </article>
          `).join("")}
        </div>
      </section>

      <section class="seller-grid">
        <article class="info-card dark seller-panel wide" id="sellerRevenue" aria-labelledby="receiptRevenueTitle"></article>

        <article class="info-card dark seller-panel">
          <div class="seller-panel-head">
            <div>
              <p class="kicker">Buyer demand</p>
              <h3>Grade interest</h3>
            </div>
          </div>

          ${
            gradeDemand.map((item) => `
              <div class="seller-bar-row compact">
                <span>${item.grade}</span>
                <div><i style="width:${Math.max(8, (item.value / maxGradeDemand) * 100)}%"></i></div>
                <strong>${item.value}</strong>
              </div>
            `).join("")
          }

          <p class="seller-note">
            Use this to plan beginner-friendly kits, RG/MG collector stock, and tool bundles.
          </p>
        </article>

        <article class="info-card dark seller-panel wide" id="sellerStock">
          <div class="seller-panel-head">
            <div>
              <p class="kicker">Inventory visibility</p>
              <h3>Stock movement and restock actions</h3>
            </div>
            <span class="pill yellow">Automatic stock monitoring</span>
          </div>

          <div class="stock-monitor-bar"><p id="sellerStockSync" role="status">Checking stock…</p><button id="sellerStockRefresh" class="ghost-btn" type="button">Check stock now</button></div>
          <div id="sellerStockSnapshot"></div>

          <div class="seller-table">
            <div class="seller-table-head">
              <span>Product</span>
              <span>Status</span>
              <span>Stock</span>
              <span>Demand</span>
              <span>Action</span>
            </div>

            <div id="sellerStockRows">${demandRows.map(sellerStockRow).join("")}</div>
          </div>
        </article>

        <article class="info-card dark seller-panel" id="sellerInsights">
          <div class="seller-panel-head">
            <div>
              <p class="kicker">Recommendations</p>
              <h3>Analytics decisions</h3>
            </div>
          </div>

          <ul class="seller-insights">
            <li><b>Restock first:</b> ${escapeHtml(lowStockProducts[0]?.name || "No urgent restock")}</li>
            <li><b>Best demand:</b> ${escapeHtml(topProduct?.name || "No demand data")}</li>
            <li><b>Inventory risk:</b> ${lowStockProducts.length ? `${lowStockProducts.length} products need attention` : "Stock levels are balanced"}</li>
            <li><b>Promotion idea:</b> Bundle tools with HG kits for beginner buyers.</li>
          </ul>
        </article>
      </section>

      <section class="seller-grid lower">
        <article class="info-card dark seller-panel">
          <div class="seller-panel-head">
            <div>
              <p class="kicker">Reservation queue</p>
              <h3>Pickup and pre-order monitoring</h3>
            </div>
          </div>

          <div class="seller-list">
            ${
              activeReservations.map((item) => `
                <div>
                  <span class="pill ${item.status === "Pre-order" ? "yellow" : "green"}">${item.status}</span>
                  <b>${escapeHtml(item.name)}</b>
                  <small>${escapeHtml(item.customer)} · ${escapeHtml(item.store)} · ${escapeHtml(item.date)} · ${money(item.amount)}</small>
                  <div class="seller-reservation-actions"><button class="primary-btn seller-reservation-action" data-id="${escapeHtml(item.id)}" data-status="Completed" type="button">Complete pickup</button><button class="ghost-btn seller-reservation-action" data-id="${escapeHtml(item.id)}" data-status="Cancelled" type="button">Cancel reservation</button></div>
                </div>
              `).join("") || `<div class="empty">No active reservations.</div>`
            }
          </div>
        </article>

        <article class="info-card dark seller-panel">
          <div class="seller-panel-head">
            <div>
              <p class="kicker">Product requests</p>
              <h3>Demand opportunities</h3>
            </div>
          </div>

          <div class="seller-list" id="sellerRestockActions">
            ${
              lowStockProducts.map((product) => `
                <div>
                  <span class="pill red">Request</span>
                  <b>${escapeHtml(product.name)}</b>
                  <small>${actionFor(product)}</small>
                </div>
              `).join("") || `
                <div>
                  <span class="pill green">Stable</span>
                  <b>No urgent product request</b>
                  <small>Keep monitoring completed purchases and reservations.</small>
                </div>
              `
            }
          </div>
        </article>
      </section>
    `);

    document.querySelectorAll(".seller-reservation-action").forEach((button) => button.addEventListener("click", () => {
      const complete = button.dataset.status === "Completed";
      const reservation = reservations.find((item) => item.id === button.dataset.id);
      openModal(`<h2>${complete ? "Complete pickup?" : "Cancel reservation?"}</h2><p>${escapeHtml(reservation.name)} · ${money(reservation.amount)}</p><p>${complete ? "Confirm the buyer has paid and collected this purchase. This records the sale, issues the receipt, and credits loyalty points automatically." : "The reserved unit will be returned to available stock."}</p><button class="primary-btn" id="confirmReservationUpdate" type="button">${complete ? "Confirm completed purchase" : "Confirm cancellation"}</button>`);
      byId("confirmReservationUpdate").addEventListener("click", async (event) => {
        const confirm = event.target;
        confirm.disabled = true;
        try {
          await buyerClient().updateReservation(reservation.id, button.dataset.status);
          await renderSeller(complete ? "Pickup completed. Receipt issued and loyalty points processed." : "Reservation cancelled. Stock has been restored.");
        } catch (error) {
          if (error.code !== "ACCOUNT_CHANGED") {
            let notice = byId("reservationUpdateError");
            if (!notice) { notice = document.createElement("p"); notice.id = "reservationUpdateError"; notice.setAttribute("role", "alert"); confirm.before(notice); }
            notice.textContent = error.message;
            confirm.disabled = false;
          }
        }
      });
    }));

    const rewardEditor = window.GUNPLA_SELLER_REWARDS.mount({ container: byId("sellerRewardEditor"), pickup: byId("sellerRewardPickup"), client: buyerClient(), escapeHtml });
    stopScanner = () => { rewardEditor.destroy(); stopScanner = () => {}; };
    window.GUNPLA_SALES.mount({ container: byId("sellerSales"), products: liveProductsList, receipts: recordedSales, api: API, token: sellerAccount.token,
      onSaved: (sale) => renderSeller(`Sale ${sale.id} recorded. Sales analytics and inventory have been refreshed.`) });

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
        if (!offer) return;
        button.dataset.requestId ||= window.GUNPLA_SALES.requestId();
        button.disabled = true;
        try { await recordSellerSale({ ...offer, requestId: button.dataset.requestId }); }
        catch (error) { byId("sellerSaleStatus").textContent = error.message; button.disabled = false; }
      });
    });

    document.querySelectorAll(".seller-offer-delete").forEach((button) => {
      button.addEventListener("click", () => {
        const offers = getSellerOffers().filter((item) => item.id !== button.dataset.id);
        setSellerOffers(offers);
        renderSeller();
      });
    });

    function bindStockForms() {
      document.querySelectorAll(".seller-stock-form").forEach((form) => {
        const input = form.querySelector("input[name=stock]");
        form.addEventListener("input", () => {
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
          const errorNode = form.querySelector(".stock-row-error");
          const buttons = [...form.querySelectorAll("button")];
          buttons.forEach((button) => { button.disabled = true; });
          errorNode.hidden = true;
          try {
            const response = await fetch(API + "/products/" + encodeURIComponent(product._id), {
              method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + sellerAccount.token },
              body: JSON.stringify({ stock: Number(input.value), status: product.status === "Pre-order" ? "Pre-order" : "", expectedVersion: product.__v })
            });
            const saved = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(saved.message || "Unable to save stock. Please try again.");
            form.dataset.dirty = "false";
            form.dataset.saving = "false";
            byId("sellerSavedNotice").textContent = "Stock saved for " + product.name + ".";
            await activeStockMonitor?.refresh();
          } catch (error) { errorNode.textContent = error.message; errorNode.hidden = false; }
          finally { form.dataset.saving = "false"; buttons.forEach((button) => { button.disabled = false; }); }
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
    bindStockForms();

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
      byId("sellerStockRows").innerHTML = demandRows.map(sellerStockRow).join("");
      bindStockForms();
      window.GUNPLA_STOCK_MONITOR.summary(byId("sellerStockSnapshot"), products);
      const low = products.filter((product) => product.liveStock <= 5);
      byId("sellerStockHealth").textContent = (products.length ? Math.round((products.length - low.length) / products.length * 100) : 0) + "%";
      byId("sellerLowStockCount").textContent = low.length + " low-stock kits";
      byId("sellerRestockEstimate").textContent = money(low.reduce((sum, product) => sum + Math.max(0, 12 - product.liveStock) * product.price, 0));
      byId("sellerTopDemandGrade").textContent = demandRows[0]?.grade || "--";
      byId("sellerTopDemandName").textContent = demandRows[0]?.name || "No product data yet";
      byId("sellerRestockActions").innerHTML = low.map((product) => '<div><span class="pill red">Restock</span><b>' + escapeHtml(product.name) + '</b><small>' + escapeHtml(actionFor(product)) + '</small></div>').join("") || '<div class="empty">No urgent restock needed.</div>';
      const picker = byId("saleProduct");
      const selected = picker.value;
      picker.replaceChildren(...liveProductsList.map((product) => new Option(product.name + " (" + product.id + ")", product._id)));
      if (liveProductsList.some((product) => product._id === selected)) picker.value = selected;
      picker.disabled = !liveProductsList.length;
      byId("sellerSaleForm").querySelector("button[type=submit]").disabled = !liveProductsList.length;
      const chosen = liveProductsList.find((product) => product._id === picker.value);
      byId("saleStockHint").textContent = chosen ? chosen.stock + " units currently in stock." : "No products in your catalog.";
      byId("predictionHorizon").dispatchEvent(new Event("change"));
      return changed || 1;
    };
    window.GUNPLA_STOCK_MONITOR.summary(byId("sellerStockSnapshot"), products);
    activeStockMonitor = window.GUNPLA_STOCK_MONITOR.create({
      url: API + "/admin/stock?rewards=1", token: sellerAccount.token,
      canUpdate: () => !document.querySelector('.seller-stock-form[data-dirty="true"], .seller-stock-form[data-saving="true"]')
        && byId("sellerSaleForm")?.dataset.saving !== "true" && !document.querySelector('.seller-offer-sale:disabled[data-request-id]') && !byId("modal").classList.contains("show"),
      onData: applyStock,
      onState: (state) => {
        byId("sellerStockSync").textContent = window.GUNPLA_STOCK_MONITOR.label(state);
        byId("sellerStockSync").parentElement.dataset.state = state.status;
      }
    });
    byId("sellerStockRefresh").addEventListener("click", () => activeStockMonitor.refresh());
    activeStockMonitor.start();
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
      renderSeller();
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

    shell(`
      <section class="auth-card auth-rbac">
        <div class="auth-copy">
          <div class="role-summary">
            <span class="pill ${activeAccount ? "green" : "yellow"}">Current: ${roleLabels[currentRole()]}</span>
            ${activeAccount?.email ? `<small>${escapeHtml(activeAccount.email)}</small>` : `<small>No account signed in</small>`}
          </div>
          <div class="auth-actions">
            <a class="ghost-btn" id="guestAccess" href="index.html">Continue as Guest</a>
            ${activeAccount ? `<button class="ghost-btn" id="authLogout" type="button">Logout</button>` : ""}
          </div>
        </div>

        <div class="auth-forms">
          <div class="auth-tabs" role="tablist" aria-label="Account access mode">
            <button class="auth-tab active" type="button" data-auth-tab="login">Login</button>
            <button class="auth-tab" type="button" data-auth-tab="register">Create account</button>
          </div>

          <form class="auth-form" id="loginForm">
            <label>Email<input required type="email" id="loginEmail" autocomplete="email" placeholder="builder@email.com"></label>
            <label>Password<input required type="password" id="loginPassword" autocomplete="current-password" placeholder="Password"></label>
            <button class="primary-btn" type="submit">Login</button>
          </form>

          <form class="auth-form hidden" id="registerForm">
            <label>Account type
              <select id="registerRole" required>
                <option value="buyer">Buyer</option>
                <option value="seller">Seller</option>
              </select>
            </label>
            <label>Username<input required type="text" id="registerUsername" placeholder="Gunpla builder"></label>
            <label>Email<input required type="email" id="registerEmail" autocomplete="email" placeholder="builder@email.com"></label>
            <label>Password<input required minlength="8" maxlength="72" type="password" id="registerPassword" autocomplete="new-password" placeholder="At least 8 characters"></label>
            <small>Use at least 8 characters. Passwords may contain up to 72 UTF-8 bytes.</small>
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
    const syncSellerRegisterFields = () => {
      const isSeller = byId("registerRole")?.value === "seller";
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

    byId("registerRole")?.addEventListener("change", syncSellerRegisterFields);
    syncSellerRegisterFields();

    document.querySelectorAll(".auth-tab").forEach((button) => {
      button.addEventListener("click", () => {
        const activeTab = button.dataset.authTab;

        document.querySelectorAll(".auth-tab").forEach((item) => {
          item.classList.toggle("active", item.dataset.authTab === activeTab);
        });

        byId("loginForm").classList.toggle("hidden", activeTab !== "login");
        byId("registerForm").classList.toggle("hidden", activeTab !== "register");
      });
    });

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
        openModal(`<h2>${roleLabels[account.role]} login successful</h2><p>Your ${account.role} access is active.</p><a class="primary-btn" href="${roleHome(account.role)}">Continue</a>`);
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

  function bindPublicStockMonitoring() {
    activeStockMonitor = window.GUNPLA_STOCK_MONITOR.create({
      url: API + "/products/stock",
      canUpdate: () => !byId("modal").classList.contains("show"),
      onData: async (snapshot) => {
        const oldIds = DATA.products.map(window.GUNPLA_STOCK_MONITOR.key).sort().join(",");
        const newIds = snapshot.map(window.GUNPLA_STOCK_MONITOR.key).sort().join(",");
        const changed = window.GUNPLA_STOCK_MONITOR.merge(DATA.products, snapshot);
        if (oldIds !== newIds) {
          const response = await fetch(API + "/products", { cache: "no-store", signal: AbortSignal.timeout(10000) });
          if (!response.ok) throw new Error("Unable to refresh the catalog.");
          DATA.products = await response.json();
        }
        if (changed || oldIds !== newIds) {
          const focused = document.activeElement.closest?.("[data-product-key]")?.dataset.productKey;
          drawPublicProducts();
          if (focused) [...document.querySelectorAll("[data-product-key]")].find((card) => card.dataset.productKey === focused)?.querySelector(".reserve-btn")?.focus({ preventScroll: true });
        }
        return changed || (oldIds !== newIds ? 1 : 0);
      },
      onState: (state) => {
        byId("publicStockStatus").textContent = window.GUNPLA_STOCK_MONITOR.label(state);
        byId("publicStockStatus").parentElement.dataset.state = state.status;
      }
    });
    byId("publicStockRefresh").addEventListener("click", () => activeStockMonitor.refresh());
    activeStockMonitor.start();
  }

  async function startPage() {
    if (["home", "discover"].includes(page)) {
      DATA.products = [];
      (pages[page] || renderHome)();
      const container = byId(page === "home" ? "featuredProducts" : "products");
      container.innerHTML = `<div class="empty" role="status">Loading products…</div>`;
      try {
        const response = await fetch(`${API}/products`, { signal: AbortSignal.timeout(15000), cache: "no-store" });
        if (!response.ok) throw new Error("Unable to load products");
        DATA.products = await response.json();
      } catch {
        container.innerHTML = `<div class="empty" role="alert">Unable to load products. Check your connection and <button class="ghost-btn" id="retryCatalog">try again</button>.</div>`;
        byId("retryCatalog").addEventListener("click", startPage);
        return;
      }
    }
    (pages[page] || renderHome)();
    if (["home", "discover"].includes(page)) bindPublicStockMonitoring();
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
