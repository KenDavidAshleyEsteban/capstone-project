window.GUNPLA_CATALOG = function mountCatalog(container, options) {
  'use strict';

  const session = window.GUNPLA_SESSION;
  const API = session.api;
  const PLACEHOLDER = 'images/product-placeholder.svg';
  const money = (value) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(value);
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const { seller = false, signOut } = options;
  const $ = (id) => container.querySelector("#" + id);
  const token = session.currentAccount()?.token;
  document.body.classList.add('catalog-page');
  container.innerHTML = String.raw`
  <aside class="sidebar">
    <a class="brand" href="${seller ? session.sellerHome : "index.html"}" aria-label="${seller ? "Seller dashboard home" : "Gunpla Hub home"}"><b><span>GUNPLA</span> HUB</b><small>${seller ? "Seller dashboard" : "Store workspace"}</small></a>
    <div class="workspace"><span class="workspace-icon" aria-hidden="true">店</span><div><strong id="workspaceName">Catalog management</strong><small id="workspaceRole">Verifying your account…</small></div></div>
    <button class="workspace-menu-toggle" id="workspaceMenuToggle" type="button" aria-label="Workspace menu" aria-controls="workspaceMenu" aria-expanded="false">Menu</button>
    <div class="workspace-menu" id="workspaceMenu">
      <nav aria-label="Workspace">
        ${seller ? `
        <a href="${session.sellerHome}" class="nav-link">Dashboard</a>
        <a href="${session.sellerHome}?view=products" class="nav-link active" aria-current="page">Product catalog</a>
        <a href="${session.sellerHome}?view=stores" class="nav-link">Store listings</a>
        <a href="${session.sellerHome}?view=events" class="nav-link">My events</a>` : `
        <a href="admin-dashboard.html" class="nav-link active" aria-current="page"><span aria-hidden="true">▦</span> Product catalog</a>
        <a href="video-review.html" class="nav-link" id="videoReviewLink" hidden><span aria-hidden="true">▷</span> Review build videos</a>
        <a href="events.html" class="nav-link"><span aria-hidden="true">◇</span> Events &amp; RSVPs</a>
        <a href="store.html" class="nav-link"><span aria-hidden="true">⌖</span> Store map</a>
        <a href="discover.html" class="nav-link"><span aria-hidden="true">◇</span> Browse storefront</a>`}
      </nav>
      <div class="sidebar-note"><span class="note-line"></span><strong>Ready for the next build.</strong><p>Keep your kits, photos, and stock up to date for your local builders.</p></div>
      <div class="profile"><span id="avatar" class="avatar">GH</span><div><strong id="adminUsername">Your workspace</strong><small id="accountRole">Catalog access</small></div><button id="logoutBtn" class="logout" type="button" aria-label="Sign out" title="Sign out">↪</button></div>
    </div>
  </aside>

  <div class="page-shell">
    <header class="topbar"><span><span class="breadcrumb-prefix">Workspace <span class="breadcrumb-divider" aria-hidden="true">/</span> </span><strong>Product catalog</strong></span><span id="connectionStatus" class="connection" role="status">Connecting…</span></header>
    <main id="mainContent">
      <section class="page-heading"><div><h1>Your catalog, build-ready.</h1><p id="dashboardIntro">Manage the kits your community will build next.</p></div><button class="button primary" id="addProductBtn" type="button" disabled><span aria-hidden="true">＋</span> Add product</button></section>
      <div id="pageError" class="notice error" role="alert" hidden><p id="pageErrorText"></p><button id="retryBtn" type="button" class="button secondary">Try again</button><a id="signInLink" class="button secondary" href="login.html" hidden>Sign in</a></div>
      <section class="metrics" aria-label="Catalog overview" id="adminStats">
        <article><span>Products in catalog</span><strong id="totalProducts">—</strong><small id="catalogScope">Your product listings</small></article>
        <article><span>Units on hand</span><strong id="totalStock">—</strong><small>Across the catalog</small></article>
        <article><span>Need restocking</span><strong id="lowStock">—</strong><small>5 units or fewer</small></article>
        <article><span>Inventory value</span><strong id="inventoryValue">—</strong><small>At current selling prices</small></article>
      </section>

      <div class="stock-monitor-bar"><p id="catalogStockStatus" role="status">Stock monitoring starts after your catalog loads.</p><button type="button" class="button secondary" id="catalogStockRefresh">Check stock now</button></div>
      <section class="catalog-panel" aria-labelledby="catalogTitle">
        <div class="catalog-heading"><div><h2 id="catalogTitle">Product catalog <span id="productCount" class="count">0</span></h2><p>Every kit. Every detail. All in one place.</p></div><button id="refreshBtn" class="button secondary" type="button">↻ <span>Refresh</span></button></div>
        <div class="catalog-tools">
          <label class="search"><span class="sr-only">Search products</span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input id="productSearch" type="search" placeholder="Search product name or SKU…"></label>
          <label class="filter"><span class="sr-only">Filter by grade</span><select id="gradeFilter"><option value="">All grades</option><option>EG</option><option>HG</option><option>RG</option><option>MG</option><option>PG</option><option>SD</option><option>RE/100</option><option>Other</option></select></label>
          <label class="filter"><span class="sr-only">Filter by stock status</span><select id="statusFilter"><option value="">All availability</option><option>Available</option><option>Low Stock</option><option>Out of Stock</option><option>Pre-order</option><option>Restock Soon</option></select></label>
        </div>
        <div id="catalogLoading" class="empty-state" role="status"><h3>Loading your catalog…</h3><p>Getting the latest product details.</p></div>
        <div id="emptyState" class="empty-state" hidden><img src="images/product-placeholder.svg" alt="" width="104" height="104"><h3 id="emptyTitle">Make room for the next build.</h3><p id="emptyText">Add your first kit with a photo, price, and stock quantity.</p><button class="button primary" id="emptyAddBtn" type="button">＋ Add your first product</button><button class="button secondary" id="clearFiltersBtn" type="button" hidden>Clear filters</button></div>
        <div id="tableWrap" class="table-wrap" hidden>
          <table><caption class="sr-only">Products and inventory</caption><thead><tr><th scope="col">Product</th><th scope="col">Grade / skill</th><th scope="col">Price</th><th scope="col">Stock</th><th scope="col">Availability</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody id="productRows"></tbody></table>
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
        <div id="formError" class="notice error" role="alert" tabindex="-1" hidden></div>
        <fieldset class="photo-section"><legend>Product photo</legend><div class="photo-controls"><div class="photo-preview"><img id="photoPreview" src="images/product-placeholder.svg" alt="Product photo preview"></div><div><label for="photoFile" class="button secondary upload-button">Upload photo</label><input id="photoFile" type="file" accept="image/jpeg,image/png,image/webp" class="file-input"><p>JPG, PNG, or WebP. Up to 2 MB.</p><button id="removePhoto" class="text-button" type="button" hidden>Remove photo</button></div></div><details id="photoUrlDetails"><summary>Or use a photo URL</summary><label class="field">Photo URL<input id="photoUrl" type="url" placeholder="https://example.com/kit.jpg" maxlength="2048"></label></details><p id="photoFeedback" class="field-hint" role="status">A clear photo helps builders choose their next kit.</p></fieldset>
        <div class="form-grid">
          <label class="field full">Product name <input name="name" id="productName" required maxlength="160" placeholder="e.g. MG Gundam Barbatos"></label>
          <label class="field full">SKU <span class="optional">Optional for new products</span><input name="id" id="productSku" maxlength="64" pattern="[A-Za-z0-9_\-]+" placeholder="e.g. GH-107"><small>Leave blank to generate one. Use letters, numbers, - or _.</small></label>
          <label class="field">Kit grade<select name="grade" id="productGrade" required><option value="">Select grade</option><option>EG</option><option>HG</option><option>RG</option><option>MG</option><option>PG</option><option>SD</option><option>RE/100</option><option>Other</option></select></label>
          <label class="field">Builder skill<select name="skill" id="productSkill" required><option>Beginner</option><option>Intermediate</option><option>Advanced</option></select></label>
          <label class="field">Price (PHP)<input name="price" id="productPrice" type="number" min="0" max="10000000" step="0.01" required placeholder="0.00"></label>
          <label class="field">Stock quantity<input name="stock" id="productStock" type="number" min="0" max="1000000" step="1" required value="0"></label>
          <label class="field full">Availability<select name="status" id="productStatus"><option value="">Automatic from stock</option><option>Pre-order</option><option>Restock Soon</option></select><small>Automatic: out of stock at 0, low stock at 1–5, available at 6+.</small></label>
          <label class="field full" id="storeField">Store owner<select name="storeId" id="productStore" required></select><small id="storeHint">Choose the store that owns this product.</small></label>
          <label class="field full">Description <span class="optional">Optional</span><textarea name="description" id="productDescription" rows="4" maxlength="3000" placeholder="Tell builders about the kit, included parts, and what makes it special."></textarea></label>
        </div>
      </div>
      <footer class="editor-footer"><span id="saveHint">Saved products appear in the storefront.</span><div><button id="cancelEditor" class="button secondary" type="button">Cancel</button><button id="saveProduct" class="button primary" type="submit">Add product</button></div></footer>
    </form>
  </dialog>
  <div id="toast" class="toast" role="status" hidden></div>`;
  let user = null;
  let products = [];
  let stores = [];
  let page = 1;
  const pageSize = 8;
  let editing = null;
  let photo = PLACEHOLDER;
  let dirty = false;
  let saving = false;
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

  function showFormError(error) {
    $('formError').textContent = error.message || error;
    $('formError').hidden = false;
    const field = error.field && $('productForm').elements.namedItem(error.field);
    if (field) field.focus();
    else $('formError').focus();
    $('formError').scrollIntoView({ block: 'nearest' });
  }

  function storeName(id) { return stores.find((store) => store.id === id)?.name || id; }

  function renderStats() {
    $('totalProducts').textContent = products.length.toLocaleString();
    $('totalStock').textContent = products.reduce((sum, product) => sum + product.stock, 0).toLocaleString();
    $('lowStock').textContent = products.filter((product) => product.stock <= 5).length.toLocaleString();
    $('inventoryValue').textContent = money(products.reduce((sum, product) => sum + product.price * product.stock, 0));
    $('productCount').textContent = products.length;
  }

  function renderProducts() {
    const query = $('productSearch').value.trim().toLowerCase();
    const grade = $('gradeFilter').value;
    const status = $('statusFilter').value;
    const filtered = products.filter((product) => `${product.name} ${product.id}`.toLowerCase().includes(query)
      && (!grade || product.grade === grade) && (!status || product.status === status));
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(page, totalPages);
    const start = (page - 1) * pageSize;
    const rows = filtered.slice(start, start + pageSize);
    const statusClasses = { Available: 'available', 'Low Stock': 'low', 'Out of Stock': 'out', 'Pre-order': 'pre', 'Restock Soon': 'low' };
    $('productRows').innerHTML = rows.map((product) => `
      <tr>
        <td><div class="product-cell"><img src="${escape(safeImage(product.image))}" alt="" loading="lazy"><div><strong>${escape(product.name)}</strong><small>${escape(product.id)}${user.role === 'admin' ? ` · ${escape(storeName(product.storeId))}` : ''}</small></div></div></td>
        <td><span class="grade-badge">${escape(product.grade)}</span><span class="skill-label">${escape(product.skill)}</span></td>
        <td class="price-cell">${money(product.price)}</td>
        <td class="stock-cell">${product.stock.toLocaleString()}<small>units</small></td>
        <td><span class="status-badge ${statusClasses[product.status] || ''}">${escape(product.status)}</span></td>
        <td><button type="button" class="edit-button" data-edit="${escape(product._id)}" aria-label="Edit ${escape(product.name)}">Edit</button></td>
      </tr>`).join('');
    $('tableWrap').hidden = !rows.length;
    $('emptyState').hidden = !!rows.length;
    $('emptyTitle').textContent = products.length ? 'No matching kits.' : 'Make room for the next build.';
    $('emptyText').textContent = products.length ? 'Try another search or clear your filters.' : 'Add your first kit with a photo, price, and stock quantity.';
    $('emptyAddBtn').hidden = !!products.length;
    $('clearFiltersBtn').hidden = !products.length;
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
      onState: (state) => {
        $('catalogStockStatus').textContent = window.GUNPLA_STOCK_MONITOR.label(state);
        $('catalogStockStatus').parentElement.dataset.state = state.status;
        if (state.status === 'auth') {
          user = null;
          $('addProductBtn').disabled = true;
          pageError('Your session expired. Sign in again to continue managing products.', true);
        }
      }
    });
    stockMonitor.start();
  }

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
      stores = data.stores;
      $('workspaceName').textContent = user.role === 'admin' ? 'All stores' : (user.storeName || 'My store');
      $('workspaceRole').textContent = user.role === 'admin' ? 'Admin workspace' : 'Store owner workspace';
      $('adminUsername').textContent = user.username;
      $('accountRole').textContent = user.role === 'admin' ? 'Administrator' : 'Store owner';
      $('avatar').textContent = user.username.slice(0, 2).toUpperCase();
      if (!seller) $('videoReviewLink').hidden = user.role !== 'admin';
      $('catalogScope').textContent = user.role === 'admin' ? `Across all stores · ${data.stats.totalUsers} accounts` : (user.storeName || 'Your store');
      $('dashboardIntro').textContent = user.role === 'admin' ? 'Manage products, photos, and inventory across your store community.' : `Manage products, photos, and inventory for ${user.storeName || 'your store'}.`;
      document.title = `${user.role === 'admin' ? 'Admin' : 'Store'} dashboard | Gunpla Hub`;
      $('addProductBtn').disabled = false;
      renderStats();
      renderProducts();
      connection('Catalog up to date', 'connected');
      $('lastUpdated').textContent = `Last refreshed at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } catch (error) {
      const authError = [401, 403].includes(error.status);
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
    ['productSearch', 'gradeFilter', 'statusFilter'].forEach((id) => { $(id).value = ''; });
    page = 1;
  }

  function previewPhoto() {
    $('photoPreview').src = safeImage(photo);
    $('removePhoto').hidden = photo === PLACEHOLDER;
  }

  function openEditor(product = null) {
    if (!user) return;
    editing = product;
    $('productForm').reset();
    $('formError').hidden = true;
    $('editorTitle').textContent = product ? 'Edit product' : 'Add product';
    $('saveProduct').textContent = product ? 'Save changes' : 'Add product';
    $('productName').value = product?.name || '';
    $('productSku').value = product?.id || '';
    $('productSku').required = !!product;
    $('productGrade').value = product?.grade || '';
    $('productSkill').value = product?.skill || 'Beginner';
    $('productPrice').value = product?.price ?? '';
    $('productStock').value = product?.stock ?? 0;
    $('productStatus').value = ['Pre-order', 'Restock Soon'].includes(product?.status) ? product.status : '';
    $('productDescription').value = product?.description || '';
    const choices = [...stores];
    if (product && !choices.some((store) => store.id === product.storeId)) choices.push({ id: product.storeId, name: `${product.storeId} (existing store)` });
    $('productStore').replaceChildren(...choices.map((store) => new Option(store.name, store.id)));
    $('productStore').value = product?.storeId || user.id;
    $('storeField').hidden = user.role !== 'admin';
    $('storeHint').textContent = product && !stores.some((store) => store.id === product.storeId)
      ? 'This product uses a legacy store ID. Select an owner to give them access.'
      : product ? 'Complete or cancel pending reservations before changing the store owner.' : 'Choose the store that owns this product.';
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
    if (dirty && !window.confirm('Discard your unsaved product changes?')) return;
    photoGeneration++;
    dirty = false;
    $('productDialog').close();
    stockMonitor?.refresh();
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
      $('formError').hidden = true;
      $('photoFeedback').textContent = `${file.name} · Ready to save`;
      previewPhoto();
    } catch {
      if (generation === photoGeneration) showFormError('This photo could not be opened. Choose another image.');
    } finally {
      if (generation === photoGeneration) photoLoading = false;
    }
  }

  async function saveProduct(event) {
    event.preventDefault();
    if (saving) return;
    if (photoLoading) return showFormError('Wait for the photo to finish loading, then save.');
    const url = $('photoUrl').value.trim();
    if (url && (!/^https?:\/\//i.test(url) || safeImage(url) === PLACEHOLDER)) return showFormError('Enter a valid http or https photo URL.');
    const payload = {
      name: $('productName').value.trim(), grade: $('productGrade').value, skill: $('productSkill').value,
      price: Number($('productPrice').value), stock: Number($('productStock').value),
      status: $('productStatus').value, image: url || photo,
      description: $('productDescription').value.trim(), storeId: $('productStore').value
    };
    if (editing && Number.isInteger(editing.__v)) payload.expectedVersion = editing.__v;
    if ($('productSku').value.trim()) payload.id = $('productSku').value.trim();
    if (!payload.name) return showFormError({ message: 'Enter a product name.', field: 'name' });
    saving = true;
    $('formError').hidden = true;
    const controls = [...$('productForm').querySelectorAll('input, select, textarea, button')];
    controls.forEach((control) => { control.disabled = true; });
    $('saveProduct').textContent = 'Saving…';
    try {
      const saved = await request(editing ? `/products/${encodeURIComponent(editing._id)}` : '/products', {
        method: editing ? 'PUT' : 'POST', body: JSON.stringify(payload)
      });
      const index = products.findIndex((product) => product._id === saved._id);
      if (index === -1) products.unshift(saved);
      else products[index] = saved;
      dirty = false;
      $('productDialog').close();
      resetFilters();
      renderStats();
      renderProducts();
      connection('Catalog up to date', 'connected');
      $('lastUpdated').textContent = 'All changes saved to your catalog.';
      $('toast').textContent = `${saved.name} ${editing ? 'updated' : 'added'} successfully.`;
      $('toast').hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
    } catch (error) {
      showFormError(error);
    } finally {
      saving = false;
      controls.forEach((control) => { control.disabled = false; });
      $('saveProduct').textContent = editing ? 'Save changes' : 'Add product';
      if (!$('productDialog').open) stockMonitor?.refresh();
    }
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
  $('catalogStockRefresh').addEventListener('click', () => stockMonitor?.refresh());
  $('retryBtn').addEventListener('click', loadDashboard);
  $('clearFiltersBtn').addEventListener('click', () => { resetFilters(); renderProducts(); });
  ['productSearch', 'gradeFilter', 'statusFilter'].forEach((id) => $(id).addEventListener('input', () => { page = 1; if (user) renderProducts(); }));
  $('previousPage').addEventListener('click', () => { page--; renderProducts(); });
  $('nextPage').addEventListener('click', () => { page++; renderProducts(); });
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
  $('productForm').addEventListener('input', () => { dirty = true; });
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
    window.GUNPLA_CATALOG(document.getElementById('app'), {
      signOut: () => {
        session.clear();
        location.href = 'login.html';
      }
    });
  });
}
