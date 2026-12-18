(() => {
  "use strict";
  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  let context;
  const fields = [
    ['title', 'Event name', 'text', 160], ['type', 'Event type', 'text', 60], ['description', 'Description', 'textarea', 3000],
    ['date', 'Event date', 'date'], ['startTime', 'Start time · Philippine time', 'time'], ['endTime', 'End time · Philippine time', 'time'],
    ['venue', 'Venue name', 'text', 160], ['address', 'Full venue address', 'text', 300],
    ['fee', 'Fee per person (PHP; 0 = free)', 'number'], ['capacity', 'Maximum attendees (1–10,000)', 'number'],
    ['organizer', 'Organizer', 'text', 160], ['contactEmail', 'Organizer email', 'email', 200], ['contactPhone', 'Organizer phone', 'text', 40],
    ['audience', 'Who can attend', 'text', 500], ['registrationDeadline', 'Registration deadline (until end of day)', 'date'], ['registrationUrl', 'Additional organizer registration link', 'url', 1000],
    ['agenda', 'Program (one item per line)', 'list'], ['bring', 'What to bring (one item per line)', 'list'], ['included', 'Included materials (one item per line)', 'list'],
    ['accessibility', 'Accessibility', 'textarea', 1000], ['rules', 'Event rules', 'textarea', 2000], ['cancellationPolicy', 'Cancellation / refund policy', 'textarea', 2000]
  ];

  function mount(options) { context = options; }

  function confirmCancellation(title) {
    return window.confirm(`Cancel “${title}”? The listing will be marked cancelled. New RSVPs will close and existing RSVPs will be kept.`);
  }

  function edit(event = {}) {
    if (!context) return;
    const { container, request, onSaved, onClose } = context;
    const heading = context.standalone ? "h1" : "h2";
    container.innerHTML = `<section class="event-editor" aria-labelledby="eventEditorTitle">
      <${heading} id="eventEditorTitle">${event.id ? "Edit event" : "Add event"}</${heading}>
      <p>Publish only confirmed information. Confirmed events require a complete schedule, venue/address, organizer, fee, and capacity before RSVPs can open. One RSVP reserves one seat; fees are arranged with the organizer.</p>
      <form id="eventForm" class="event-form">
        <label>Status<select name="status"><option value="sample">Sample · RSVP closed</option><option value="confirmed">Confirmed</option><option value="cancelled">Cancelled · RSVP closed</option></select></label>
        ${fields.map(([key, label, type, max]) => {
          const value = type === "list" ? (event[key] || []).join("\n") : event[key] ?? "";
          return `<label class="${["textarea", "list"].includes(type) ? "event-field-wide" : ""}">${label}${["textarea", "list"].includes(type)
            ? `<textarea name="${key}" ${max ? `maxlength="${max}"` : "maxlength=9300"}>${escape(value)}</textarea>`
            : `<input name="${key}" type="${type}" value="${escape(value)}" ${max ? `maxlength="${max}"` : ""} ${type === "number" ? `min="${key === "fee" ? 0 : 1}" max="${key === "fee" ? 1000000 : 10000}" step="${key === "fee" ? '.01' : 1}"` : ""} />`}</label>`;
        }).join("")}
        <div class="event-editor-actions"><button class="primary-btn" type="submit">Save event</button><button class="ghost-btn" type="button" id="closeEventEditor">Close editor</button></div>
        <p id="eventEditorStatus" class="event-action-status" role="status"></p>
      </form></section>`;
    const form = container.querySelector("form");
    const status = container.querySelector("#eventEditorStatus");
    form.elements.status.value = event.status || "sample";
    const updateRequired = () => {
      const confirmed = form.elements.status.value === "confirmed";
      for (const key of ['title', 'type', 'description']) form.elements[key].required = true;
      for (const key of ['date', 'startTime', 'endTime', 'venue', 'address', 'organizer', 'fee', 'capacity']) form.elements[key].required = confirmed;
    };
    form.elements.status.addEventListener("change", updateRequired);
    updateRequired();
    container.querySelector("#closeEventEditor").addEventListener("click", onClose || (() => container.replaceChildren()));
    form.addEventListener("submit", async (submit) => {
      submit.preventDefault();
      if (form.dataset.saving || !form.reportValidity()) return;
      if (event.id && event.status !== "cancelled" && form.elements.status.value === "cancelled" && !confirmCancellation(event.title)) return;
      form.dataset.saving = "true";
      const body = { status: form.elements.status.value };
      for (const [key, , type] of fields) {
        const value = form.elements[key].value.trim();
        body[key] = type === "list" ? value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
          : type === "number" ? value === "" ? null : Number(value) : value;
      }
      if (event.id) body.expectedRevision = event.revision;
      const buttons = [...form.querySelectorAll("button")];
      buttons.forEach((button) => { button.disabled = true; });
      status.textContent = "Saving event…";
      try {
        const saved = await request(event.id ? `/${encodeURIComponent(event.id)}` : "", { method: event.id ? "PUT" : "POST", body: JSON.stringify(body) });
        await onSaved(saved, event);
      } catch (error) { status.textContent = error.message; }
      finally {
        delete form.dataset.saving;
        buttons.forEach((button) => { button.disabled = false; });
      }
    });
    container.scrollIntoView({ block: "start", behavior: "instant" });
    form.elements.title.focus();
  }

  function sellerEventCard(event, index) {
    const { dateLabel, timeLabel } = window.GUNPLA_EVENTS;
    const times = [timeLabel(event.startTime), timeLabel(event.endTime)].filter(Boolean).join(" – ");
    const schedule = [dateLabel(event.date), times, event.venue].filter(Boolean).join(" · ");
    const labels = { confirmed: "Confirmed", sample: "Sample", cancelled: "Cancelled" };
    return `<article class="info-card seller-event" aria-labelledby="sellerEventTitle${index}">
      <div>
        <div class="event-badges">
          <span class="pill ${event.status === "cancelled" ? "red" : "yellow"}">${labels[event.status]}</span>
          <span class="event-status">${event.attendeeCount} going</span>
        </div>
        <h2 id="sellerEventTitle${index}">${escape(event.title)}</h2>
        <p>${escape(schedule)}</p>
      </div>
      <div class="event-editor-actions">
        <button class="primary-btn event-edit" type="button">Edit event</button>
        ${event.status === "cancelled" ? "" : '<button class="ghost-btn destructive event-cancel" type="button">Cancel event</button>'}
      </div>
    </article>`;
  }

  function mountSeller({ container, api, account }) {
    const request = window.GUNPLA_EVENTS.createRequest(api, account);
    const createEvent = () => edit({ status: "confirmed", organizer: account.storeName });
    mount({
      container, request, standalone: true,
      onClose: () => showEvents(),
      onSaved(saved, original) {
        const action = original.id ? "updated" : "published";
        return showEvents(`${saved.title} ${action}.`);
      }
    });

    async function cancelEvent(event) {
      if (!confirmCancellation(event.title)) return;
      const status = container.querySelector("#sellerEventStatus");
      const buttons = container.querySelectorAll("button");
      buttons.forEach(button => { button.disabled = true; });
      status.textContent = "Cancelling event…";
      try {
        const saved = await request(`/${encodeURIComponent(event.id)}`, {
          method: "PUT",
          body: JSON.stringify({ status: "cancelled", expectedRevision: event.revision })
        });
        await showEvents(`${saved.title} cancelled.`);
      } catch (error) {
        buttons.forEach(button => { button.disabled = false; });
        status.textContent = error.message;
        status.focus();
      }
    }

    async function showEvents(message = "", openFirstForm = false) {
      container.innerHTML = `<div class="section-head">
          <h1>My events</h1>
          <button class="primary-btn" type="button" id="newEvent" disabled>Create event</button>
        </div>
        <p class="event-action-status" id="sellerEventStatus" role="status" tabindex="-1">${escape(message)}</p>
        <div class="event-list" aria-busy="true">Loading your events…</div>`;
      const list = container.querySelector(".event-list");
      const create = container.querySelector("#newEvent");
      create.addEventListener("click", createEvent);
      if (message) container.querySelector("#sellerEventStatus").focus();
      try {
        const { events } = await request("/mine");
        if (openFirstForm && !events.length) return createEvent();
        list.innerHTML = events.map(sellerEventCard).join("") || '<p class="empty">You haven’t created any events yet.</p>';
        list.querySelectorAll(".seller-event").forEach((card, index) => {
          card.querySelector(".event-edit").addEventListener("click", () => edit(events[index]));
          card.querySelector(".event-cancel")?.addEventListener("click", () => cancelEvent(events[index]));
        });
      } catch (error) {
        list.innerHTML = `<div class="empty" role="alert"><p>${escape(error.message)}</p>
          <button type="button" class="ghost-btn">Reload events</button></div>`;
        list.querySelector("button").addEventListener("click", () => showEvents(message));
      } finally {
        create.disabled = false;
        list.setAttribute("aria-busy", "false");
      }
    }

    return showEvents("", true);
  }

  window.GUNPLA_EVENT_MANAGER = { mount, edit, mountSeller };
})();
