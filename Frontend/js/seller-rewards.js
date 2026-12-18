(() => {
  "use strict";

  const { feedback, uncertain } = window.GUNPLA_BUYER;

  function mountPickup(container, client, escapeHtml) {
    container.innerHTML = `
      <h3>Verify a reward pickup</h3>
      <p>Scan the buyer’s reward QR, check the details, then confirm the handoff once.</p>
      <p>Buyers have seven days to collect. After the deadline, unused rewards release held stock and all points return to the buyer’s wallet for this store.</p>
      <fieldset id="rewardScanControls" aria-label="Scan reward QR">
        <div class="reward-actions">
          <button id="rewardCameraStart" class="primary-btn" type="button">Scan pickup QR</button>
          <button id="rewardCameraStop" class="ghost-btn" type="button" hidden>Stop camera</button>
          <label class="ghost-btn reward-upload">Upload QR image<input id="rewardScanFile" type="file" accept="image/*"></label>
        </div>
        <div id="rewardCameraPreview" hidden>
          <video id="rewardScanVideo" playsinline muted aria-label="Reward camera preview"></video>
        </div>
        <p id="rewardScanStatus" role="status"></p>
      </fieldset>
      <form class="reward-actions" id="rewardPickupForm">
        <label>Or use a manual pickup code<input required id="rewardPickupCode" autocomplete="off" spellcheck="false"
          placeholder="Enter the buyer’s 24-character code" maxlength="26"></label>
        <button class="ghost-btn" type="submit">Verify code</button>
      </form>
      <div id="rewardPickupResult" role="status" aria-atomic="true"></div>`;
    const form = container.querySelector("form");
    const code = form.querySelector("input");
    const submit = form.querySelector("button");
    const result = container.querySelector("#rewardPickupResult");
    const controls = container.querySelector("#rewardScanControls");
    const scanStatus = container.querySelector("#rewardScanStatus");
    const account = window.GUNPLA_SESSION.currentAccount();
    const active = () => container.isConnected && window.GUNPLA_SESSION.currentAccount()?.token === account.token;
    let deadlineTimer;
    function clearPreview() {
      clearTimeout(deadlineTimer);
      result.replaceChildren();
    }
    function pickupMessage(state, message) {
      const notice = document.createElement("p");
      feedback(notice, state, message);
      result.replaceChildren(notice);
    }
    const scanner = window.GUNPLA_BUYER.bindQrScanner({
      kind: "reward", active, status: scanStatus,
      video: container.querySelector("#rewardScanVideo"), preview: container.querySelector("#rewardCameraPreview"),
      start: container.querySelector("#rewardCameraStart"), stop: container.querySelector("#rewardCameraStop"),
      fileInput: container.querySelector("#rewardScanFile"),
      clearScan() { code.value = ""; clearPreview(); },
      found(value) {
        if (!value.startsWith("ghr1.")) return false;
        verify(value, false, true);
        return true;
      }
    });
    code.addEventListener("input", () => {
      scanner.stopCamera();
      scanStatus.textContent = "";
      clearPreview();
    });
    async function verify(value, confirm, qr = false) {
      if (!active() || controls.disabled) return;
      clearPreview();
      controls.disabled = code.disabled = submit.disabled = true;
      if (!qr && !confirm) submit.setAttribute("aria-busy", "true");
      scanStatus.textContent = "";
      pickupMessage("pending", confirm ? "Confirming pickup… Wait before handing over the reward." : "Checking pickup status…");
      try {
        const { redemption, serverTime } = await (qr ? client.verifyRewardQr(value, confirm) : client.verifyReward(value, confirm));
        if (!active()) return;
        if (!redemption?.id || (confirm && redemption.status !== "Collected")) throw new Error("Unexpected pickup response.");
        const label = escapeHtml(redemption.title);
        const reference = escapeHtml(redemption.id.slice(-8).toUpperCase());
        if (redemption.status === "Collected") {
          pickupMessage(confirm ? "success" : "warning", confirm
            ? `Pickup confirmed for ${redemption.title}. Hand over one reward. This code is now used.`
            : `${redemption.title} was already collected. Do not issue it again.`);
          result.append(`Ref #${reference} · ${new Date(redemption.collectedAt).toLocaleString()}`);
          if (!confirm) result.append(" If the handoff was interrupted, check with your team.");
          code.value = "";
          return;
        }
        const deadline = Date.parse(redemption.collectBy);
        const remaining = deadline - (serverTime ? Date.parse(serverTime) : Date.now());
        function closePickup() {
          if (!active()) return;
          code.value = "";
          pickupMessage("warning", `Pickup deadline passed · #${reference}. Do not issue ${redemption.title}.`);
          if (redemption.refundedAt) {
            result.append(`${redemption.cost.toLocaleString()} points refunded on ${new Date(redemption.refundedAt).toLocaleString()}.`);
          } else if (redemption.status === "Refund pending") {
            result.append("Refund pending. The buyer can check their reward history for updates.");
          } else {
            result.append("Verify the manual code again to check the final pickup or refund status.");
          }
        }
        if (["Expired", "Refund pending"].includes(redemption.status) || remaining <= 0) return closePickup();
        if (redemption.status !== "Ready for pickup" || !Number.isFinite(remaining)) {
          pickupMessage("error", "Unable to verify the pickup deadline. Do not issue this reward.");
          return;
        }
        result.innerHTML = `<p data-feedback="warning">Verified for this store · #${reference}. Confirm pickup before handing over the reward.</p>
          <dl class="transaction-summary">
            <div><dt>Reward</dt><dd>${label}</dd></div>
            <div><dt>Redeemed</dt><dd>${escapeHtml(redemption.date)} · ${redemption.cost.toLocaleString()} pts</dd></div>
            <div><dt>Collect by (local time)</dt><dd>${new Date(deadline).toLocaleString()}</dd></div>
          </dl>
          <p>${escapeHtml(redemption.description)}</p>
          <div class="reward-actions">
            <button type="button" id="confirmRewardPickup" class="primary-btn">Confirm pickup</button>
            <button type="button" id="cancelRewardPickup" class="ghost-btn">Cancel</button>
          </div>`;
        const expiresAt = Date.now() + remaining;
        deadlineTimer = setTimeout(closePickup, remaining);
        result.querySelector("#confirmRewardPickup").addEventListener("click", () => {
          if (Date.now() >= expiresAt) return closePickup();
          verify(value, true, qr);
        });
        result.querySelector("#cancelRewardPickup").addEventListener("click", () => {
          code.value = "";
          clearPreview();
        });
      } catch (cause) {
        if (!active() || cause.code === "ACCOUNT_CHANGED") return;
        if (uncertain(cause)) {
          pickupMessage("warning", confirm
            ? "Pickup may have been recorded. Check the status before handing over the reward."
            : "We couldn’t check this pickup. Keep the reward until you can verify it.");
          const actions = document.createElement("div");
          actions.className = "reward-actions";
          actions.innerHTML = '<button type="button" id="checkRewardPickup" class="ghost-btn">Check pickup status</button>';
          // Read the original code again. Never repeat a confirmation on a lost response.
          actions.firstElementChild.addEventListener("click", () => verify(value, false, qr));
          result.append(actions);
        } else {
          pickupMessage(cause.status === 409 || cause.status === 410 ? "warning" : "error", cause.message);
        }
      } finally {
        controls.disabled = code.disabled = submit.disabled = false;
        submit.removeAttribute("aria-busy");
      }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      scanner.stopCamera();
      if (!code.disabled) verify(code.value.trim(), false);
    });
    return scanner;
  }

  function mount({ container, pickup, client, escapeHtml }) {
    const scanner = mountPickup(pickup, client, escapeHtml);
    container.innerHTML = `
      <p id="sellerRewardStatus" role="status"></p>
      <p id="sellerRewardError" role="alert" tabindex="-1"></p>
      <button type="button" class="ghost-btn" id="checkStoreRewards" hidden>Check saved rewards</button>
      <fieldset id="rewardControls" aria-labelledby="sellerRewardsTitle">
        <div id="rewardOverview">
          <div class="reward-actions">
            <button type="button" class="primary-btn" id="addStoreReward" disabled>Add reward</button>
            <button type="button" class="ghost-btn" id="refreshStoreRewards">Refresh stock</button>
          </div>
          <div class="seller-reward-list"></div>
        </div>
        <div id="rewardEditorPanel"></div>
      </fieldset>`;
    const get = id => container.querySelector(`#${id}`);
    const overview = get("rewardOverview");
    const list = overview.querySelector(".seller-reward-list");
    const panel = get("rewardEditorPanel");
    const controls = get("rewardControls");
    const status = get("sellerRewardStatus");
    const error = get("sellerRewardError");
    const check = get("checkStoreRewards");
    let rewards = [], products = [];

    function card(reward) {
      const product = reward.productId && products.find(item => item.id === reward.productId);
      const unavailable = reward.productId && (!product || !["Available", "Low Stock"].includes(product.status));
      const stock = reward.stock;
      const mode = reward.productId
        ? (product ? `Shared with ${product.name} (${product.sku})` : "Linked product missing")
        : (stock === null ? "Unlimited" : "Dedicated reward stock");
      let stockLabel = "";
      if (unavailable && (!product || product.status !== "Out of Stock")) stockLabel = "Unavailable";
      else if (stock === 0) stockLabel = "Sold out";
      else if (stock !== null) stockLabel = `${stock <= 5 ? "Low stock · " : ""}${stock.toLocaleString()} left`;
      const title = escapeHtml(reward.title);
      return `<article class="seller-reward-card" data-id="${escapeHtml(reward.id)}" data-enabled="${reward.enabled}">
        <div class="reward-actions"><span class="pill ${reward.enabled ? "green" : ""}">${reward.enabled ? "Enabled" : "Paused"}</span>
          <strong>${reward.cost.toLocaleString()} pts</strong></div>
        <h3>${title}</h3>
        <p>${escapeHtml(reward.description)}</p>
        <div class="reward-stock">
          ${stockLabel ? `<b class="${unavailable || stock === 0 ? "reward-unavailable" : ""}">${stockLabel}</b>` : ""}
          <span>${escapeHtml(mode)}</span>
          <small>${reward.template ? "Starter reward" : "Custom reward"} · ${reward.redeemed.toLocaleString()} redeemed</small>
        </div>
        <div class="reward-actions">
          <button type="button" class="ghost-btn reward-edit" aria-label="Edit ${title}">Edit</button>
          <button type="button" class="ghost-btn reward-toggle" aria-label="${reward.enabled ? "Pause" : "Enable"} ${title}">${reward.enabled ? "Pause" : "Enable"}</button>
          ${reward.template ? "" : `<button type="button" class="ghost-btn destructive reward-archive" aria-label="Archive ${title}">Archive</button>`}
        </div>
      </article>`;
    }

    function showList(focus) {
      overview.hidden = false;
      panel.replaceChildren();
      error.textContent = "";
      if (focus) focus.focus();
    }

    async function request(send, { button, pending, saved, focusId } = {}) {
      if (check.disabled || (controls.disabled && button !== check)) return;
      controls.disabled = check.disabled = true;
      button?.setAttribute("aria-busy", "true");
      error.textContent = "";
      feedback(status, "pending", pending || "Loading rewards and stock…");
      try {
        const data = await send();
        if (!container.isConnected) return;
        if (!Array.isArray(data?.rewards) || !Array.isArray(data?.products)) throw new Error("Incomplete reward list.");
        rewards = data.rewards;
        products = data.products;
        list.innerHTML = rewards.map(card).join("");
        get("addStoreReward").disabled = false;
        showList();
        check.hidden = true;
        if (button === check) {
          feedback(status, "warning", "List refreshed. Review the saved rewards before making another change.");
        } else {
          feedback(status, "success", saved || (button ? "Stock refreshed." : ""));
        }
        controls.disabled = false;
        if (button && document.activeElement === document.body) {
          const row = [...list.children].find(item => item.dataset.id === focusId);
          const fallback = button === get("refreshStoreRewards") ? button : get("addStoreReward");
          (row?.querySelector(".reward-edit") || fallback).focus();
        }
      } catch (cause) {
        if (!container.isConnected || cause.code === "ACCOUNT_CHANGED") return;
        status.textContent = "";
        if (saved && uncertain(cause)) {
          // Creating a reward is not idempotent. Require a fresh read before any further writes.
          check.hidden = false;
          feedback(error, "warning", "Your change may have saved. Check the reward list before making another change.");
        } else if (uncertain(cause)) {
          feedback(error, "error", check.hidden
            ? "We couldn’t load rewards. Choose Refresh stock to try again."
            : "We couldn’t verify the change. Check saved rewards again when you’re connected.");
        } else {
          const hint = cause.status === 409 && overview.hidden ? " Cancel editing to refresh stock." : "";
          feedback(error, "error", cause.message + hint);
        }
        if (button && document.activeElement === document.body) error.focus();
      } finally {
        button?.removeAttribute("aria-busy");
        check.disabled = false;
        controls.disabled = !check.hidden;
      }
    }

    function openPanel(origin, content) {
      overview.hidden = true;
      status.textContent = error.textContent = "";
      panel.innerHTML = content;
      get("cancelStoreReward").addEventListener("click", () => showList(origin));
    }

    function confirmArchive(origin, reward) {
      openPanel(origin, `
        <h3>Archive ${escapeHtml(reward.title)}?</h3>
        <p>This permanently removes the reward from your catalog. Existing pickups keep their original deadlines.</p>
        <div class="reward-actions">
          <button class="ghost-btn" id="cancelStoreReward" type="button">Cancel</button>
          <button class="primary-btn destructive" id="confirmRewardArchive" type="button">Archive reward</button>
        </div>`);
      get("cancelStoreReward").focus();
      get("confirmRewardArchive").addEventListener("click", event =>
        request(() => client.archiveStoreReward(reward.id, reward.version), {
          button: event.currentTarget, pending: "Archiving reward…", saved: `Reward archived. ${reward.title} was removed from your offers.`
        }));
    }

    function edit(origin, reward) {
      openPanel(origin, `
        <form id="sellerRewardForm" aria-labelledby="rewardEditorHeading">
          <h3 id="rewardEditorHeading">${reward ? "Edit reward" : "Add reward"}</h3>
          <label>Reward title<input id="rewardTitle" required maxlength="100" value="${escapeHtml(reward?.title || "")}"></label>
          <label>Points required<input id="rewardCost" type="number" required min="1" max="1000000" step="1" value="${reward?.cost ?? ""}"></label>
          <label class="reward-wide">Description<textarea id="rewardDescription" required maxlength="500" rows="2">${escapeHtml(reward?.description || "")}</textarea></label>
          <label>Stock source<select id="rewardMode">
            <option value="limited">Dedicated units or slots</option>
            <option value="product">Shared catalog product</option>
            <option value="unlimited">Unlimited</option>
          </select></label>
          <label>Units or slots remaining<input id="rewardStock" type="number" min="0" max="1000000" step="1" required
            value="${reward?.productId ? "" : reward?.stock ?? ""}"></label>
          <label>Catalog product<select id="rewardProduct" required>
            <option value="">Choose a product</option>
            ${products.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} (${escapeHtml(item.sku)}) · ${item.stock} left · ${escapeHtml(item.status)}</option>`).join("")}
          </select></label>
          <p class="reward-wide" id="rewardStockHint"></p>
          <label class="reward-wide reward-active"><input id="rewardEnabled" type="checkbox" ${reward?.enabled ? "checked" : ""}>Enable for buyers</label>
          <div class="reward-wide reward-actions">
            <button class="primary-btn" id="saveStoreReward" type="submit">Save reward</button>
            <button class="ghost-btn" id="cancelStoreReward" type="button">Cancel</button>
          </div>
        </form>`);
      const mode = get("rewardMode");
      const stock = get("rewardStock");
      const link = get("rewardProduct");
      mode.value = reward?.productId ? "product" : reward?.stock === null ? "unlimited" : "limited";
      link.value = reward?.productId || "";
      function updateMode() {
        stock.parentElement.hidden = stock.disabled = mode.value !== "limited";
        link.parentElement.hidden = link.disabled = mode.value !== "product";
        const hint = {
          limited: "Each redemption uses one unit or slot. Edit the remaining count to restock.",
          product: products.length ? "Each redemption uses one catalog unit. Update stock in Products." : "Add a product to your catalog before linking this reward.",
          unlimited: "Redemptions have no quantity limit and do not deduct catalog stock."
        }[mode.value];
        get("rewardStockHint").textContent = reward?.stock != null && !reward.productId
          ? hint + " To change the stock source, wait until all pickups holding dedicated stock are collected or expire."
          : hint;
      }
      updateMode();
      mode.addEventListener("change", updateMode);
      get("rewardTitle").focus();
      get("sellerRewardForm").addEventListener("submit", event => {
        event.preventDefault();
        const data = {
          title: get("rewardTitle").value.trim(),
          description: get("rewardDescription").value.trim(),
          cost: get("rewardCost").valueAsNumber,
          enabled: get("rewardEnabled").checked,
          stock: mode.value === "limited" ? stock.valueAsNumber : null,
          productId: mode.value === "product" ? link.value : null
        };
        const send = reward
          ? () => client.updateStoreReward(reward.id, { ...data, version: reward.version })
          : () => client.createStoreReward(data);
        request(send, {
          button: get("saveStoreReward"), focusId: reward?.id,
          pending: reward ? "Saving reward changes…" : "Creating reward…",
          saved: `Reward ${reward ? "updated" : "created"}. ${data.title} · ${data.cost.toLocaleString()} pts · ${data.enabled ? "Enabled" : "Paused"}`
        });
      });
    }

    get("addStoreReward").addEventListener("click", event => edit(event.currentTarget));
    check.addEventListener("click", () => request(client.storeRewards, { button: check, pending: "Checking saved rewards…" }));
    get("refreshStoreRewards").addEventListener("click", event =>
      request(client.storeRewards, { button: event.currentTarget, pending: "Refreshing stock…" }));
    list.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (!button || controls.disabled) return;
      const reward = rewards.find(item => item.id === button.closest("article").dataset.id);
      if (button.classList.contains("reward-edit")) edit(button, reward);
      if (button.classList.contains("reward-archive")) confirmArchive(button, reward);
      if (button.classList.contains("reward-toggle")) {
        request(() => client.updateStoreReward(reward.id, { enabled: !reward.enabled, version: reward.version }), {
          button, focusId: reward.id, pending: reward.enabled ? "Pausing reward…" : "Enabling reward…",
          saved: `Reward ${reward.enabled ? "paused" : "enabled"}. ${reward.title}`
        });
      }
    });
    request(client.storeRewards);
    return {
      destroy: scanner.destroy,
      // Reuse the existing stock poll. Reload details only when inventory or
      // offers changed, and leave unsaved edits and archive prompts alone.
      sync(snapshot, versions) {
        if (!versions || !container.isConnected || overview.hidden || controls.disabled) return;
        const saved = new Map(rewards.filter(r => r.version > 0).map(r => [r.id, r.version]));
        const catalog = new Map(products.map(product => [product.id, product]));
        const changed = versions.length !== saved.size || versions.some(r => r.version !== saved.get(r.id));
        const productsChanged = snapshot.length !== catalog.size || snapshot.some(item => {
          const previous = catalog.get(item._id);
          return !previous || item.stock !== previous.stock || item.status !== previous.status ||
            item.name !== previous.name || item.id !== previous.sku;
        });
        if (changed || productsChanged) request(client.storeRewards);
      }
    };
  }
  window.GUNPLA_SELLER_REWARDS = { mount };
})();
