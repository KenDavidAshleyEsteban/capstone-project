(() => {
  "use strict";

  function feedback(element, state, message) {
    element.dataset.feedback = state;
    element.textContent = message;
  }
  const uncertain = error => !error.status || error.status === 408 || error.status >= 500;

  // This client never persists purchases or balances. The authenticated API owns them.
  function create({ api, account, getAccount }) {
    function assertActive() {
      const active = getAccount();
      if (active?.id !== account?.id || active?.token !== account?.token) {
        const error = new Error("Account changed. Please try again.");
        error.code = "ACCOUNT_CHANGED";
        throw error;
      }
    }
    async function request(path, options = {}) {
      if (!account?.id || !account.token) throw new Error("Sign in again to load your account.");
      assertActive();
      try {
        const { responseType, ...fetchOptions } = options;
        const response = await fetch(`${api}/buyer${path}`, {
          ...fetchOptions,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.token}`, ...options.headers },
          cache: "no-store",
          signal: AbortSignal.timeout(15000)
        });
        const data = response.ok && responseType === "blob"
          ? await response.blob()
          : await response.json().catch(() => null);
        assertActive();
        if (!response.ok) {
          const error = new Error(data?.message || "Unable to complete this request.");
          error.code = data?.code;
          error.status = response.status;
          throw error;
        }
        if (!data) throw new Error("The server response was incomplete.");
        return data;
      } catch (error) {
        assertActive();
        throw error;
      }
    }
    const send = (path, body, method = "POST") => request(path, { method, body: JSON.stringify(body) });
    const recovery = redemptionRecovery(api, account?.id, assertActive, request, send);
    return {
      summary: () => request("/summary"),
      pendingReservations: () => request("/reservations/pending"),
      receiptQr: async (id) => {
        const blob = await request(`/receipts/${encodeURIComponent(id)}/qr`, { responseType: "blob" });
        return readImage(blob, (image) => {
          const canvas = document.createElement("canvas");
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          canvas.getContext("2d").drawImage(image, 0, 0);
          return canvas.toDataURL("image/png");
        });
      },
      rewards: () => request("/rewards"),
      storeRewards: () => request("/store/rewards"),
      createStoreReward: (data) => send("/store/rewards", data),
      updateStoreReward: (id, data) => send(`/store/rewards/${encodeURIComponent(id)}`, data, "PATCH"),
      archiveStoreReward: (id, version) => send(`/store/rewards/${encodeURIComponent(id)}`, { version }, "DELETE"),
      verifyReward: (code, confirm = false) => send("/store/redemptions/verify", { code, confirm }),
      verifyRewardQr: (token, confirm = false) => send("/store/redemptions/verify", { token, confirm }),
      rewardQr: id => request(`/redemptions/${encodeURIComponent(id)}/qr`),
      pickupStatus: id => request(`/redemptions/${encodeURIComponent(id)}/status`),
      reserve: (productId, requestId) => send("/reservations", { productId, quantity: 1, requestId }),
      reservations: () => request("/store/reservations"),
      updateReservation: (id, status) => send(`/reservations/${encodeURIComponent(id)}`, { status }, "PATCH"),
      claim: (token) => send("/claims", { token }),
      ...recovery
    };
  }

  function requestId() {
    return crypto.randomUUID();
  }

  // Persist only request identity and the quoted revision. Balances, pickup
  // codes and transaction outcomes always come from the authenticated server.
  function redemptionRecovery(api, buyerId, assertActive, request, send) {
    const key = `gunpla.pendingRedemptions.v1:${api}:${buyerId}`;
    const locked = work => window.navigator?.locks ? window.navigator.locks.request(key, work) : work();
    function pendingRedemptions() {
      assertActive();
      const raw = localStorage.getItem(key);
      const rows = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(rows) || rows.some(row => typeof row?.requestId !== "string" || !/^[\w-]{16,100}$/.test(row.requestId) ||
          typeof row.storeId !== "string" || typeof row.rewardId !== "string" || !Number.isSafeInteger(row.revision))) {
        throw new Error("Unable to read pending redemptions. Review your pickup history.");
      }
      return rows;
    }
    function save(rows) {
      assertActive();
      if (rows.length) localStorage.setItem(key, JSON.stringify(rows));
      else localStorage.removeItem(key);
    }
    function remove(id) {
      save(pendingRedemptions().filter(row => row.requestId !== id));
    }
    function verified(row, result) {
      if (!result?.redemption?.id || result.redemption.storeId !== row.storeId ||
          result.redemption.rewardId !== row.rewardId) throw new Error("Unable to verify the redemption response.");
      return { ...result, requestId: row.requestId };
    }
    async function lookup(row) {
      try {
        const result = await request(`/redemptions/by-request/${encodeURIComponent(row.requestId)}`);
        return { ...verified(row, result), recovered: true };
      } catch (error) {
        // A 404 does not rule out a request still committing on another connection.
        if (error.status === 404 && error.code === "REDEMPTION_NOT_FOUND") return null;
        throw error;
      }
    }
    return {
      pendingRedemptions,
      checkRedemption: row => locked(() => lookup(row)),
      acknowledgeRedemption: id => locked(() => remove(id)),
      redeem: (reward, retryId) => locked(async () => {
        const rows = pendingRedemptions();
        const previous = rows.find(row => row.storeId === reward.storeId && row.rewardId === reward.id);
        for (const row of rows) {
          const result = await lookup(row);
          if (result) return result;
        }
        // A different tab may have resolved this intent while the dialog was open.
        if (retryId !== previous?.requestId) throw new Error("Your pending redemption changed. Refresh rewards to check it.");
        const row = { storeId: reward.storeId, rewardId: reward.id, revision: reward.revision,
          requestId: previous?.requestId || requestId() };
        save([row, ...rows.filter(item => item !== previous)]);
        try {
          return verified(row, await send("/redemptions", row));
        } catch (error) {
          // Only a definitive business rejection can release a failed attempt.
          if ([400, 404, 409].includes(error.status)) remove(row.requestId);
          throw error;
        }
      })
    };
  }

  async function readImage(blob, read) {
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      try { await image.decode(); }
      catch { throw new Error("Unable to open the QR image. Try a PNG or JPEG image."); }
      return read(image);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function createQrReader() {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    return (source, width, height, maxSize) => {
      if (!context || typeof window.jsQR !== "function") throw new Error("QR reader unavailable. Reload the page to try again.");
      if (!width || !height) return null;
      const scale = Math.min(1, maxSize / Math.max(width, height));
      const targetWidth = Math.max(1, Math.round(width * scale));
      const targetHeight = Math.max(1, Math.round(height * scale));
      if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
        canvas.width = targetWidth;
        canvas.height = targetHeight;
      }
      context.clearRect(0, 0, targetWidth, targetHeight);
      context.drawImage(source, 0, 0, targetWidth, targetHeight);
      const pixels = context.getImageData(0, 0, targetWidth, targetHeight);
      return window.jsQR(pixels.data, targetWidth, targetHeight, { inversionAttempts: "attemptBoth" })?.data;
    };
  }

  async function decodeImage(file, readQr, kind = "receipt") {
    if (file.type && !file.type.startsWith("image/")) throw new Error(`Choose an image containing a ${kind} QR code.`);
    if (file.size > 15 * 1024 * 1024) throw new Error("Choose a QR image up to 15 MB.");
    const value = await readImage(file, (image) => readQr(image, image.naturalWidth, image.naturalHeight, 1800));
    if (!value) throw new Error(kind === "receipt" ? "No QR code found. Try a clearer image or download the QR from Receipts." : "No QR code found. Ask the buyer to show a clearer reward QR.");
    return value;
  }

  // Callers recognize their own token format and decide how to verify it.
  function bindQrScanner({ video, preview, status, start, stop, fileInput, active, clearScan, found, kind }) {
    const readQr = createQrReader();
    const wrongCode = `That code is not a Gunpla Hub ${kind} QR.`;
    const fallback = kind === "reward"
      ? "Upload the reward QR image or enter the buyer’s manual pickup code."
      : "Upload a saved QR image from Receipts.";
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let stream = null;
    let frame = null;
    let generation = 0;
    let lastScan = 0;
    let readingFile = false;

    function stopCamera() {
      // Invalidate delayed permission responses, video.play() and image decodes.
      generation++;
      readingFile = false;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      stream?.getTracks().forEach(track => track.stop());
      stream = null;
      video.srcObject = null;
      preview.hidden = true;
      start.hidden = false;
      stop.hidden = true;
    }
    function current(attempt) {
      if (attempt !== generation || listeners.signal.aborted) return false;
      if (active() && !document.hidden) return true;
      stopCamera();
      return false;
    }
    function pause() {
      if (stop.hidden && !readingFile) return;
      stopCamera();
      feedback(status, "warning", `Scan paused. Restart the camera when ready. ${fallback}`);
    }
    function scan(time) {
      if (!stream || !current(generation)) return;
      if (video.readyState >= 2 && time - lastScan >= 180) {
        lastScan = time;
        try {
          const value = readQr(video, video.videoWidth, video.videoHeight, 1000);
          if (value) {
            if (found(value)) { stopCamera(); return; }
            const hint = `${wrongCode} Keep the ${kind} QR in view.`;
            if (status.textContent !== hint) feedback(status, "warning", hint);
          }
        } catch (error) {
          stopCamera();
          feedback(status, "error", error.message);
          return;
        }
      }
      frame = requestAnimationFrame(scan);
    }

    start.addEventListener("click", async () => {
      if (!active() || document.hidden || start.hidden) return;
      stopCamera();
      clearScan();
      if (!window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== "function") {
        const reason = window.isSecureContext ? "Camera access is unavailable." : "Camera access requires HTTPS or localhost.";
        feedback(status, "warning", `${reason} ${fallback}`);
        return;
      }
      if (typeof window.jsQR !== "function") {
        feedback(status, "error", "QR reader unavailable. Reload the page to try again.");
        return;
      }
      const attempt = generation;
      start.hidden = true;
      stop.hidden = false;
      feedback(status, "pending", "Waiting for camera permission…");
      try {
        const camera = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false
        });
        if (!current(attempt)) {
          camera.getTracks().forEach(track => track.stop());
          return;
        }
        stream = camera;
        camera.getVideoTracks()[0]?.addEventListener("ended", () => {
          if (stream !== camera) return;
          stopCamera();
          feedback(status, "warning", `Camera disconnected. Reconnect it and try again. ${fallback}`);
        }, { once: true });
        video.srcObject = camera;
        preview.hidden = false;
        await video.play();
        if (!current(attempt)) return;
        feedback(status, "pending", `Point the camera at the ${kind} QR code.`);
        lastScan = 0;
        frame = requestAnimationFrame(scan);
      } catch (error) {
        if (!current(attempt)) return;
        stopCamera();
        let reason = "Camera could not start. Try again.";
        if (error.name === "NotAllowedError" || error.name === "SecurityError") {
          reason = "Camera permission blocked. Allow camera access in your site or device settings, then try again.";
        } else if (error.name === "NotFoundError" || error.name === "OverconstrainedError") {
          reason = "No compatible camera found. Check the connected camera and try again.";
        } else if (error.name === "NotReadableError" || error.name === "AbortError") {
          reason = "Camera unavailable. Close other apps using the camera and try again.";
        }
        feedback(status, "error", `${reason} ${fallback}`);
      }
    }, options);
    stop.addEventListener("click", () => {
      stopCamera();
      feedback(status, "warning", "Camera stopped.");
    }, options);
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files[0];
      if (!file || !active() || document.hidden) return;
      fileInput.value = "";
      stopCamera();
      clearScan();
      const attempt = generation;
      readingFile = true;
      feedback(status, "pending", "Reading QR image…");
      try {
        const value = await decodeImage(file, readQr, kind);
        if (!current(attempt)) return;
        readingFile = false;
        if (!found(value)) feedback(status, "error", wrongCode);
      } catch (error) {
        if (!current(attempt)) return;
        readingFile = false;
        feedback(status, "error", error.message);
      }
    }, options);
    document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); }, options);
    window.addEventListener("pagehide", pause, options);
    return {
      stopCamera,
      destroy() {
        listeners.abort();
        stopCamera();
        clearScan();
      }
    };
  }

  window.GUNPLA_BUYER = { create, requestId, createQrReader, decodeImage, bindQrScanner, feedback, uncertain };
})();
