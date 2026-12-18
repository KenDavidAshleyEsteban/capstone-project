window.GUNPLA_CATALOG = function mountCatalog(container, options) {
  'use strict';

  const session = window.GUNPLA_SESSION;
  const icon = window.GUNPLA_ICON;
  const API = session.api;
  const PLACEHOLDER = 'images/product-placeholder.svg';
  const money = (value) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(value);
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const { seller = false, signOut } = options;
  const $ = (id) => container.querySelector("#" + id);
  const token = session.currentAccount()?.token;
  document.body.dataset.role = seller ? "seller" : "admin";
  document.body.classList.add('catalog-page');
  container.innerHTML = String.raw`
  <aside class="sidebar">
    <a class="brand" href="${seller ? session.sellerHome : "admin-dashboard.html"}" aria-label="${seller ? "Seller dashboard home" : "Admin dashboard home"}"><b><span>GUNPLA</span> HUB</b><small>${seller ? "Seller dashboard" : "Administration"}</small></a>
    <div class="workspace"><span class="workspace-icon" aria-hidden="true">${icon("store")}</span><div><strong id="workspaceName">Catalog management</strong><small id="workspaceRole">Verifying your account…</small></div></div>
    <button class="workspace-menu-toggle" id="workspaceMenuToggle" type="button" aria-label="Workspace menu" aria-controls="workspaceMenu" aria-expanded="false">Menu</button>
    <div class="workspace-menu" id="workspaceMenu">
      <nav aria-label="Workspace">
        ${seller ? `
        <a href="${session.sellerHome}" class="nav-link">${icon("chart")} Dashboard</a>
        <a href="${session.sellerHome}?view=products" class="nav-link active" aria-current="page">${icon("catalog")} Product catalog</a>
        <a href="${session.sellerHome}?view=stores" class="nav-link">${icon("store")} Store listings</a>
        <a href="${session.sellerHome}?view=events" class="nav-link">${icon("calendar")} My events</a>` : `
        <a href="admin-dashboard.html" class="nav-link active" aria-current="page">${icon("catalog")} Dashboard</a>
        <a href="video-review.html" class="nav-link" id="videoReviewLink" hidden>${icon("video")} Review build videos</a>
        <a href="events.html" class="nav-link">${icon("calendar")} Events &amp; RSVPs</a>
        <a href="store.html" class="nav-link">${icon("pin")} Store map</a>
        <a href="discover.html" class="nav-link">${icon("store")} Browse storefront</a>`}
      </nav>
      <div class="sidebar-note"><span class="note-line"></span><strong>Your catalog, build-ready.</strong><p>Stock excludes units held for pickup. Count only the units available when you update a listing.</p></div>
      <div class="profile"><span id="avatar" class="avatar">GH</span><div><strong id="adminUsername">Your workspace</strong><small id="accountRole">Catalog access</small></div><button id="logoutBtn" class="logout" type="button" aria-label="Sign out" title="Sign out">${icon("logout")}</button></div>
    </div>
  </aside>

  <div class="page-shell">
    <header class="topbar">
      <span class="breadcrumb-prefix">${seller ? 'Seller' : 'Admin'} workspace <span class="breadcrumb-divider" aria-hidden="true">/</span> <strong>Products</strong></span>
      <span id="connectionStatus" class="connection" role="status">Connecting…</span>
      <button id="refreshBtn" class="button secondary" type="button" aria-label="Reload catalog">${icon("refresh")} Reload catalog</button>
    </header>
    <main id="mainContent">
      <section class="page-heading"><div><h1>${seller ? "Product inventory" : "Admin dashboard"}</h1><p id="dashboardIntro">Loading workspace…</p></div><button class="button primary" id="addProductBtn" type="button" disabled><span aria-hidden="true">＋</span> Add product</button></section>
      ${seller ? "" : `<nav class="moderation-links" aria-label="Community management" id="moderationLinks" hidden>
        <a href="video-review.html">${icon("video")}<span>Video review<small id="reviewCount">Open review queue</small></span>${icon("chevron")}</a>
        <a href="events.html">${icon("calendar")}<span>Events &amp; RSVPs<small>Manage listings and attendees</small></span>${icon("chevron")}</a>
        <a href="store.html">${icon("pin")}<span>Store directory<small>Check addresses and map pins</small></span>${icon("chevron")}</a>
      </nav>`}
      <div id="pageError" class="notice error" role="alert" hidden><p id="pageErrorText"></p><button id="retryBtn" type="button" class="button secondary">Try again</button><a id="signInLink" class="button secondary" href="login.html" hidden>Sign in</a></div>
      <section class="metrics" aria-label="Catalog overview" id="adminStats">
        <article><span>${icon("catalog")} Products</span><strong id="totalProducts">—</strong><small id="catalogScope">Your listings</small></article>
        <article><span>${icon("box")} Units in stock</span><strong id="totalStock">—</strong><small>Excludes holds</small></article>
        <article class="restock-metric">
          <span>${icon("alert")} Restock</span>
          <strong id="lowStock">—</strong>
          <button type="button" id="reviewRestock" aria-label="Review products with 5 units or fewer" aria-controls="productRows" disabled>Review ${icon("arrow")}</button>
          <small id="stockBreakdown">5 units or fewer</small>
        </article>
        <article><span>${icon("chart")} Inventory value</span><strong id="inventoryValue">—</strong><small>At selling prices</small></article>
      </section>

      <section class="catalog-panel" aria-labelledby="catalogTitle">
        <div class="catalog-heading">
          <h2 id="catalogTitle" tabindex="-1">Product catalog <span id="productCount" class="count">0</span></h2>
          <button class="clear-filters" id="clearFiltersBtn" type="button" hidden>Clear filters</button>
        </div>
        <div class="catalog-tools">
          <label class="search"><span class="sr-only">Search by name, SKU${seller ? '' : ' or store'}</span>${icon("search")}<input id="productSearch" type="search" placeholder="${seller ? 'Name or SKU' : 'Name, SKU or store'}"></label>
          ${seller ? '' : '<label class="filter store-filter"><span class="sr-only">Filter by store</span><select id="storeFilter"><option value="">All stores</option></select></label>'}
          <label class="filter"><span class="sr-only">Filter by grade</span><select id="gradeFilter"><option value="">All grades</option><option>EG</option><option>HG</option><option>RG</option><option>MG</option><option>PG</option><option>SD</option><option>RE/100</option><option>Other</option></select></label>
          <label class="filter"><span class="sr-only">Filter by stock status</span><select id="statusFilter"><option value="">All statuses</option><option value="restock">5 or fewer</option><option>Available</option><option>Low Stock</option><option>Out of Stock</option><option>Pre-order</option><option>Restock Soon</option></select></label>
        </div>
        <div class="stock-monitor-bar"><p id="catalogStockStatus">Monitoring starts when the catalog loads.</p>
          <span class="sr-only" role="status"></span><button type="button" id="catalogStockRefresh">Check stock</button></div>
        <div id="catalogLoading" class="empty-state" role="status"><h3>Loading your catalog…</h3><p>Getting the latest product details.</p></div>
        <div id="emptyState" class="empty-state" hidden><img src="images/product-placeholder.svg" alt="" width="104" height="104"><h3 id="emptyTitle">Make room for the next build.</h3><p id="emptyText">Add your first kit with a photo, price, and stock quantity.</p><button class="button primary" id="emptyAddBtn" type="button">＋ Add your first product</button></div>
        <div id="tableWrap" class="table-wrap" hidden>
          <table role="table"><caption class="sr-only">Products and inventory</caption><thead role="rowgroup"><tr role="row"><th scope="col">Product</th><th scope="col">Grade / skill</th><th scope="col">Price</th><th scope="col">Stock</th><th scope="col">Availability</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody id="productRows" role="rowgroup"></tbody></table>
        </div>
        <footer class="catalog-footer"><span id="resultsSummary" aria-live="polite">Waiting for catalog</span><div class="pagination"><button id="previousPage" class="button icon-button" type="button" aria-label="Previous page" disabled>‹</button><span id="pageNumber">Page 1 of 1</span><button id="nextPage" class="button icon-button" type="button" aria-label="Next page" disabled>›</button></div></footer>
      </section>
      <footer class="workspace-footer"><span>Gunpla Hub · Built for local hobby stores</span><span id="lastUpdated">Your changes appear in the storefront after saving.</span></footer>
    </main>
  </div>

  <dialog id="productDialog" aria-labelledby="editorTitle" aria-describedby="editorDescription">
    <form id="productForm">
      <header class="editor-header"><div><h2 id="editorTitle">Add product</h2><p id="editorDescription">Give builders a closer look at your kit.</p></div><button class="close-button" id="closeEditor" type="button" aria-label="Close product editor">×</button></header>
      <div class="editor-content">
        <div id="formError" class="notice" role="alert" tabindex="-1" hidden></div>
        <fieldset class="photo-section"><legend>Product photo</legend><div class="photo-controls"><div class="photo-preview"><img id="photoPreview" src="images/product-placeholder.svg" alt="Product photo preview"></div><div><label for="photoFile" class="button secondary upload-button">Upload photo</label><input id="photoFile" type="file" accept="image/jpeg,image/png,image/webp" class="file-input"><p>JPG, PNG, or WebP. Up to 2 MB.</p><button id="removePhoto" class="text-button" type="button" hidden>Remove photo</button></div></div><details id="photoUrlDetails"><summary>Or use a photo URL</summary><label class="field">Photo URL<input id="photoUrl" type="url" placeholder="https://example.com/kit.jpg" maxlength="2048"></label></details><p id="photoFeedback" class="field-hint" role="status">A clear photo helps builders choose their next kit.</p></fieldset>
        <div class="form-grid">
          <label class="field full">Product name <input name="name" id="productName" required maxlength="160" placeholder="e.g. MG Gundam Barbatos"></label>
          <label class="field full">SKU<input name="id" id="productSku" maxlength="64" pattern="[A-Za-z0-9_\-]+" placeholder="e.g. GH-107"><small id="skuHint"></small></label>
          <label class="field">Kit grade<select name="grade" id="productGrade" required><option value="">Select grade</option><option>EG</option><option>HG</option><option>RG</option><option>MG</option><option>PG</option><option>SD</option><option>RE/100</option><option>Other</option></select></label>
          <label class="field">Builder skill<select name="skill" id="productSkill" required><option>Beginner</option><option>Intermediate</option><option>Advanced</option></select></label>
          <label class="field">Price (PHP)<input name="price" id="productPrice" type="number" min="0" max="10000000" step="0.01" required placeholder="0.00"></label>
          <label class="field">Stock quantity<input name="stock" id="productStock" type="number" min="0" max="1000000" step="1" required value="0"><small>Exclude units held for pickup.</small></label>
          <div class="field full stock-preview">
            <label>Availability<select name="status" id="productStatus"><option value="">Automatic from stock</option><option>Pre-order</option><option>Restock Soon</option></select></label>
            <output id="availabilityPreview" for="productStock productStatus"></output>
            <small>Automatic status uses low stock at 1–5 units and available at 6 or more.</small>
          </div>
          <label class="field full" id="storeField">Store owner<select name="storeId" id="productStore" required></select><small id="storeHint">Choose the store that owns this product.</small></label>
          <label class="field full">Description <span class="optional">Optional</span><textarea name="description" id="productDescription" rows="4" maxlength="3000" placeholder="Tell builders about the kit, included parts, and what makes it special."></textarea></label>
        </div>
      </div>
      <footer class="editor-footer"><span id="saveHint" role="status">Stock excludes units held for pickup.</span><div><button id="cancelEditor" class="button secondary" type="button">Cancel</button><button id="saveProduct" class="button primary" type="submit">Add product</button></div></footer>
    </form>
  </dialog>
  <div id="toast" class="toast" role="status" hidden></div>`;
  let user = null;
  window.GUNPLA_LIGHTNING?.(container.querySelector('.brand'));
  let products = [];
  let stores = [];
  let storeNames = new Map();
  const filters = [...container.querySelectorAll('.catalog-tools input, .catalog-tools select')];
  const restockThreshold = 5;
  const statusClasses = { Available: 'available', 'Low Stock': 'low', 'Out of Stock': 'out', 'Pre-order': 'pre', 'Restock Soon': 'low' };
  let page = 1;
  const pageSize = 8;
  let editing = null;
  let photo = PLACEHOLDER;
  let dirty = false;
  let saving = false;
  let unconfirmed = null;
  let photoLoading = false;
  let photoGeneration = 0;
  let toastTimer;
  let loadingDashboard = false;
  let stockMonitor;

  function safeImage(value) {
    if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(value || '')) return value;
    if (/^\.\.\/images\/[\w.-]+\.(png|jpe?g|webp|gif|svg)$/i.test(value || '')) return value;
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* Missing or unsupported photo. */ }
    return PLACEHOLDER;
  }

  async function request(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(`${API}${path}`, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
        signal: controller.signal,
        cache: 'no-store'
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.message || 'Unable to load the catalog. Please try again.');
        error.status = response.status;
        error.field = data.field;
        throw error;
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('The request timed out. Refresh the catalog to check whether your changes were saved.');
      if (error instanceof TypeError) throw new Error('Cannot reach the server. Check your connection and try again.');
      throw error;
    } finally { clearTimeout(timeout); }
  }

  function connection(label, state = '') {
    $('connectionStatus').textContent = label;
    $('connectionStatus').className = `connection ${state}`;
  }

  function pageError(message, auth = false) {
    $('pageErrorText').textContent = message;
    $('pageError').hidden = false;
    $('signInLink').hidden = !auth;
    $('retryBtn').hidden = auth;
  }

  function clearFormError() {
    $('formError').hidden = true;
    $('productForm').querySelector('[aria-invalid="true"]')?.removeAttribute('aria-invalid');
  }

  function showFormError(error, state = 'error') {
    clearFormError();
    const notice = $('formError');
    const field = error.field && $('productForm').elements.namedItem(error.field);
    if (field && !field.closest('[hidden]')) {
      field.setAttribute('aria-invalid', 'true');
      field.closest('.field').append(notice);
    } else {
      $('productForm').querySelector('.editor-content').prepend(notice);
    }
    notice.dataset.feedback = state;
    notice.textContent = error.message || error;
    notice.hidden = false;
    (field?.getAttribute('aria-invalid') ? field : notice).focus();
    notice.scrollIntoView({ block: 'nearest' });
  }

  function setStores(owners) {
    stores = owners;
    storeNames = new Map(owners.map(store => [store.id, store.name]));
    if (seller) return;
    const filter = $('storeFilter');
    const selected = filter.value;
    const options = [...owners].sort((a, b) => a.name.localeCompare(b.name))
      .map(store => new Option(store.name, store.id));
    if (products.some(product => !storeNames.has(product.storeId))) {
      options.push(new Option('No verified seller', 'unassigned'));
    }
    filter.replaceChildren(new Option('All stores', ''), ...options);
    if (options.some(option => option.value === selected)) filter.value = selected;
  }

  function mountDatabaseMonitor() {
    if (seller || user?.role !== 'admin' || $('databaseMonitor')) return;
    $('adminStats').insertAdjacentHTML('afterend', `
      <details class="database-monitor" id="databaseMonitor">
        <summary>Database health &amp; reconciliation <span id="databaseHealth" class="status-badge">View checks</span></summary>
        <div class="database-toolbar">
          <span id="databaseNotice" role="status" tabindex="-1"></span>
          <button type="button" class="button secondary" id="refreshDatabase" aria-controls="databaseReport">Refresh checks</button>
        </div>
        <div id="databaseReport"></div>
      </details>`);
    const panel = $('databaseMonitor');
    const notice = $('databaseNotice');
    const report = $('databaseReport');
    const badge = $('databaseHealth');
    const refresh = $('refreshDatabase');
    const active = () => panel.isConnected && user?.role === 'admin' && session.currentAccount()?.token === token;
    const time = value => value ? new Date(value).toLocaleString('en-PH') : 'No run recorded';
    const label = value => escape(String(value).replace(/[-_]/g, ' '));

    // Keep review text in this signed-in view only. Paging and failed checks
    // must never move a note onto another inventory case.
    const drafts = new Map();
    let currentPage = 1;
    report.addEventListener('input', event => {
      const form = event.target.closest('[data-review-issue]');
      if (form) drafts.set(form.dataset.reviewIssue, form.elements.note.value);
    });

    async function update(issueId, note, requestedPage = currentPage) {
      if (refresh.disabled || !active() || (issueId && report.dataset.stale)) return;
      const restoreFocus = report.contains(document.activeElement) || document.activeElement === refresh;
      refresh.disabled = true;
      report.inert = true;
      report.setAttribute('aria-busy', 'true');
      notice.dataset.feedback = 'pending';
      notice.textContent = note ? 'Saving review…' : issueId ? 'Retrying reconciliation…' : 'Checking database…';
      badge.className = 'status-badge';
      badge.textContent = 'Checking';
      let message = '';
      try {
        if (issueId) {
          const action = note ? '/resolve' : '/retry';
          const outcome = await request('/admin/reconciliation/' + encodeURIComponent(issueId) + action, {
            method: 'POST', body: note ? JSON.stringify({ note }) : undefined
          });
          if (!active()) return;
          if (outcome.resolved) drafts.delete(issueId);
          message = outcome.resolved ? 'Issue resolved. ' : 'Issue still needs review. ';
        }
        const { checks, issues, workers, status, serverTime, page, pages } = await request('/admin/database?page=' + requestedPage);
        if (!active()) return;
        const metrics = [
          ['Open issues', checks.openIssues], ['Inconsistent wallets', checks.invalidWallets],
          ['Overdue rewards', checks.overdueRewards], ['Overdue reservations', checks.overdueReservations],
          ['Reward deadline index', checks.rewardDeadlineIndex ? 'Active' : 'Check stage 5'],
          ['Reservation deadline index', checks.reservationDeadlineIndex ? 'Active' : 'Check stage 6'],
          ['Unsafe reward TTL indexes', checks.rewardTTLIndexes],
          ['Unsafe reservation TTL indexes', checks.reservationTTLIndexes],
          ['Single admin index', checks.adminIndex ? 'Active' : 'Missing'],
          ['Wallet validation', checks.walletValidator ? 'Active' : 'Missing']
        ];
        report.innerHTML = `
          <dl>${metrics.map(([name, value]) => `<div><dt>${name}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl>
          ${checks.rewardTTLIndexes || checks.reservationTTLIndexes ? `<p role="alert">
            MongoDB can delete records before points or stock are returned. New
            ${checks.rewardTTLIndexes && checks.reservationTTLIndexes ? 'redemptions and reservations' :
              checks.rewardTTLIndexes ? 'redemptions' : 'reservations'} are paused.
            Follow the TTL repair instructions in the database upgrade guide immediately.
          </p>` : ''}
          <h3>Automatic processing</h3>
          ${workers.map(w => `<div class="database-entry"><b>${label(w.name)}</b>
            <span>Last run ${time(w.lastRunAt)} · Last success ${time(w.lastSuccessAt)}</span>
            ${w.error ? `<p>${escape(w.error)}</p>` : ''}</div>`).join('') || '<p>No runs recorded yet.</p>'}
          <h3>Open issues</h3>
          ${pages > 1 || page > 1 ? `<div class="database-toolbar">
            <button class="button secondary" data-issue-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Previous</button>
            <span>Page ${page} of ${pages} · Oldest first</span>
            <button class="button secondary" data-issue-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>Next</button>
          </div>` : ''}
          ${issues.map(issue => `<div class="database-entry">
            <b>${label(issue.kind)} · ${escape(issue.reference)}</b>
            <p>${escape(issue.reason)}</p>
            <span>${escape(issue.attempts)} attempts · Last seen ${time(issue.lastSeenAt)}</span>
            ${issue.canRetry ? `<button type="button" class="button secondary" data-retry-issue="${escape(issue.id)}" aria-label="Retry ${escape(issue.reference)}">Retry</button>` :
              `<form data-review-issue="${escape(issue.id)}">
                <label>How did you reconcile this stock? Saving a note closes the case without changing stock or points.
                  <textarea name="note" required minlength="10" maxlength="500" aria-label="Review note for ${escape(issue.reference)}"></textarea>
                </label>
                <button type="submit" class="button secondary">Save review and close</button>
              </form>`}
          </div>`).join('') || '<p>No open issues.</p>'}`;
        for (const form of report.querySelectorAll('[data-review-issue]')) {
          form.elements.note.value = drafts.get(form.dataset.reviewIssue) || '';
        }
        currentPage = page;
        delete report.dataset.stale;
        badge.classList.add(status === 'healthy' ? 'available' : 'low');
        badge.textContent = status === 'healthy' ? 'Healthy' : 'Needs attention';
        notice.dataset.feedback = status === 'healthy' ? 'success' : 'warning';
        notice.textContent = message + 'Checked ' + time(serverTime);
      } catch (error) {
        if (!active()) return;
        if ([401, 403].includes(error.status)) { panel.remove(); return; }
        badge.textContent = 'Check failed';
        badge.classList.add('out');
        report.dataset.stale = 'true';
        report.querySelectorAll('button').forEach(button => { button.disabled = true; });
        notice.dataset.feedback = 'warning';
        const reason = error.status ? error.message : issueId && !message ? 'Update unconfirmed.' : 'Connection interrupted.';
        notice.textContent = message + reason + (report.childElementCount ? ' Showing the previous report.' : '') + ' Refresh checks before retrying.';
      } finally {
        report.removeAttribute('aria-busy');
        report.inert = false;
        refresh.disabled = false;
        if (restoreFocus && active() && panel.open && document.activeElement === document.body) {
          (issueId || requestedPage !== 1 ? notice : refresh).focus();
        }
      }
    }
    panel.addEventListener('toggle', () => { if (panel.open) update(); });
    refresh.addEventListener('click', () => update());
    report.addEventListener('submit', event => {
      event.preventDefault();
      const field = event.target.elements.note;
      field.value = field.value.trim();
      if (field.value.length < 10) {
        notice.textContent = 'Describe the review in at least 10 characters.';
        field.focus();
        return;
      }
      update(event.target.dataset.reviewIssue, field.value);
    });
    report.addEventListener('click', event => {
      const paging = event.target.closest('[data-issue-page]');
      if (paging) return update(null, null, Number(paging.dataset.issuePage));
      const button = event.target.closest('[data-retry-issue]');
      if (button) update(button.dataset.retryIssue);
    });
  }

  function renderStats() {
    const restock = products.filter(product => product.stock <= restockThreshold);
    const empty = restock.filter(product => product.stock === 0).length;
    $('totalProducts').textContent = products.length.toLocaleString();
    $('totalStock').textContent = products.reduce((sum, product) => sum + product.stock, 0).toLocaleString();
    $('lowStock').textContent = restock.length.toLocaleString();
    $('stockBreakdown').textContent = `${empty} at zero · ${restock.length - empty} at 1–5`;
    $('reviewRestock').disabled = !restock.length;
    $('inventoryValue').textContent = money(products.reduce((sum, product) => sum + product.price * product.stock, 0));
  }

  function renderProducts() {
    const query = $('productSearch').value.trim().toLowerCase();
    const grade = $('gradeFilter').value;
    const status = $('statusFilter').value;
    const store = $('storeFilter')?.value;
    const filtered = products.filter((product) => {
      const owner = storeNames.get(product.storeId);
      if (store && (store === 'unassigned' ? storeNames.has(product.storeId) : product.storeId !== store)) return false;
      if (grade && product.grade !== grade) return false;
      if (status && (status === 'restock' ? product.stock > restockThreshold : product.status !== status)) return false;
      return !query || `${product.name} ${product.id} ${seller ? '' : owner || ''}`.toLowerCase().includes(query);
    });
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(page, totalPages);
    const start = (page - 1) * pageSize;
    const rows = filtered.slice(start, start + pageSize);
    $('productCount').textContent = filtered.length.toLocaleString();
    $('clearFiltersBtn').hidden = !filters.some(field => field.value);
    $('productRows').innerHTML = rows.map((product) => `
      <tr role="row">
        <td role="cell" class="kit-cell"><div class="product-cell"><img src="${escape(safeImage(product.image))}" alt="" loading="lazy"><div>
          <strong>${escape(product.name)}</strong>
          <small>${escape(product.id)}${seller ? '' : ` · ${escape(storeNames.get(product.storeId) || product.storeId)}`}</small>
          ${!seller && !storeNames.has(product.storeId) ? '<small class="owner-warning">Hidden · Assign a verified seller</small>' : ''}
        </div></div></td>
        <td role="cell" class="grade-cell"><span class="grade-badge">${escape(product.grade)}</span><span class="skill-label">${escape(product.skill)}</span></td>
        <td role="cell" class="price-cell">${money(product.price)}</td>
        <td role="cell" class="stock-cell">${product.stock.toLocaleString()} <small>${product.stock === 1 ? 'unit' : 'units'}</small></td>
        <td role="cell" class="availability-cell"><span class="status-badge ${statusClasses[product.status] || ''}">${escape(product.status)}</span></td>
        <td role="cell" class="action-cell"><button type="button" class="edit-button" data-edit="${escape(product._id)}" aria-label="Edit ${escape(product.name)}">Edit</button></td>
      </tr>`).join('');
    $('tableWrap').hidden = !rows.length;
    $('emptyState').hidden = !!rows.length;
    $('emptyTitle').textContent = products.length ? 'No matching kits.' : 'Make room for the next build.';
    $('emptyText').textContent = products.length ? 'Try another search or clear your filters.' : 'Add your first kit with a photo, price, and stock quantity.';
    $('emptyAddBtn').hidden = !!products.length;
    $('resultsSummary').textContent = filtered.length ? `Showing ${start + 1}–${Math.min(start + pageSize, filtered.length)} of ${filtered.length} products` : '0 products';
    $('pageNumber').textContent = `Page ${page} of ${totalPages}`;
    $('previousPage').disabled = page === 1;
    $('nextPage').disabled = page >= totalPages;
  }

  function startStockMonitoring() {
    if (stockMonitor || !user) return;
    stockMonitor = window.GUNPLA_STOCK_MONITOR.create({
      url: `${API}/admin/stock`, token,
      canUpdate: () => !loadingDashboard && !saving && !$('productDialog').open,
      onData: async (snapshot) => {
        const currentIds = products.map((product) => String(product._id)).sort().join(',');
        const nextIds = snapshot.map((product) => String(product._id)).sort().join(',');
        if (currentIds !== nextIds) { await loadDashboard(); return snapshot.length; }
        const changed = window.GUNPLA_STOCK_MONITOR.merge(products, snapshot);
        if (changed) { renderStats(); renderProducts(); }
        return changed;
      },
      statusElement: $('catalogStockStatus'),
      onState: (state) => {
        if (state.status === 'auth') {
          user = null;
          $('databaseMonitor')?.remove();
          $('addProductBtn').disabled = true;
          pageError('Your session expired. Sign in again to continue managing products.', true);
        }
      }
    });
    stockMonitor.start();
  }

  let reviewRevision = 0;
  async function refreshReviewCount() {
    const revision = ++reviewRevision;
    const count = $('reviewCount');
    count.textContent = 'Checking submissions…';
    try {
      const { counts } = await request('/build-videos/review?status=pending&page=1');
      if (revision !== reviewRevision || session.currentAccount()?.token !== token) return;
      count.textContent = `${counts.pending || 0} awaiting review`;
    } catch {
      if (revision === reviewRevision) count.textContent = 'Open review queue';
    }
  }

  let reviewProduct = !seller && new URLSearchParams(location.search).get('product');
  async function loadDashboard() {
    if (loadingDashboard) return;
    loadingDashboard = true;
    $('pageError').hidden = true;
    $('refreshBtn').disabled = true;
    $('addProductBtn').disabled = true;
    $('catalogLoading').hidden = false;
    $('tableWrap').hidden = true;
    $('emptyState').hidden = true;
    connection('Connecting…');
    try {
      const data = await request('/admin/dashboard');
      if (data.user.role !== (seller ? 'seller' : 'admin')) {
        location.replace(session.sellerHome);
        return;
      }
      user = data.user;
      products = data.products;
      setStores(data.stores);
      $('workspaceName').textContent = user.role === 'admin' ? 'All stores' : (user.storeName || 'My store');
      $('workspaceRole').textContent = user.role === 'admin' ? `${data.stats.totalUsers} accounts` : 'Store owner workspace';
      $('adminUsername').textContent = user.username;
      $('accountRole').textContent = user.role === 'admin' ? 'Administrator' : 'Store owner';
      $('avatar').textContent = user.username.slice(0, 2).toUpperCase();
      if (!seller) $('videoReviewLink').hidden = user.role !== 'admin';
      $('catalogScope').textContent = seller ? 'Your catalog' : 'All stores';
      $('dashboardIntro').textContent = seller ? `Manage listings for ${user.storeName || 'your store'}.` : 'Moderate community listings and manage inventory across all stores.';
      if (!seller) {
        $('moderationLinks').hidden = false;
        refreshReviewCount();
      }
      document.title = `${user.role === 'admin' ? 'Admin' : 'Store'} dashboard | Gunpla Hub`;
      $('addProductBtn').disabled = false;
      renderStats();
      renderProducts();
      mountDatabaseMonitor();
      if (reviewProduct) {
        const product = products.find(item => item._id === reviewProduct || item.id === reviewProduct);
        reviewProduct = null;
        if (product) openEditor(product);
        else pageError('This listing is no longer in the catalog.');
      }
      connection('Catalog up to date', 'connected');
      $('lastUpdated').textContent = `Last refreshed at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } catch (error) {
      const authError = [401, 403].includes(error.status);
      if (authError) $('databaseMonitor')?.remove();
      pageError(authError ? 'Sign in with an admin or store owner account to manage products.' : error.message, authError);
      connection(authError ? 'Sign-in required' : 'Connection unavailable', 'failed');
      $('resultsSummary').textContent = 'Catalog could not be loaded';
    } finally {
      loadingDashboard = false;
      $('catalogLoading').hidden = true;
      $('refreshBtn').disabled = false;
    }
    if (user) startStockMonitoring();
  }

  function resetFilters() {
    filters.forEach(field => { field.value = ''; });
    page = 1;
  }

  function automaticStatus(stock) {
    return stock === 0 ? 'Out of Stock' : stock <= restockThreshold ? 'Low Stock' : 'Available';
  }

  function previewAvailability() {
    const input = $('productStock');
    const status = $('productStatus').value || automaticStatus(input.valueAsNumber);
    const preview = $('availabilityPreview');
    preview.hidden = !input.validity.valid;
    preview.className = `status-badge ${statusClasses[status]}`;
    preview.textContent = status;
  }

  function previewPhoto() {
    $('photoPreview').src = safeImage(photo);
    $('removePhoto').hidden = photo === PLACEHOLDER;
  }

  function openEditor(product = null) {
    if (!user || saving) return;
    editing = product;
    unconfirmed = null;
    $('productForm').reset();
    clearFormError();
    $('editorTitle').textContent = product ? 'Edit product' : 'Add product';
    setEditorBusy(false);
    $('productName').value = product?.name || '';
    $('productSku').value = product?.id || '';
    $('productSku').required = !!product;
    $('skuHint').textContent = product ? 'Required. Use letters, numbers, - or _.' : 'Leave blank to generate one. Use letters, numbers, - or _.';
    $('productGrade').value = product?.grade || '';
    $('productSkill').value = product?.skill || 'Beginner';
    $('productPrice').value = product?.price ?? '';
    $('productStock').value = product?.stock ?? 0;
    $('productStatus').value = ['Pre-order', 'Restock Soon'].includes(product?.status) ? product.status : '';
    previewAvailability();
    $('productDescription').value = product?.description || '';
    const choices = user.role === 'admin' ? [{ id: '', name: 'Choose a verified seller' }, ...stores] : [...stores];
    if (product && !choices.some((store) => store.id === product.storeId)) choices.push({ id: product.storeId, name: `${product.storeId} (hidden from storefront)` });
    $('productStore').replaceChildren(...choices.map((store) => new Option(store.name, store.id)));
    $('productStore').value = product?.storeId || (user.role === 'admin' ? '' : user.id);
    $('storeField').hidden = user.role !== 'admin';
    $('storeHint').textContent = product && !stores.some((store) => store.id === product.storeId)
      ? 'Hidden from buyers until assigned to a verified seller.'
      : product ? 'Complete or cancel pending reservations before changing the store owner.' : 'Choose a verified seller to publish this product.';
    photo = product?.image || PLACEHOLDER;
    $('photoUrl').value = /^https?:\/\//.test(photo) ? photo : '';
    $('photoUrlDetails').open = false;
    $('photoFeedback').textContent = 'A clear photo helps builders choose their next kit.';
    previewPhoto();
    photoGeneration++;
    photoLoading = false;
    dirty = false;
    $('productDialog').showModal();
    stockMonitor?.refresh();
    $('productName').focus();
    $('productDialog').scrollTop = 0;
  }

  function closeEditor() {
    if (saving) return;
    if (unconfirmed) {
      if (!window.confirm('Close this draft and review the latest catalog? The save is still unconfirmed.')) return;
    } else if (dirty && !window.confirm('Discard your unsaved product changes?')) return;
    photoGeneration++;
    dirty = false;
    $('productDialog').close();
    if (unconfirmed) {
      resetFilters();
      if (!editing || editing.id === unconfirmed.id) $('productSearch').value = unconfirmed.id;
      unconfirmed = null;
      loadDashboard();
    } else stockMonitor?.refresh();
  }

  async function uploadPhoto(file) {
    const generation = ++photoGeneration;
    photoLoading = false;
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) {
      $('photoFile').value = '';
      showFormError('Choose a JPG, PNG, or WebP photo under 2 MB.');
      return;
    }
    photoLoading = true;
    $('photoFeedback').textContent = 'Reading photo…';
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Unable to read this photo. Choose another file.'));
        reader.readAsDataURL(file);
      });
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      if (generation !== photoGeneration) return;
      photo = dataUrl;
      dirty = true;
      $('photoUrl').value = '';
      clearFormError();
      $('photoFeedback').textContent = `${file.name} · Ready to save`;
      previewPhoto();
    } catch {
      if (generation === photoGeneration) showFormError('This photo could not be opened. Choose another image.');
    } finally {
      if (generation === photoGeneration) photoLoading = false;
    }
  }

  function setEditorBusy(busy) {
    saving = busy;
    const submit = $('saveProduct');
    const controls = $('productForm').querySelectorAll('input, select, textarea, button');
    for (const control of controls) {
      control.disabled = busy || (!!unconfirmed && !['saveProduct', 'cancelEditor', 'closeEditor'].includes(control.id));
    }
    submit.setAttribute('aria-busy', String(busy));
    $('cancelEditor').textContent = unconfirmed ? 'View catalog' : 'Cancel';
    if (busy) {
      submit.textContent = unconfirmed ? 'Checking…' : 'Saving…';
      $('saveHint').textContent = unconfirmed ? 'Checking the latest catalog…' : 'Saving product details and stock…';
    } else {
      submit.textContent = unconfirmed ? 'Check save' : editing ? 'Save changes' : 'Add product';
      $('saveHint').textContent = unconfirmed ? 'Check before trying again.' : 'Stock excludes units held for pickup.';
    }
  }

  function productDraft() {
    if (photoLoading) return showFormError('Wait for the photo to finish loading, then save.');
    const url = $('photoUrl').value.trim();
    if (url && (!/^https?:\/\//i.test(url) || safeImage(url) === PLACEHOLDER)) return showFormError('Enter a valid http or https photo URL.');
    const payload = {
      name: $('productName').value.trim(), grade: $('productGrade').value, skill: $('productSkill').value,
      price: Number($('productPrice').value), stock: Number($('productStock').value),
      status: $('productStatus').value, image: url ? safeImage(url) : photo,
      description: $('productDescription').value.trim(), storeId: $('productStore').value
    };
    if (editing && Number.isInteger(editing.__v)) payload.expectedVersion = editing.__v;
    if (!payload.name) return showFormError({ message: 'Enter a product name.', field: 'name' });
    // Keep the generated SKU in the draft so a lost POST response cannot lead to a second SKU on retry.
    if (!editing && !$('productSku').value.trim()) {
      const suffix = crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, '0');
      $('productSku').value = 'GH-' + suffix.toUpperCase();
    }
    payload.id = $('productSku').value.trim();
    return payload;
  }

  async function checkProduct(payload) {
    // A stock snapshot omits photos and descriptions, so check the full listing.
    const data = await request('/admin/dashboard');
    if (data.user?.id !== user.id || data.user.role !== user.role || !Array.isArray(data.products)) {
      throw new Error('Catalog unavailable.');
    }
    const latest = data.products.find(item => editing ? item._id === editing._id : item.id === payload.id);
    const { expectedVersion, ...details } = payload;
    details.status ||= automaticStatus(payload.stock);
    if (latest && Object.entries(details).every(([key, value]) => latest[key] === value)) return latest;

    // Only allow another write when guarded by the same unique SKU or original version.
    if (editing ? latest && Number.isInteger(expectedVersion) && latest.__v === expectedVersion : !latest) {
      unconfirmed = null;
      return { warning: editing
        ? 'Your changes are not in the catalog yet. Review the draft and save again.'
        : `SKU ${payload.id} is not in your catalog yet. Retry with this same SKU to avoid adding a duplicate.` };
    }
    return { warning: latest
      ? `The catalog shows ${latest.id} with ${latest.stock.toLocaleString()} in stock. The listing differs from this draft. Choose View catalog to review it.`
      : 'This listing is no longer in your catalog. Choose View catalog to refresh your listings.' };
  }

  async function saveProduct(event) {
    event.preventDefault();
    if (saving || !$('productDialog').open) return;
    if (session.currentAccount()?.token !== token) return showFormError('Sign in again to manage this catalog.');
    const checking = !!unconfirmed;
    const payload = unconfirmed || productDraft();
    if (!payload) return;
    clearFormError();
    setEditorBusy(true);
    let saved;
    let issue;
    try {
      saved = checking ? await checkProduct(payload) : await request(editing ? `/products/${encodeURIComponent(editing._id)}` : '/products', {
        method: editing ? 'PUT' : 'POST', body: JSON.stringify(payload)
      });
      if (checking && saved.warning) issue = saved;
      else if (!saved?._id || saved.id !== payload.id || !Number.isInteger(saved.stock) || !saved.status || (editing && saved._id !== editing._id)) {
        throw new Error('Missing product confirmation.');
      } else unconfirmed = null;
    } catch (error) {
      if ([401, 403].includes(error.status)) {
        issue = { message: 'Sign in again to manage your catalog.' };
      } else if (checking || !error.status || error.status === 408 || error.status >= 500) {
        unconfirmed = payload;
        issue = { warning: checking
          ? 'We could not check your catalog. Reconnect and choose Check save again. This only reads the listing.'
          : `We could not confirm the save for ${payload.id}. Choose Check save to verify the listing before trying again.` };
      } else issue = error;
    } finally {
      setEditorBusy(false);
    }
    if (session.currentAccount()?.token !== token) return showFormError('Sign in again to review the latest catalog.');
    if (issue) return issue.warning ? showFormError(issue.warning, 'warning') : showFormError(issue);

    const index = products.findIndex((product) => product._id === saved._id);
    if (index === -1) products.unshift(saved);
    else products[index] = saved;
    dirty = false;
    $('productDialog').close();
    if (!editing) resetFilters();
    renderStats();
    renderProducts();
    connection('Catalog up to date', 'connected');
    const summary = `${saved.id} · ${saved.stock.toLocaleString()} in stock · ${saved.status}`;
    $('lastUpdated').textContent = `Last confirmation · ${summary}`;
    const outcome = checking ? 'Listing confirmed' : editing ? 'Product updated successfully' : 'Product added successfully';
    $('toast').textContent = `${outcome}. ${summary}`;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
    stockMonitor?.refresh();
  }

  const menuToggle = $('workspaceMenuToggle');
  const sidebar = menuToggle.closest('.sidebar');
  const menuIsOpen = () => menuToggle.getAttribute('aria-expanded') === 'true';
  const setMenuOpen = (open) => menuToggle.setAttribute('aria-expanded', String(open));
  const closeMenuOutside = (event) => {
    if (menuIsOpen() && !sidebar.contains(event.target)) setMenuOpen(false);
  };

  menuToggle.addEventListener('click', () => setMenuOpen(!menuIsOpen()));
  sidebar.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menuIsOpen()) return;
    event.preventDefault();
    setMenuOpen(false);
    menuToggle.focus();
  });
  document.addEventListener('click', closeMenuOutside);
  document.addEventListener('focusin', closeMenuOutside);
  window.matchMedia('(max-width: 980px)').addEventListener('change', () => setMenuOpen(false));

  $('logoutBtn').addEventListener('click', () => {
    if (saving || (dirty && !window.confirm('Discard unsaved changes and sign out?'))) return;
    dirty = false;
    signOut();
  });
  $('addProductBtn').addEventListener('click', () => openEditor());
  $('emptyAddBtn').addEventListener('click', () => openEditor());
  $('refreshBtn').addEventListener('click', loadDashboard);
  $('catalogStockRefresh').addEventListener('click', () => stockMonitor?.checkNow());
  $('retryBtn').addEventListener('click', loadDashboard);
  $('clearFiltersBtn').addEventListener('click', () => {
    resetFilters();
    renderProducts();
    $('productSearch').focus();
  });
  function showCatalogPage(number) {
    page = number;
    renderProducts();
    $('catalogTitle').focus({ preventScroll: true });
    $('catalogTitle').scrollIntoView({ block: 'start' });
  }
  $('reviewRestock').addEventListener('click', () => {
    resetFilters();
    $('statusFilter').value = 'restock';
    showCatalogPage(1);
  });
  filters.forEach(field => field.addEventListener('input', () => {
    page = 1;
    if (user && !loadingDashboard) renderProducts();
  }));
  $('previousPage').addEventListener('click', () => showCatalogPage(page - 1));
  $('nextPage').addEventListener('click', () => showCatalogPage(page + 1));
  $('productRows').addEventListener('click', (event) => {
    const button = event.target.closest('[data-edit]');
    if (button) openEditor(products.find((product) => product._id === button.dataset.edit));
  });
  $('productRows').addEventListener('error', (event) => {
    if (event.target.tagName === 'IMG' && !event.target.src.endsWith('/product-placeholder.svg')) event.target.src = PLACEHOLDER;
  }, true);
  $('photoPreview').addEventListener('error', () => {
    if (!$('photoPreview').src.endsWith('/product-placeholder.svg')) {
      $('photoPreview').src = PLACEHOLDER;
      $('photoFeedback').textContent = 'Photo preview unavailable. Check the URL or upload a photo.';
    }
  });
  $('productForm').addEventListener('input', (event) => {
    dirty = true;
    if (event.target.hasAttribute('aria-invalid')) clearFormError();
  });
  $('productStock').addEventListener('input', previewAvailability);
  $('productStatus').addEventListener('input', previewAvailability);
  $('productForm').addEventListener('submit', saveProduct);
  $('closeEditor').addEventListener('click', closeEditor);
  $('cancelEditor').addEventListener('click', closeEditor);
  $('productDialog').addEventListener('cancel', (event) => { event.preventDefault(); closeEditor(); });
  $('photoFile').addEventListener('change', () => uploadPhoto($('photoFile').files[0]));
  $('photoUrl').addEventListener('input', () => {
    photoGeneration++;
    photoLoading = false;
    if ($('photoUrl').value.trim()) { photo = $('photoUrl').value.trim(); $('photoFile').value = ''; }
    else if (/^https?:\/\//i.test(photo)) photo = PLACEHOLDER;
    previewPhoto();
  });
  $('removePhoto').addEventListener('click', () => {
    photoGeneration++;
    photoLoading = false;
    photo = PLACEHOLDER;
    $('photoFile').value = '';
    $('photoUrl').value = '';
    $('photoFeedback').textContent = 'The placeholder will be used after saving.';
    dirty = true;
    previewPhoto();
  });
  window.addEventListener('beforeunload', (event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });

  if (!token) {
    $('catalogLoading').hidden = true;
    $('refreshBtn').disabled = true;
    pageError('Sign in with an admin or store owner account to manage products.', true);
    connection('Sign-in required', 'failed');
  } else loadDashboard();
};

if (document.body.classList.contains('catalog-page')) {
  const session = window.GUNPLA_SESSION;
  session.ready.then((allowed) => {
    if (!allowed) return;
    const account = session.currentAccount();
    if (account?.role !== 'admin') {
      location.replace(account ? 'index.html' : 'login.html');
      return;
    }
    window.GUNPLA_CATALOG(document.getElementById('app'), {
      signOut: () => {
        session.clear();
        location.href = 'login.html';
      }
    });
  });
}
