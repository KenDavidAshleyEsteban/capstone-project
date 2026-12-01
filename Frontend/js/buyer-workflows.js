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
      reserve: (productId, requestId) => send("/reservations", { productId, quantity: 1, requestId }),
      reservations: () => request("/store/reservations"),
      updateReservation: (id, status) => send(`/reservations/${encodeURIComponent(id)}`, { status }, "PATCH"),
      claim: (token) => send("/claims", { token }),
      redeem: (rewardId, requestId) => send("/redemptions", { rewardId, requestId })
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

  async function decodeImage(file, readQr) {
    if (file.type && !file.type.startsWith("image/")) throw new Error("Choose an image containing your receipt QR code.");
    if (file.size > 15 * 1024 * 1024) throw new Error("Choose a QR image up to 15 MB.");
    const value = await readImage(file, (image) => readQr(image, image.naturalWidth, image.naturalHeight, 1800));
    if (!value) throw new Error("No QR code found. Try a clearer image or download the QR from Receipts.");
    return value;
  }

  window.GUNPLA_BUYER = { create, requestId, createQrReader, decodeImage };
})();
