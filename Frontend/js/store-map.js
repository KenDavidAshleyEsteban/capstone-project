(() => {
  "use strict";

  const cityCenter = [16.412, 120.596];
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
  const hasCoordinates = (store) => Array.isArray(store.coordinates)
    && store.coordinates.length === 2
    && store.coordinates.every(Number.isFinite)
    && Math.abs(store.coordinates[0]) <= 90
    && Math.abs(store.coordinates[1]) <= 180;

  function links(store) {
    const address = encodeURIComponent(store.mapLocation || [store.location, store.barangay, store.city].filter(Boolean).join(", "));
    return {
      map: `https://www.google.com/maps/search/?api=1&query=${address}`,
      directions: `https://www.google.com/maps/dir/?api=1&destination=${address}`,
      streetView: hasCoordinates(store)
        ? `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${encodeURIComponent(store.coordinates.join(","))}`
        : null
    };
  }

  function create({ container, status, cancelButton, onSelect, onLocationPick, onLocationCancel }) {
    const L = window.L;
    const unavailable = {
      available: false,
      setStores() {},
      selectStore() {},
      showStores() {},
      startPicking() {},
      stopPicking() {},
      setDraftLocation() {}
    };

    if (!L) {
      container.classList.add("store-map-unavailable");
      container.textContent = "The interactive map could not load. You can still explore each store using its map, directions, and Street View links below.";
      status.textContent = "Check your internet connection and refresh to load the interactive map.";
      return unavailable;
    }

    const map = L.map(container, { scrollWheelZoom: false }).setView(cityCenter, 13);
    const markers = L.featureGroup().addTo(map);
    const markersById = new Map();
    const hint = "Drag to explore, use + / − to zoom, or select a store pin. Street View opens nearby imagery when available.";
    let visibleStores = [];
    let emptyDirectory = false;
    let picking = false;
    let draftMarker = null;
    const failedTiles = new Set();
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ghost-btn";
    retry.id = "retryStoreMap";
    retry.setAttribute("aria-controls", container.id);
    retry.textContent = "Retry map";
    retry.hidden = true;
    status.after(retry);
    const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    });

    function updateStatus() {
      const instructions = picking
        ? "Tap a location or use the arrow keys to move the map. Press Enter to place the pin at the center, or Escape to cancel."
        : !visibleStores.length
          ? emptyDirectory
            ? "No store locations have been added yet."
            : "No store locations to display."
          : !markersById.size
            ? "These stores have no map coordinates yet. Use their map or directions links below."
            : hint;
      const message = failedTiles.size
        ? "Some map details could not load. " + (picking
          ? "Check the coordinates before saving. " + instructions
          : "Use the store addresses and directions below.")
        : instructions;
      if (status.textContent !== message) status.textContent = message;
      retry.hidden = !failedTiles.size;
    }

    // A successful tile elsewhere in the viewport cannot resolve an existing gap.
    tiles.on("tileerror", ({ tile }) => {
      if (!tile.isConnected) return;
      failedTiles.add(tile);
      if (failedTiles.size === 1) updateStatus();
    });
    tiles.on("tileunload", ({ tile }) => {
      if (failedTiles.delete(tile) && !failedTiles.size) updateStatus();
    });
    retry.addEventListener("click", () => {
      container.focus();
      // Redraw just the imagery, keeping the current view, pins and editor draft.
      tiles.redraw();
      status.textContent = "Retrying map…";
    });
    tiles.on("load", updateStatus);
    tiles.addTo(map);

    function showStores() {
      map.closePopup();
      if (markersById.size) {
        map.fitBounds(markers.getBounds(), { padding: [44, 44], maxZoom: 15, animate: false });
      } else {
        map.setView(cityCenter, 13, { animate: false });
      }
    }

    function setStores(stores, { empty = false } = {}) {
      visibleStores = stores;
      emptyDirectory = empty;
      markers.clearLayers();
      markersById.clear();
      stores.filter(hasCoordinates).forEach((store) => {
        const urls = links(store);
        const marker = L.marker(store.coordinates, {
          title: store.name,
          alt: `${store.name}, ${store.location}. Submitted store location.`
        });
        marker.bindPopup(`
          <div class="store-map-popup">
            <strong>${escapeHtml(store.name)}</strong>
            <p>${escapeHtml([store.location, store.barangay, store.city].filter(Boolean).join(", "))}</p>
            <small>Submitted location; confirm the shop address before visiting.</small>
            <a href="${escapeHtml(urls.map)}" target="_blank" rel="noopener noreferrer">Open in Google Maps ↗</a>
            <a href="${escapeHtml(urls.directions)}" target="_blank" rel="noopener noreferrer">Directions to this store ↗</a>
            <a href="${escapeHtml(urls.streetView)}" target="_blank" rel="noopener noreferrer">Street View nearby ↗</a>
          </div>`, { maxWidth: 280 });
        marker.on("click", () => onSelect(store.id));
        marker.addTo(markers);
        markersById.set(store.id, marker);
      });
      if (draftMarker) map.setView(draftMarker.getLatLng(), map.getZoom(), { animate: false });
      else showStores();
      updateStatus();
    }

    function selectStore(id) {
      const marker = markersById.get(id);
      if (!marker) return;
      map.setView(marker.getLatLng(), 16, { animate: false });
      marker.openPopup();
    }

    function stopPicking() {
      picking = false;
      cancelButton.hidden = true;
      container.classList.remove("is-picking");
      updateStatus();
    }

    function startPicking() {
      picking = true;
      cancelButton.hidden = false;
      container.classList.add("is-picking");
      updateStatus();
    }

    function setDraftLocation(coordinates) {
      if (draftMarker) { draftMarker.remove(); draftMarker = null; }
      if (!hasCoordinates({ coordinates })) return;
      draftMarker = L.marker(coordinates, { opacity: 0.6, title: "Unsaved store location", alt: "Unsaved store location" })
        .bindTooltip("Unsaved store location").addTo(map);
      map.setView(coordinates, 16, { animate: false });
    }

    function pickLocation(point) {
      if (!picking) return;
      stopPicking();
      onLocationPick?.([point.lat, point.lng]);
    }

    function cancelPicking() {
      if (!picking) return;
      stopPicking();
      onLocationCancel?.();
    }

    cancelButton.addEventListener("click", cancelPicking);
    map.on("click", event => pickLocation(event.latlng));
    container.addEventListener("keydown", event => {
      if (!picking) return;
      // Leaflet markers, popup links and zoom controls have their own Enter action.
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelPicking();
      } else if (event.key === "Enter" && event.target === container) {
        event.preventDefault();
        pickLocation(map.getCenter());
      }
    });

    return { available: true, setStores, selectStore, showStores, startPicking, stopPicking, setDraftLocation };
  }

  window.GUNPLA_STORE_MAP = { create, links, hasCoordinates };
})();
