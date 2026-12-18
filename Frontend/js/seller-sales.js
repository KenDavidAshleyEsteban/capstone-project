(() => {
  'use strict';
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const money = (value) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(value);
  const requestId = () => window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}-sale`;
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

  async function record(api, token, body) {
    let response;
    let data;
    try {
      response = await fetch(`${api}/sales`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      data = await response.json();
    } catch { /* Losing the receipt does not tell us whether the sale was recorded. */ }
    if (response?.ok && data?.id && Number.isFinite(data.amount)) return data;
    if (response?.status >= 400 && response.status < 500 && response.status !== 408) {
      throw new Error(data?.message || 'Check the sale details and try again.');
    }
    // The sales API rejects stock deductions before writing on standalone MongoDB.
    if (response?.status === 503 && body.deductStock && data?.message?.includes('replica set')) {
      throw new Error('Stock deductions are unavailable. Ask an administrator to enable inventory updates before recording this sale.');
    }
    throw Object.assign(new Error('Sale unconfirmed. Retry this same sale to get its receipt without recording it twice. Keep this page open.'), { uncertain: true });
  }

  function mount({ container, products, receipts, api, token, onSaved }) {
    if (!container) return;
    container.innerHTML = `<div class="seller-panel-head"><div><p class="kicker">Completed sales</p><h2 id="sellerSalesTitle">Record a sale</h2><p>Enter a completed purchase to update sales analytics and predictions. Reservations are counted separately.</p></div></div>
      <form class="seller-sale-form" id="sellerSaleForm">
        <label class="sale-product">Product<select id="saleProduct" required></select></label>
        <label>Quantity<input id="saleQuantity" type="number" min="1" max="1000000" step="1" value="1" aria-describedby="saleStockHint" required></label>
        <label>Unit price (PHP)<input id="saleUnitPrice" type="number" min="0" max="10000000" step="0.01" required></label>
        <label>Sale date<input id="saleDate" type="date" min="2000-01-01" max="${today()}" value="${today()}" required></label>
        <label class="sale-stock-toggle"><input id="saleDeductStock" type="checkbox" checked>Deduct quantity from current stock</label>
        <p id="saleStockHint" class="seller-note" role="status"></p>
        <div class="sale-submit"><strong id="saleTotal" aria-live="polite"></strong><button type="submit" class="primary-btn" aria-describedby="sellerSaleStatus">Save completed sale</button></div>
      </form>
      <p id="sellerSaleStatus" role="status"></p>
      <p class="seller-note">If you already deducted stock for this sale, clear the stock checkbox.</p>
      <h3>Sale history · last 28 days</h3>
      <div class="seller-sale-history">${receipts.slice(0, 10).map((receipt) => `<article><div><strong>${escape(receipt.items)}</strong><small>${escape(receipt.date)} · ${escape(receipt.id)}</small></div><strong>${money(receipt.amount)}</strong></article>`).join('') || '<div class="empty">No completed sales recorded for this store yet.</div>'}</div>
      ${receipts.length > 10 ? `<p class="seller-note">Showing the 10 most recent receipts; analytics include all ${receipts.length} sales in this period.</p>` : ''}`;
    const form = container.querySelector('#sellerSaleForm');
    const byId = (id) => container.querySelector(`#${id}`);
    const picker = byId('saleProduct');
    const qty = byId('saleQuantity');
    const price = byId('saleUnitPrice');
    const deduct = byId('saleDeductStock');
    const hint = byId('saleStockHint');
    const status = byId('sellerSaleStatus');
    const submit = form.querySelector('button[type=submit]');
    const fields = form.querySelectorAll('input, select');
    const selectedProduct = () => products.find((item) => item._id === picker.value);
    const feedback = (state, message) => {
      status.dataset.feedback = state;
      status.textContent = message;
    };
    const id = requestId();
    let pending;
    const update = () => {
      if (pending) return;
      const product = selectedProduct();
      const quantity = qty.valueAsNumber;
      const shortage = product && deduct.checked && qty.validity.valid && quantity > product.stock;
      submit.disabled = !product || Boolean(shortage);
      if (shortage || !product) hint.dataset.feedback = 'warning';
      else delete hint.dataset.feedback;
      if (!product) hint.textContent = products.length ? 'Choose a product from your updated catalog.' : 'Add a catalog product before recording sales.';
      else if (shortage) hint.textContent = product.stock ? `Only ${product.stock} available. Reduce the quantity or check your stock.` : 'Out of stock. Check inventory before deducting units.';
      else if (!deduct.checked) hint.textContent = `Stock stays at ${product.stock} after this sale.`;
      else hint.textContent = `${product.stock} available` + (qty.validity.valid ? ` · ${product.stock - quantity} left after this sale` : '');
      const total = Math.round(price.valueAsNumber * 100) * quantity / 100;
      byId('saleTotal').textContent = product && qty.validity.valid && price.validity.valid ? `Total: ${money(total)}` : 'Enter quantity and price.';
    };
    function sync() {
      if (pending) return;
      const initialize = picker.disabled || !picker.options.length;
      const selected = picker.value;
      picker.replaceChildren(...products.map((product) => new Option(`${product.name} (${product.id})`, product._id)));
      if (!products.length) picker.add(new Option('No products in your catalog', ''));
      // Never switch a partially entered sale to another product during a stock refresh.
      if (!initialize) picker.value = selected;
      if (initialize || !selectedProduct()) price.value = selectedProduct()?.price ?? '';
      picker.disabled = !products.length;
      update();
    }
    picker.addEventListener('change', () => {
      price.value = selectedProduct()?.price ?? '';
      update();
    });
    byId('saleDate').addEventListener('change', () => {
      deduct.checked = byId('saleDate').value === today();
      update();
    });
    form.addEventListener('input', () => {
      if (status.dataset.feedback === 'error') feedback('', '');
      update();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled || !form.reportValidity()) return;
      // A retry must repeat the exact request even if the first attempt sold the last kit.
      pending ||= { requestId: id, type: 'product', productId: picker.value, quantity: qty.valueAsNumber,
        unitPrice: price.valueAsNumber, date: byId('saleDate').value, deductStock: deduct.checked };
      form.dataset.saving = 'true';
      fields.forEach((field) => { field.disabled = true; });
      submit.disabled = true;
      submit.setAttribute('aria-busy', 'true');
      submit.textContent = 'Saving sale…';
      feedback('pending', pending.deductStock ? 'Recording the sale and deducting stock…' : 'Recording the sale with stock unchanged…');
      try {
        const sale = await record(api, token, pending);
        if (!form.isConnected) return;
        submit.textContent = 'Sale recorded';
        const receipt = `Sale ${sale.id} recorded · ${money(sale.amount)}.`;
        feedback('success', receipt);
        try { await onSaved(sale); }
        catch { feedback('warning', receipt + ' Reload the dashboard to refresh your history. Do not record this sale again.'); }
      } catch (error) {
        feedback(error.uncertain ? 'warning' : 'error', error.message);
        submit.textContent = error.uncertain ? 'Retry same sale' : 'Save completed sale';
        submit.disabled = false;
        if (!error.uncertain) {
          pending = null;
          fields.forEach((field) => { field.disabled = false; });
          sync();
        }
      } finally {
        form.dataset.saving = 'false';
        submit.removeAttribute('aria-busy');
      }
    });
    sync();
    return { sync };
  }
  window.GUNPLA_SALES = { mount, record, requestId, today };
})();
