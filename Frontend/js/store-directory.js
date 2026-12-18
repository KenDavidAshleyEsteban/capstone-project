(() => {
  "use strict";

  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
  const safeWebsite = (value) => {
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  };

  function mount({ container, api, getAccount, ownListings = false }) {
    const account = getAccount();
    let sellerFilter = ownListings ? null : new URLSearchParams(location.search).get("seller");
    function clearSellerFilter() {
      if (!sellerFilter) return;
      sellerFilter = null;
      const url = new URL(location.href);
      url.searchParams.delete("seller");
      if (location.protocol !== "file:") history.replaceState(history.state, "", url);
    }
    const find = (selector) => container.querySelector(selector);
    let stores = [];
    let selectedId = null;
    let editing = null;
    let busy = false;
    let loading = true;
    let loadError = "";
    let loadVersion = 0;
    let permissionVersion = 0;
    let permissions = null;
    const canManage = (store) => permissions && (account.id === store.ownerId || permissions.canManageAll);

    container.innerHTML = `
      <section id="storeEditor" class="info-card store-editor" hidden></section>
      <p id="storeActionStatus" class="store-action-status" role="status" aria-live="polite"></p>
      <section class="toolbar single" aria-label="Find stores">
        <label for="storeSearch" class="store-search-label">${ownListings ? "Find a listing" : "Find a store"}</label>
        <div class="search">${window.GUNPLA_ICON("search")}<input type="search" id="storeSearch" placeholder="Name, city or specialty" aria-controls="stores" /></div>
      </section>
      <section class="store-map-panel" aria-labelledby="storeMapTitle">
        <div class="store-map-heading">
          ${ownListings
            ? '<div><h2 id="storeMapTitle">Your store locations</h2><p>Review your listings and choose map pins when editing them.</p></div>'
            : '<div><h2 id="storeMapTitle">Store locations</h2><p>Choose a map pin or browse the list.</p></div>'}
          <div class="store-view-actions"><a class="ghost-btn" href="#storeResults">View list</a>
          <button type="button" class="ghost-btn" id="showAllStores">Show all stores</button></div>
        </div>
        <div id="storeMap" class="store-map" role="region" aria-label="Map of submitted store locations" aria-describedby="storeMapNote storeMapStatus" tabindex="0"></div>
        <div class="store-map-caption">
          <p id="storeMapNote">${ownListings ? "Pins appear in the public directory after you save a listing." : "Locations are supplied by the person adding each store. Confirm the address and opening hours before visiting."}</p>
          <p id="storeMapStatus" role="status"></p>
          <button type="button" class="ghost-btn" id="cancelStoreLocation" hidden>Cancel pin selection</button>
        </div>
      </section>
      <p class="store-results" id="storeResults" role="status" tabindex="-1"></p>
      <section class="store-grid" id="stores" aria-label="Matching stores" aria-busy="true"></section>`;

    const mapFeature = window.GUNPLA_STORE_MAP;
    const mapContainer = find("#storeMap");
    const editor = find("#storeEditor");
    const list = find("#stores");
    const actionStatus = find("#storeActionStatus");
    const map = mapFeature.create({
      container: mapContainer,
      status: find("#storeMapStatus"),
      cancelButton: find("#cancelStoreLocation"),
      onSelect: (id) => selectStore(id),
      onLocationCancel() {
        find("#storeEditorStatus").textContent = "Pin selection cancelled. Coordinates unchanged.";
        find("#pickStoreLocation").focus();
      },
      onLocationPick: (coordinates) => {
        const form = find("#storeForm");
        if (!form || editor.hidden) return;
        form.elements.latitude.value = coordinates[0].toFixed(6);
        form.elements.longitude.value = coordinates[1].toFixed(6);
        validateCoordinates();
        map.setDraftLocation(coordinates);
        find("#storeEditorStatus").textContent = "Map pin selected. Save the store to keep this location.";
        form.elements.latitude.focus();
      }
    });

    async function request(path = "", options = {}) {
      const needsAccount = path === "/permissions" || path === "/mine" || Boolean(options.method);
      const current = needsAccount ? getAccount() : null;
      if (needsAccount && (!current || current.token !== account?.token)) throw new Error("Your account changed. Sign in again to save store details.");
      const response = await fetch(`${api}/stores${path}`, {
        ...options,
        headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(current?.token ? { Authorization: `Bearer ${current.token}` } : {}) },
        signal: AbortSignal.timeout(15000),
        cache: "no-store"
      });
      const data = await response.json();
      if (!response.ok) {
        const error = new Error(data.message || "Unable to save store details. Please try again.");
        error.field = data.field;
        error.status = response.status;
        throw error;
      }
      return data;
    }

    function setPermissions(nextPermissions) {
      const next = nextPermissions && {
        canAdd: account?.role === "seller" && nextPermissions.canAdd === true,
        canManageAll: nextPermissions.canManageAll === true
      };
      if (permissions?.canAdd === next?.canAdd && permissions?.canManageAll === next?.canManageAll) return false;
      permissions = next;
      const contribution = find(".store-contribute");
      const active = document.activeElement;
      const editorRevoked = !editor.hidden && !(editing ? canManage(editing) : permissions?.canAdd);
      const restoreFocus = (editorRevoked && editor.contains(active)) ||
        (!permissions?.canAdd && (contribution?.contains(active) || active?.matches("[data-store-add]")));
      if (editorRevoked) closeEditor();
      if (!permissions?.canAdd) contribution?.remove();
      else if (!contribution) editor.insertAdjacentHTML("beforebegin", `
        <section class="info-card store-contribute" aria-labelledby="storeContributeTitle">
          <div><h2 id="storeContributeTitle">${ownListings ? "Add a store listing" : "Add a store to the map"}</h2><p>Enter the store details and address, then add a map pin if you know the location.</p></div>
          <button type="button" class="primary-btn" id="addStoreBtn" aria-controls="storeEditor" aria-expanded="false">Add a store</button>
        </section>`);
      if (restoreFocus) focusDirectory();
      return true;
    }

    async function loadPermissions() {
      if (!account) return false;
      const version = ++permissionVersion;
      let allowed = null;
      try {
        allowed = await request("/permissions");
      } catch (error) {
        if (![401, 403].includes(error.status)) return false;
      }
      if (version !== permissionVersion || !container.isConnected || getAccount()?.token !== account.token) return false;
      if (setPermissions(allowed)) draw();
      return permissions?.canAdd === true;
    }

    async function refreshPermissionsOnFocus() {
      if (!container.isConnected) {
        window.removeEventListener("focus", refreshPermissionsOnFocus);
        return;
      }
      await loadPermissions();
    }

    function selectStore(id, moveToMap = false) {
      selectedId = id;
      list.querySelectorAll("[data-store-id]").forEach((card) => {
        const selected = card.dataset.storeId === id;
        card.classList.toggle("is-selected", selected);
        card.querySelector(".store-map-btn")?.setAttribute("aria-pressed", String(selected));
      });
      map.selectStore(id);
      if (moveToMap) {
        mapContainer.scrollIntoView({ block: "center", behavior: "instant" });
        mapContainer.focus({ preventScroll: true });
      }
    }

    function card(store) {
      const urls = mapFeature.links(store);
      const website = safeWebsite(store.website);
      const canShowOnMap = map.available && mapFeature.hasCoordinates(store);
      return `<article class="info-card store-card" data-store-id="${escape(store.id)}">
        <div class="card-row wrap"><span class="pill">${window.GUNPLA_ICON("pin")} ${escape(store.city)}</span>${store.barangay ? `<span class="pill">${escape(store.barangay)}</span>` : ""}</div>
        <h3>${escape(store.name)}</h3>
        ${store.description ? `<p class="store-description">${escape(store.description)}</p>` : ""}
        <p class="store-address">${escape(store.location)}<br>${escape([store.barangay, store.city].filter(Boolean).join(", "))}</p>
        <div class="card-row wrap">${store.specialties.map((item) => `<span class="pill">${escape(item)}</span>`).join("")}</div>
        <dl class="store-details">
          ${store.hours ? `<div><dt>Opening hours</dt><dd>${escape(store.hours)}</dd></div>` : ""}
          ${store.contactPhone ? `<div><dt>Phone</dt><dd><a href="tel:${escape(encodeURIComponent(store.contactPhone))}">${escape(store.contactPhone)}</a></dd></div>` : ""}
          ${store.contactEmail ? `<div><dt>Email</dt><dd><a href="mailto:${escape(encodeURIComponent(store.contactEmail))}">${escape(store.contactEmail)}</a></dd></div>` : ""}
          ${website ? `<div><dt>Website</dt><dd><a href="${escape(website)}" target="_blank" rel="noopener noreferrer">Visit website ↗</a></dd></div>` : ""}
        </dl>
        <div class="store-card-actions">
          ${!ownListings && store.ownerId && account?.role !== "admin" ? `<a class="ghost-btn" href="discover.html?seller=${encodeURIComponent(store.ownerId)}">${window.GUNPLA_ICON("box")} Seller’s kits</a>` : ""}
          ${canShowOnMap ? `<button type="button" class="primary-btn store-map-btn" aria-label="View ${escape(store.name)} on map" aria-controls="storeMap" aria-pressed="false">View on map</button>` : `<a class="primary-btn" href="${escape(urls.map)}" target="_blank" rel="noopener noreferrer">Open map ↗</a>`}
          <a class="ghost-btn" href="${escape(urls.directions)}" target="_blank" rel="noopener noreferrer" aria-label="Directions to ${escape(store.name)} (opens Google Maps)">Directions ↗</a>
        </div>
        ${urls.streetView ? `<a class="store-street-view" href="${escape(urls.streetView)}" target="_blank" rel="noopener noreferrer">Street View nearby ↗</a>` : ""}
        ${canManage(store) ? `<div class="store-manage-actions"><button type="button" class="ghost-btn store-edit-btn" ${busy ? "disabled" : ""}>Edit details</button><button type="button" class="ghost-btn destructive store-delete-btn" ${busy ? "disabled" : ""}>Remove</button></div><div class="store-delete-confirm" hidden><p>Remove <strong>${escape(store.name)}</strong> from the directory?</p><button type="button" class="ghost-btn destructive store-delete-yes">Remove store</button><button type="button" class="ghost-btn store-delete-no">Keep store</button></div>` : ""}
      </article>`;
    }

    function draw() {
      const query = find("#storeSearch").value.trim().toLowerCase();
      const visible = stores.filter((store) => (!sellerFilter || store.ownerId === sellerFilter)
        && [store.name, store.barangay, store.city, store.location, ...store.specialties].join(" ").toLowerCase().includes(query));
      if (!visible.some((store) => store.id === selectedId)) selectedId = null;
      find("#storeResults").textContent = loading ? "Loading stores…" : loadError ? "Store directory unavailable" : `${visible.length} ${visible.length === 1 ? "store" : "stores"}${sellerFilter ? " from this seller" : query ? " found for your search" : " in the directory"}`;
      find("#showAllStores").disabled = loading || (!stores.length && !sellerFilter);
      list.setAttribute("aria-busy", String(loading));
      if (loading) list.innerHTML = '<div class="empty store-empty">Loading store details…</div>';
      else if (loadError) list.innerHTML = `<div class="empty store-empty" role="alert"><h3>Unable to load stores</h3><p>${escape(loadError)}</p><button type="button" class="ghost-btn" id="retryStores">Try again</button></div>`;
      else list.innerHTML = visible.map(card).join("") || (query || sellerFilter
        ? '<div class="empty store-empty"><h3>No stores match your search</h3><p>Try another name, address, city, or specialty.</p><button type="button" class="ghost-btn" id="clearStoreSearch">Clear search</button></div>'
        : `<div class="empty store-empty"><h3>No stores added yet</h3>${permissions?.canAdd ? '<button type="button" class="primary-btn" data-store-add>Add the first store</button>' : ""}</div>`);
      map.setStores(visible, { empty: !stores.length && !loading && !loadError });
      if (selectedId) selectStore(selectedId);
    }

    async function load() {
      const version = ++loadVersion;
      loading = true;
      loadError = "";
      draw();
      try {
        const [loaded] = await Promise.all([request(ownListings ? "/mine" : ""), loadPermissions()]);
        if (version === loadVersion) stores = loaded;
      } catch {
        if (version === loadVersion) loadError = "Check your connection, make sure the server is running, and try again.";
      } finally {
        if (version === loadVersion) { loading = false; draw(); }
      }
    }

    function closeEditor() {
      editor.hidden = true;
      editor.removeAttribute("aria-labelledby");
      editor.replaceChildren();
      editing = null;
      map.stopPicking();
      map.setDraftLocation(null);
      find("#addStoreBtn")?.setAttribute("aria-expanded", "false");
    }

    function focusDirectory() {
      (find("#addStoreBtn") || find("#storeSearch")).focus({ preventScroll: true });
    }

    function validateCoordinates() {
      const form = find("#storeForm");
      const latitude = form.elements.latitude;
      const longitude = form.elements.longitude;
      const paired = Boolean(latitude.value) === Boolean(longitude.value);
      latitude.setCustomValidity(paired ? "" : "Enter both latitude and longitude, or leave both blank.");
      longitude.setCustomValidity(paired ? "" : "Enter both latitude and longitude, or leave both blank.");
      return paired;
    }

    function openEditor(store = null) {
      if (busy || !(store ? canManage(store) : permissions?.canAdd)) return;
      editing = store;
      map.stopPicking();
      map.setDraftLocation(store?.coordinates || null);
      const value = (key) => escape(store?.[key]);
      editor.innerHTML = `<h2 id="storeEditorTitle">${store ? "Edit store details" : "Add a store"}</h2>
        <p>Your saved listing is visible to everyone. You can edit or remove the stores you add. Fields marked * are required.</p>
        <form id="storeForm" class="store-form">
          <fieldset><legend>Store details</legend><div class="store-form-grid">
            <label>Store name *<input name="name" required maxlength="120" autocomplete="organization" value="${value("name")}" placeholder="Enter the store name"></label>
            <label>Specialties<input name="specialties" maxlength="420" value="${escape(store?.specialties.join(", ") || "")}" placeholder="Separate specialties with commas"><small>Up to 10 specialties, 40 characters each.</small></label>
            <label class="store-field-wide">About the store<textarea name="description" maxlength="1000" rows="3" placeholder="What can builders find at this store?">${value("description")}</textarea></label>
          </div></fieldset>
          <fieldset><legend>Address &amp; map pin</legend><div class="store-form-grid">
            <label class="store-field-wide">Full street / stall address *<textarea name="location" required maxlength="300" autocomplete="street-address" rows="2" placeholder="Stall or unit, building, and street">${value("location")}</textarea></label>
            <label>Barangay / district<input name="barangay" maxlength="100" autocomplete="address-level3" value="${value("barangay")}"></label>
            <label>City / municipality and province *<input name="city" required maxlength="100" autocomplete="address-level2" value="${value("city")}"></label>
            <p class="store-field-wide store-field-hint" id="storeCoordinateHint">A map pin is optional. Enter both coordinates or choose a point on the map. Directions use your written address.</p>
            <label>Latitude<input name="latitude" type="number" min="-90" max="90" step="any" value="${escape(store?.coordinates?.[0])}" aria-describedby="storeCoordinateHint"></label>
            <label>Longitude<input name="longitude" type="number" min="-180" max="180" step="any" value="${escape(store?.coordinates?.[1])}" aria-describedby="storeCoordinateHint"></label>
            <div class="store-field-wide store-form-actions"><button type="button" class="ghost-btn" id="pickStoreLocation" ${map.available ? "" : "disabled"}>Pick location on map</button><button type="button" class="ghost-btn" id="clearStoreLocation">Clear pin</button></div>
          </div></fieldset>
          <fieldset><legend>Contact &amp; opening hours</legend><div class="store-form-grid">
            <label>Store phone<input name="contactPhone" type="tel" maxlength="40" autocomplete="tel" value="${value("contactPhone")}"></label>
            <label>Store email<input name="contactEmail" type="email" maxlength="254" autocomplete="email" value="${value("contactEmail")}"></label>
            <label>Website / social page<input name="website" type="url" maxlength="500" value="${value("website")}" placeholder="https://" pattern="https?://.+"></label>
            <label>Opening hours<textarea name="hours" maxlength="300" rows="2" placeholder="Opening days and hours">${value("hours")}</textarea></label>
          </div></fieldset>
          <div class="store-form-actions"><button type="submit" class="primary-btn" id="saveStoreBtn">${store ? "Save changes" : "Save store"}</button><button type="button" class="ghost-btn" id="cancelStoreEditor">Cancel</button></div>
          <p id="storeEditorStatus" class="store-action-status" role="status" aria-live="polite"></p>
        </form>`;
      editor.setAttribute("aria-labelledby", "storeEditorTitle");
      editor.hidden = false;
      find("#addStoreBtn")?.setAttribute("aria-expanded", "true");
      actionStatus.textContent = "";
      const form = find("#storeForm");
      find("#cancelStoreEditor").addEventListener("click", () => { closeEditor(); focusDirectory(); });
      ["latitude", "longitude"].forEach((name) => {
        form.elements[name].addEventListener("input", validateCoordinates);
        form.elements[name].addEventListener("change", () => {
          if (validateCoordinates() && form.elements.latitude.validity.valid && form.elements.longitude.validity.valid) {
            map.setDraftLocation(form.elements.latitude.value === "" ? null : [Number(form.elements.latitude.value), Number(form.elements.longitude.value)]);
          }
        });
      });
      find("#clearStoreLocation").addEventListener("click", () => {
        form.elements.latitude.value = "";
        form.elements.longitude.value = "";
        validateCoordinates();
        map.stopPicking();
        map.setDraftLocation(null);
        find("#storeEditorStatus").textContent = "Map pin cleared. The address will still be used for directions.";
      });
      find("#pickStoreLocation").addEventListener("click", () => {
        map.startPicking();
        find("#storeEditorStatus").textContent = "";
        mapContainer.scrollIntoView({ block: "center", behavior: "instant" });
        mapContainer.focus({ preventScroll: true });
      });
      form.addEventListener("submit", save);
      editor.scrollIntoView({ block: "start", behavior: "instant" });
      form.elements.name.focus({ preventScroll: true });
    }

    async function save(event) {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget;
      validateCoordinates();
      if (!form.reportValidity()) return;
      const status = find("#storeEditorStatus");
      const body = Object.fromEntries(["name", "location", "barangay", "city", "description", "contactPhone", "contactEmail", "website", "hours"].map((key) => [key, form.elements[key].value.trim()]));
      body.specialties = form.elements.specialties.value.split(",").map((item) => item.trim()).filter(Boolean);
      body.coordinates = form.elements.latitude.value === "" ? null : [Number(form.elements.latitude.value), Number(form.elements.longitude.value)];
      if (editing) body.expectedRevision = editing.revision;
      const id = editing?.id;
      busy = true;
      map.stopPicking();
      const controls = [...form.querySelectorAll("input, textarea, button")];
      const disabled = controls.map((control) => control.disabled);
      controls.forEach((control) => { control.disabled = true; });
      status.textContent = "Saving store details…";
      try {
        const saved = await request(id ? `/${encodeURIComponent(id)}` : "", { method: id ? "PUT" : "POST", body: JSON.stringify(body) });
        // A read started before this save must not replace the new listing.
        loadVersion++;
        stores = [saved, ...stores.filter((store) => store.id !== saved.id)];
        loading = false;
        loadError = "";
        find("#storeSearch").value = "";
        closeEditor();
        selectedId = saved.id;
        actionStatus.textContent = id ? "Store details updated." : "Store added to the directory.";
      } catch (error) {
        if (!id && [401, 403].includes(error.status)) {
          permissionVersion++;
          setPermissions(null);
          actionStatus.textContent = error.message;
          return;
        }
        status.textContent = error.message;
        const field = form.elements[error.field === "coordinates" ? "latitude" : error.field];
        // Re-enable before focusing the invalid field.
        controls.forEach((control, index) => { control.disabled = disabled[index]; });
        field?.focus();
      } finally {
        busy = false;
        controls.forEach((control, index) => { control.disabled = disabled[index]; });
        draw();
        if (editor.hidden) focusDirectory();
      }
    }

    container.addEventListener("click", async (event) => {
      if (event.target.closest("#addStoreBtn, [data-store-add]")) {
        if (busy || !permissions?.canAdd) return;
        if (await loadPermissions()) openEditor();
        else if (permissions?.canAdd) actionStatus.textContent = "Could not confirm your seller access. Try again.";
        return;
      }
      if (event.target.closest("#retryStores")) await load();
      if (event.target.closest("#clearStoreSearch")) {
        clearSellerFilter();
        find("#storeSearch").value = "";
        draw();
        find("#storeSearch").focus();
      }
      const cardElement = event.target.closest("[data-store-id]");
      if (!cardElement) return;
      const store = stores.find((item) => item.id === cardElement.dataset.storeId);
      if (!store) return;
      if (event.target.closest(".store-map-btn")) selectStore(store.id, true);
      if (event.target.closest(".store-edit-btn")) openEditor(store);
      if (busy) return;
      if (event.target.closest(".store-delete-btn")) {
        cardElement.querySelector(".store-delete-confirm").hidden = false;
        cardElement.querySelector(".store-delete-yes").focus();
      }
      if (event.target.closest(".store-delete-no")) {
        cardElement.querySelector(".store-delete-confirm").hidden = true;
        cardElement.querySelector(".store-delete-btn").focus();
      }
      if (event.target.closest(".store-delete-yes")) {
        busy = true;
        cardElement.querySelectorAll("button").forEach((button) => { button.disabled = true; });
        actionStatus.textContent = "Removing store…";
        try {
          await request(`/${encodeURIComponent(store.id)}`, { method: "DELETE", body: JSON.stringify({ expectedRevision: store.revision }) });
          loadVersion++;
          stores = stores.filter((item) => item.id !== store.id);
          if (editing?.id === store.id) closeEditor();
          actionStatus.textContent = "Store removed from the directory.";
        } catch (error) { actionStatus.textContent = error.message; }
        finally { busy = false; draw(); focusDirectory(); }
      }
    });
    find("#storeSearch").addEventListener("input", draw);
    find("#showAllStores").addEventListener("click", () => {
      clearSellerFilter();
      selectedId = null;
      find("#storeSearch").value = "";
      draw();
    });
    if (account) window.addEventListener("focus", refreshPermissionsOnFocus);
    load();
  }

  window.GUNPLA_STORES = { mount };
})();
