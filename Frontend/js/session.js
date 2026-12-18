(() => {
  "use strict";

  const accountKey = "gunpla.account.v1";
  const tokenKey = "token";
  const frontend = new URL("../", document.currentScript.src);
  const sellerHome = "seller-dashboard.html";
  const sellerUrl = new URL(sellerHome, frontend);
  const sellerDocument = location.pathname === sellerUrl.pathname;
  // The public domains serve static files on Vercel. Render hosts their API.
  const production = ["https://www.gunplahub.live", "https://gunplahub.live"].includes(location.origin);
  const liveServer = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
    && ["5500", "5501"].includes(location.port);
  const defaultApi = location.protocol === "file:" || liveServer
    ? "http://localhost:5000/api"
    : production ? "https://capstone-project-35cd.onrender.com/api" : `${location.origin}/api`;
  const configuredApi = typeof window.GUNPLA_API_URL === "string" ? window.GUNPLA_API_URL.trim() : "";
  const api = (configuredApi || defaultApi).replace(/\/+$/, "");
  const root = document.documentElement;
  let account = null;
  let expiresAt = 0;
  let redirecting = false;

  function storedToken() {
    try {
      const saved = JSON.parse(localStorage.getItem(accountKey));
      if (typeof saved?.token === "string" && saved.token) return saved.token;
    } catch { /* Older sessions may only have the token key. */ }
    return localStorage.getItem(tokenKey);
  }

  function tokenExpiry(token) {
    try {
      const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const { id, exp } = JSON.parse(atob(payload));
      return id && Number.isFinite(exp) ? exp * 1000 : 0;
    } catch {
      return 0;
    }
  }

  function clear() {
    account = null;
    localStorage.removeItem(accountKey);
    localStorage.removeItem(tokenKey);
  }

  function currentAccount() {
    if (!account || account.token !== storedToken()) return null;
    if (expiresAt <= Date.now()) {
      clear();
      return null;
    }
    return account;
  }

  function accept(token, user, expiry) {
    if (!user?.id || !["buyer", "seller", "admin"].includes(user.role) || expiry <= Date.now()) {
      throw new Error("The server returned an invalid session. Please sign in again.");
    }
    account = { ...user, token, id: String(user.id) };
    expiresAt = expiry;
    return account;
  }

  function save({ token, user }) {
    const accepted = accept(token, user, tokenExpiry(token));
    localStorage.setItem(accountKey, JSON.stringify(accepted));
    localStorage.setItem(tokenKey, token);
    return accepted;
  }

  function enforceRoute() {
    if (currentAccount()?.role !== "seller" || (sellerDocument && location.pathname === sellerUrl.pathname)) return true;
    root.dataset.routeAccess = "pending";
    if (!redirecting) {
      redirecting = true;
      location.replace(sellerUrl.href);
    }
    return false;
  }

  async function showSessionError() {
    if (document.readyState === "loading") {
      await new Promise(resolve => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
    }
    const notice = document.createElement("section");
    notice.id = "sessionError";
    notice.className = "container";
    notice.innerHTML = `<div class="info-card dark"><p role="alert">Unable to check your session. Try again or sign out.</p>
      <div class="access-actions"><button class="primary-btn" type="button">Try again</button>
      <button class="ghost-btn" type="button">Sign out</button></div></div>`;
    const [retry, signOut] = notice.querySelectorAll("button");
    retry.addEventListener("click", () => location.reload());
    signOut.addEventListener("click", () => {
      clear();
      location.replace(frontend.href);
    });
    document.body.append(notice);
    root.dataset.routeAccess = "error";
    return false;
  }

  async function checkPage() {
    const token = storedToken();
    if (token) {
      const expiry = tokenExpiry(token);
      if (expiry <= Date.now()) {
        clear();
      } else {
        root.dataset.routeAccess = "pending";
        try {
          const response = await fetch(`${api}/auth/session`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
            signal: AbortSignal.timeout(10000)
          });
          const data = response.status === 200 ? await response.json() : null;
          if (token !== storedToken()) return checkPage();
          if (response.status === 401 || expiry <= Date.now()) clear();
          else if (response.ok) accept(token, data?.user, expiry);
          else return showSessionError();
        } catch {
          if (token !== storedToken()) return checkPage();
          return showSessionError();
        }
      }
    }

    if (!enforceRoute()) return false;
    delete root.dataset.routeAccess;
    return true;
  }

  // Keep cached documents hidden until a new load checks the active session.
  window.addEventListener("pagehide", () => { root.dataset.routeAccess = "pending"; });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== localStorage || ![null, accountKey, tokenKey].includes(event.key)) return;
    root.dataset.routeAccess = "pending";
    location.reload();
  });
  window.addEventListener("popstate", enforceRoute);
  window.addEventListener("hashchange", enforceRoute);
  window.navigation?.addEventListener("currententrychange", enforceRoute);

  window.GUNPLA_SESSION = { api, sellerHome, currentAccount, clear, save, enforceRoute, ready: checkPage() };
})();
