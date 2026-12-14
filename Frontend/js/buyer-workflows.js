(() => {
  "use strict";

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
          : await response.json().catch(() => ({}));
        assertActive();
        if (!response.ok) {
          const error = new Error(data.message || "Unable to complete this request. Please try again.");
          error.code = data.code;
          error.status = response.status;
          throw error;
        }
        return data;
      } catch (error) {
        assertActive();
        throw error;
      }
    }
    const send = (path, body, method = "POST") => request(path, { method, body: JSON.stringify(body) });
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
      redeem: (storeId, rewardId, requestId, revision) => send("/redemptions", { storeId, rewardId, requestId, revision })
    };
  }

  function requestId() {
    return crypto.randomUUID();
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
      status.textContent = "Scan paused. Start the camera again or upload a QR image.";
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
            if (status.textContent !== hint) status.textContent = hint;
          }
        } catch (error) {
          stopCamera();
          status.textContent = error.message;
          return;
        }
      }
      frame = requestAnimationFrame(scan);
    }

    start.addEventListener("click", async () => {
      if (!active() || document.hidden || start.hidden) return;
      stopCamera();
      clearScan();
      if (!navigator.mediaDevices?.getUserMedia) {
        const reason = window.isSecureContext ? "Camera access is unavailable." : "Camera access requires HTTPS or localhost.";
        status.textContent = `${reason} Upload a saved ${kind} QR image.`;
        return;
      }
      if (typeof window.jsQR !== "function") {
        status.textContent = "QR reader unavailable. Reload the page to try again.";
        return;
      }
      const attempt = generation;
      start.hidden = true;
      stop.hidden = false;
      status.textContent = "Waiting for camera permission…";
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
          status.textContent = "Camera disconnected. Start it again or upload a QR image.";
        }, { once: true });
        video.srcObject = camera;
        preview.hidden = false;
        await video.play();
        if (!current(attempt)) return;
        status.textContent = `Point the camera at the ${kind} QR code.`;
        lastScan = 0;
        frame = requestAnimationFrame(scan);
      } catch {
        if (!current(attempt)) return;
        stopCamera();
        status.textContent = "Camera access failed. Allow camera access or upload a QR image.";
      }
    }, options);
    stop.addEventListener("click", () => {
      stopCamera();
      status.textContent = "Camera stopped.";
    }, options);
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files[0];
      if (!file || !active() || document.hidden) return;
      fileInput.value = "";
      stopCamera();
      clearScan();
      const attempt = generation;
      readingFile = true;
      status.textContent = "Reading QR image…";
      try {
        const value = await decodeImage(file, readQr, kind);
        if (!current(attempt)) return;
        readingFile = false;
        if (!found(value)) status.textContent = wrongCode;
      } catch (error) {
        if (!current(attempt)) return;
        readingFile = false;
        status.textContent = error.message;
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

  window.GUNPLA_BUYER = { create, requestId, createQrReader, decodeImage, bindQrScanner };
})();
