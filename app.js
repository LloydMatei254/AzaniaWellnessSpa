"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const coverFlowObservers = new WeakMap();
let site = null;
let adminSignedIn = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function formatPrice(price) {
  return `KES ${Number(price).toLocaleString("en-KE")}`;
}

function formatTime(time) {
  const [hours, minutes] = time.split(":").map(Number);
  const suffix = hours >= 12 ? "pm" : "am";
  return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${suffix}`;
}

function localDateString(date = new Date()) {
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 10);
}

function safeExternalUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function renderServices() {
  const grid = $("#service-grid");
  const selector = $("#booking-service");
  if (!site) return;
  if (grid) grid.innerHTML = site.services.map((service, index) => `
    <article class="service-card">
      <div class="service-image">
        <img src="${escapeHtml(service.image)}" alt="${escapeHtml(service.imageAlt || service.name)}" loading="lazy">
        <span class="service-index">0${index + 1}</span>
      </div>
      <div class="service-content">
        <span class="service-category">${escapeHtml(service.category)}</span>
        <h3>${escapeHtml(service.name)}</h3>
        <p class="service-description">${escapeHtml(service.description)}</p>
        <div class="service-bottom">
          <span class="service-price">From ${formatPrice(service.price)}</span>
          <span class="service-duration">${escapeHtml(service.duration)} min</span>
          <a class="service-book" href="/booking?service=${encodeURIComponent(service.id)}">Reserve ↗</a>
        </div>
      </div>
    </article>`).join("");

  if (!selector) return;
  const previous = selector.value;
  selector.innerHTML = `<option value="">Select a treatment</option>${site.services.map((service) =>
    `<option value="${escapeHtml(service.id)}">${escapeHtml(service.name)} · ${formatPrice(service.price)}</option>`
  ).join("")}`;
  if (site.services.some((service) => service.id === previous)) selector.value = previous;
}

function renderOffers() {
  const list = $("#offer-list");
  if (!list || !site) return;
  if (!site.promotions.length) {
    list.innerHTML = `<p class="offer-empty">Our seasonal packages and special offers will be shared here soon. Ask us what’s in season.</p>`;
    return;
  }
  list.innerHTML = site.promotions.map((offer) => `
    <article class="offer-card">
      <strong>${escapeHtml(offer.title)}</strong>
      <p>${escapeHtml(offer.description)}</p>
      ${offer.price ? `<span>${escapeHtml(offer.price)}</span>` : ""}
    </article>`).join("");
}

const EXTRA_GALLERY_IMAGES = [
  {
    id: "gallery-oil-ritual",
    title: "A moment to unwind",
    wordmark: "Restore",
    alt: "A relaxing massage ritual with warm oils",
    image: "https://images.unsplash.com/photo-1519823551278-64ac92734fb1?auto=format&fit=crop&w=1200&q=85"
  },
  {
    id: "gallery-self-care",
    title: "A little time for you",
    wordmark: "Unwind",
    alt: "A woman enjoying a quiet moment of self-care",
    image: "https://images.unsplash.com/photo-1515377905703-c4788e51af15?auto=format&fit=crop&w=1200&q=85"
  }
];

function getGalleryEntries() {
  const entries = [
    ...site.gallery.map((image) => ({
      id: image.id,
      title: image.caption,
      wordmark: image.caption.split(/\s+/).slice(0, 2).join(" "),
      alt: image.alt,
      image: image.image
    })),
    ...site.services.map((service) => ({
      id: service.id,
      title: service.name,
      wordmark: service.category,
      alt: service.imageAlt || service.name,
      image: service.image
    })),
    ...EXTRA_GALLERY_IMAGES
  ];
  const uniqueImages = new Set();
  return entries.filter((entry) => {
    const imageKey = entry.image.split("?")[0];
    if (uniqueImages.has(imageKey)) return false;
    uniqueImages.add(imageKey);
    return true;
  }).slice(0, 10);
}

function renderCoverFlow(root, entries) {
  if (!root || !entries.length) return;
  coverFlowObservers.get(root)?.disconnect();
  const count = entries.length;
  root.innerHTML = `
    <div class="cover-flow-stage" tabindex="0" role="group" aria-roledescription="carousel" aria-label="Cover flow carousel">
      ${entries.map((entry, index) => `
        <button class="cover-flow-card" type="button" data-cover-index="${index}" aria-label="Show image ${index + 1}: ${escapeHtml(entry.title)}" aria-pressed="${index === 0}">
          <img src="${escapeHtml(entry.image)}" alt="${escapeHtml(entry.alt)}" loading="${index === 0 ? "eager" : "lazy"}" draggable="false">
          <span class="cover-flow-caption">
            <span class="cover-flow-index">${String(index + 1).padStart(2, "0")} / ${String(count).padStart(2, "0")}</span>
            <strong>${escapeHtml(entry.title)}</strong>
          </span>
        </button>`).join("")}
    </div>
    <div class="cover-flow-controls">
      <button class="cover-flow-control" type="button" data-cover-step="-1" aria-label="Previous gallery image"><span aria-hidden="true">←</span></button>
      <span class="cover-flow-position" aria-live="polite">01 / ${String(count).padStart(2, "0")}</span>
      <button class="cover-flow-control" type="button" data-cover-step="1" aria-label="Next gallery image"><span aria-hidden="true">→</span></button>
    </div>`;

  const stage = root.querySelector(".cover-flow-stage");
  const cards = Array.from(root.querySelectorAll(".cover-flow-card"));
  const position = root.querySelector(".cover-flow-position");
  let activeIndex = 0;
  let pointerStartX = null;
  let suppressClickUntil = 0;

  function activate(index) {
    activeIndex = (index + count) % count;
    const cardWidth = cards[0].getBoundingClientRect().width;
    const spacing = Math.min(stage.clientWidth * 0.3, cardWidth * 0.76);
    cards.forEach((card, cardIndex) => {
      let offset = cardIndex - activeIndex;
      if (offset > count / 2) offset -= count;
      if (offset < -count / 2) offset += count;
      const distance = Math.abs(offset);
      const scale = Math.max(0.62, 1 - distance * 0.085);
      card.style.transform = `translate(-50%, -50%) translateX(${offset * spacing}px) translateZ(${-distance * 52}px) rotateY(${offset * -17}deg) scale(${scale})`;
      card.style.zIndex = String(count - distance);
      card.style.opacity = distance > 4 ? "0" : distance > 2 ? "0.68" : "1";
      card.style.visibility = distance > 4 ? "hidden" : "visible";
      card.style.pointerEvents = distance > 4 ? "none" : "auto";
      card.tabIndex = distance <= 2 ? 0 : -1;
      card.setAttribute("aria-pressed", String(cardIndex === activeIndex));
    });
    position.textContent = `${String(activeIndex + 1).padStart(2, "0")} / ${String(count).padStart(2, "0")}`;
  }

  root.querySelectorAll("[data-cover-step]").forEach((button) => {
    button.addEventListener("click", () => activate(activeIndex + Number(button.dataset.coverStep)));
  });
  cards.forEach((card, index) => {
    card.addEventListener("click", () => {
      if (Date.now() < suppressClickUntil) return;
      activate(index);
    });
  });
  stage.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      activate(activeIndex + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      activate(activeIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      activate(0);
    } else if (event.key === "End") {
      event.preventDefault();
      activate(count - 1);
    }
  });
  stage.addEventListener("pointerdown", (event) => {
    pointerStartX = event.clientX;
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener("pointerup", (event) => {
    if (pointerStartX === null) return;
    const delta = event.clientX - pointerStartX;
    pointerStartX = null;
    if (Math.abs(delta) > 40) {
      suppressClickUntil = Date.now() + 250;
      activate(activeIndex + (delta < 0 ? 1 : -1));
    }
  });
  stage.addEventListener("pointercancel", () => { pointerStartX = null; });
  const resizeObserver = new ResizeObserver(() => activate(activeIndex));
  resizeObserver.observe(stage);
  coverFlowObservers.set(root, resizeObserver);
  activate(0);
}

function renderGallery() {
  const gallery = $("#gallery-grid");
  if (!site) return;
  if (gallery) gallery.innerHTML = site.gallery.map((image, index) => `
      <figure class="gallery-item${index === 0 ? " gallery-wide" : ""}">
        <img src="${escapeHtml(image.image)}" alt="${escapeHtml(image.alt)}" loading="lazy">
        <figcaption>${escapeHtml(image.caption)}</figcaption>
      </figure>`).join("");

  const accordion = $("#space-accordion");
  const entries = getGalleryEntries();
  if (accordion) {
    const accordionEntries = entries.slice();
    while (accordionEntries.length < 5) accordionEntries.push(entries[accordionEntries.length % entries.length]);
    accordion.innerHTML = accordionEntries.slice(0, 5).map((entry, index) => `
    <button class="space-accordion-card${index === 0 ? " is-active" : ""}" type="button" data-space-card="${index}" aria-label="Show gallery image ${index + 1}: ${escapeHtml(entry.title)}" aria-pressed="${index === 0}">
      <span class="space-accordion-photo"><img src="${escapeHtml(entry.image)}" alt="" loading="lazy"></span>
      <span class="space-accordion-vertical" aria-hidden="true">${escapeHtml(entry.wordmark)}</span>
      <span class="space-accordion-content">
        <span class="space-accordion-index">0${index + 1} / 05</span>
        <span class="space-accordion-meta">
          <span class="space-accordion-title">${escapeHtml(entry.title)}</span>
          <span class="space-accordion-view" aria-hidden="true">View <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M8 7h9v9"/></svg></span>
        </span>
      </span>
    </button>`).join("");

    if (!accordion.dataset.interactionsBound) {
      function activateCard(card) {
        accordion.querySelectorAll(".space-accordion-card").forEach((item) => {
          const active = item === card;
          item.classList.toggle("is-active", active);
          item.setAttribute("aria-pressed", String(active));
        });
      }
      accordion.addEventListener("pointerover", (event) => {
        const card = event.target.closest(".space-accordion-card");
        if (card && event.pointerType !== "touch") activateCard(card);
      });
      accordion.addEventListener("focusin", (event) => {
        const card = event.target.closest(".space-accordion-card");
        if (card) activateCard(card);
      });
      accordion.addEventListener("click", (event) => {
        const card = event.target.closest(".space-accordion-card");
        if (card) activateCard(card);
      });
      accordion.dataset.interactionsBound = "true";
    }
  }
  renderCoverFlow($("#gallery-cover-flow"), entries);
}

function renderContact() {
  if (!site) return;
  const location = site.contact.location || "Contact the spa for directions";
  const address = $("#contact-address");
  if (address) address.textContent = location;
  const mapQuery = encodeURIComponent(location);
  const map = $(".map-wrap iframe");
  if (map) map.src = `https://www.google.com/maps?q=${mapQuery}&output=embed`;
  const directions = $(".map-directions");
  if (directions) directions.href = `https://www.google.com/maps/search/?api=1&query=${mapQuery}`;
  const phone = $("#contact-phone");
  const contactLinks = [];
  if (site.contact.phone) {
    const tel = site.contact.phone.replace(/[^\d+]/g, "");
    contactLinks.push(`<a href="tel:${escapeHtml(tel)}">${escapeHtml(site.contact.phone)}</a>`);
  }
  if (site.contact.whatsapp) {
    const whatsappNumber = site.contact.whatsapp.replace(/\D/g, "");
    if (whatsappNumber) contactLinks.push(`<a href="https://wa.me/${escapeHtml(whatsappNumber)}" target="_blank" rel="noopener noreferrer">WhatsApp</a>`);
  }
  if (phone) phone.innerHTML = contactLinks.length ? contactLinks.join(" · ") : "Contact details coming soon";
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dayLabels = (site.hours.days || []).slice().sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((day) => weekdays[day]);
  const hours = $("#contact-hours");
  if (hours) hours.textContent = dayLabels.length
    ? `${dayLabels[0]}–${dayLabels[dayLabels.length - 1]} · ${formatTime(site.hours.open)}–${formatTime(site.hours.close)}`
    : "Please check with the spa";
  const socials = [
    ["Instagram", site.contact.instagram],
    ["Facebook", site.contact.facebook],
    ["TikTok", site.contact.tiktok]
  ].filter(([, url]) => safeExternalUrl(url));
  const socialLinks = $("#social-links");
  if (socialLinks) socialLinks.innerHTML = socials.map(([name, url]) =>
    `<a href="${escapeHtml(safeExternalUrl(url))}" target="_blank" rel="noopener noreferrer">${name} ↗</a>`
  ).join("");
}

function renderSite() {
  if (!site) return;
  const about = $("#about-copy");
  if (about) about.textContent = site.about;
  const pricingNote = $("#pricing-note");
  if (pricingNote) pricingNote.hidden = !site.pricesAreIndicative;
  renderServices();
  renderOffers();
  renderGallery();
  renderContact();
  loadAvailability();
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers },
    credentials: "same-origin"
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("The server returned an unreadable response. Please try again.");
  }
  if (!response.ok) throw new Error(payload.error || "Something went wrong. Please try again.");
  return payload;
}

async function loadAvailability() {
  const serviceSelect = $("#booking-service");
  const dateInput = $("#booking-date");
  const timeSelect = $("#booking-time");
  if (!serviceSelect || !dateInput || !timeSelect) return;
  const serviceId = serviceSelect.value;
  const date = dateInput.value;
  if (!serviceId || !date) {
    timeSelect.innerHTML = `<option value="">Choose a treatment and date first</option>`;
    timeSelect.disabled = true;
    return;
  }
  timeSelect.disabled = true;
  timeSelect.innerHTML = `<option value="">Finding available times…</option>`;
  try {
    const result = await requestJson(`/api/availability?serviceId=${encodeURIComponent(serviceId)}&date=${encodeURIComponent(date)}`);
    timeSelect.innerHTML = result.slots.length
      ? `<option value="">Choose an available time</option>${result.slots.map((time) => `<option value="${escapeHtml(time)}">${formatTime(time)}</option>`).join("")}`
      : `<option value="">${escapeHtml(result.message || "No times available on this day")}</option>`;
    timeSelect.disabled = result.slots.length === 0;
  } catch (error) {
    timeSelect.innerHTML = `<option value="">Availability could not be loaded</option>`;
    $("#booking-feedback").textContent = error.message;
    $("#booking-feedback").classList.add("is-error");
  }
}

function renderAdminForm() {
  if (!site) return;
  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const serviceFields = site.services.map((service, index) => `
    <details>
      <summary>${escapeHtml(service.name)}</summary>
      <div class="admin-group-grid">
        <label class="form-field">Treatment name<input name="service.${index}.name" maxlength="80" value="${escapeHtml(service.name)}" required></label>
        <label class="form-field">Category<input name="service.${index}.category" maxlength="45" value="${escapeHtml(service.category)}" required></label>
        <label class="form-field">Price (KES)<input name="service.${index}.price" type="number" min="0" max="1000000" step="50" value="${Number(service.price)}" required></label>
        <label class="form-field">Duration (minutes)<input name="service.${index}.duration" type="number" min="15" max="360" step="15" value="${Number(service.duration)}" required></label>
        <label class="form-field full-admin-field">Description<textarea name="service.${index}.description" rows="2" maxlength="350" required>${escapeHtml(service.description)}</textarea></label>
        <label class="form-field full-admin-field">Image URL (HTTPS)<input name="service.${index}.image" type="url" maxlength="500" value="${escapeHtml(service.image)}" required></label>
        <label class="form-field full-admin-field">Image description<input name="service.${index}.imageAlt" maxlength="160" value="${escapeHtml(service.imageAlt || service.name)}"></label>
      </div>
    </details>`).join("");
  const promotionFields = site.promotions.map((offer, index) => `
    <details open>
      <summary>${escapeHtml(offer.title || "New offer")}</summary>
      <div class="admin-group-grid">
        <label class="form-field">Offer title<input name="promotion.${index}.title" maxlength="80" value="${escapeHtml(offer.title)}" required></label>
        <label class="form-field">Price or offer detail<input name="promotion.${index}.price" maxlength="80" value="${escapeHtml(offer.price || "")}" placeholder="Optional"></label>
        <label class="form-field full-admin-field">Description<textarea name="promotion.${index}.description" rows="2" maxlength="300" required>${escapeHtml(offer.description)}</textarea></label>
        <label class="admin-day"><input type="checkbox" name="promotion.${index}.remove"> Remove this offer</label>
      </div>
    </details>`).join("");
  const galleryFields = site.gallery.map((image, index) => `
    <details>
      <summary>Gallery image ${index + 1}: ${escapeHtml(image.caption)}</summary>
      <div class="admin-group-grid">
        <label class="form-field">Caption<input name="gallery.${index}.caption" maxlength="80" value="${escapeHtml(image.caption)}" required></label>
        <label class="form-field">Image description<input name="gallery.${index}.alt" maxlength="160" value="${escapeHtml(image.alt)}" required></label>
        <label class="form-field full-admin-field">Image URL (HTTPS)<input name="gallery.${index}.image" type="url" maxlength="500" value="${escapeHtml(image.image)}" required></label>
      </div>
    </details>`).join("");

  $("#admin-fields").innerHTML = `
    <fieldset class="admin-group" id="section-welcome"><legend>Your welcome</legend>
      <div class="admin-group-grid">
        <label class="form-field full-admin-field">About Azania<textarea name="about" rows="4" maxlength="1200" required>${escapeHtml(site.about)}</textarea></label>
        <label class="form-field">Address<input name="location" maxlength="180" value="${escapeHtml(site.contact.location)}" required></label>
        <label class="form-field">Phone<input name="phone" type="tel" maxlength="25" value="${escapeHtml(site.contact.phone)}" placeholder="+254 …"></label>
        <label class="form-field">WhatsApp number (international format)<input name="whatsapp" type="tel" maxlength="25" value="${escapeHtml(site.contact.whatsapp)}" placeholder="+254 …"></label>
        <label class="form-field">Instagram profile URL<input name="instagram" type="url" maxlength="300" value="${escapeHtml(site.contact.instagram)}" placeholder="https://instagram.com/…"></label>
        <label class="form-field">Facebook page URL<input name="facebook" type="url" maxlength="300" value="${escapeHtml(site.contact.facebook)}" placeholder="https://facebook.com/…"></label>
        <label class="form-field">TikTok profile URL<input name="tiktok" type="url" maxlength="300" value="${escapeHtml(site.contact.tiktok)}" placeholder="https://tiktok.com/@…"></label>
      </div>
    </fieldset>
    <fieldset class="admin-group" id="section-hours"><legend>Appointment hours <small>— confirm this example schedule before launch</small></legend>
      <div class="admin-group-grid">
        <label class="form-field">Opening time<input name="open" type="time" value="${escapeHtml(site.hours.open)}" required></label>
        <label class="form-field">Closing time<input name="close" type="time" value="${escapeHtml(site.hours.close)}" required></label>
        <div class="form-field full-admin-field">Open days<div class="admin-days">${weekdays.map((day, index) => `<label class="admin-day"><input type="checkbox" name="day" value="${index}"${site.hours.days.includes(index) ? " checked" : ""}>${day.slice(0, 3)}</label>`).join("")}</div></div>
      </div>
    </fieldset>
    <fieldset class="admin-group" id="section-treatments"><legend>Your treatments</legend>
      <label class="admin-day"><input type="checkbox" name="confirmPrices"${site.pricesAreIndicative ? "" : " checked"}> I have verified these prices and they are ready to display</label>
      <div>${serviceFields}</div>
      <div class="admin-actions"><button class="small-button" type="button" id="add-service">Add a treatment</button></div>
    </fieldset>
    <fieldset class="admin-group" id="section-offers"><legend>Seasonal offers</legend>
      <div id="promotion-fields">${promotionFields || `<p class="admin-hint">No offers yet. Add one when you’re ready to share it.</p>`}</div>
      <div class="admin-actions"><button class="small-button" type="button" id="add-promotion">Add an offer</button></div>
    </fieldset>
    <fieldset class="admin-group" id="section-gallery"><legend>Gallery</legend><div>${galleryFields}</div></fieldset>`;
}

function serviceFromFields(formData, index, existing) {
  return {
    id: existing.id,
    name: String(formData.get(`service.${index}.name`) || "").trim(),
    category: String(formData.get(`service.${index}.category`) || "").trim(),
    price: Number(formData.get(`service.${index}.price`)),
    duration: Number(formData.get(`service.${index}.duration`)),
    description: String(formData.get(`service.${index}.description`) || "").trim(),
    image: String(formData.get(`service.${index}.image`) || "").trim(),
    imageAlt: String(formData.get(`service.${index}.imageAlt`) || "").trim()
  };
}

function promotionFromFields(formData, index) {
  return {
    id: `offer-${crypto.randomUUID()}`,
    title: String(formData.get(`promotion.${index}.title`) || "").trim(),
    description: String(formData.get(`promotion.${index}.description`) || "").trim(),
    price: String(formData.get(`promotion.${index}.price`) || "").trim(),
    remove: formData.has(`promotion.${index}.remove`)
  };
}

function galleryFromFields(formData, index, existing) {
  return {
    id: existing.id,
    caption: String(formData.get(`gallery.${index}.caption`) || "").trim(),
    alt: String(formData.get(`gallery.${index}.alt`) || "").trim(),
    image: String(formData.get(`gallery.${index}.image`) || "").trim()
  };
}

function renderBookings(bookings) {
  const target = $("#admin-bookings");
  if (!target) return;
  renderManagementOverview(bookings);
  if (!bookings.length) {
    target.innerHTML = "<p>No appointments yet. New bookings will appear here.</p>";
    return;
  }
  target.innerHTML = `<table class="booking-table"><thead><tr><th>Date &amp; time</th><th>Client</th><th>Treatment</th><th>Contact</th><th>Status</th><th></th></tr></thead><tbody>${bookings.map((booking) => `
    <tr>
      <td><strong>${escapeHtml(booking.date)}</strong><br>${formatTime(booking.time)}</td>
      <td>${escapeHtml(booking.name)}</td>
      <td>${escapeHtml(booking.serviceName)}${booking.note ? `<br><small>${escapeHtml(booking.note)}</small>` : ""}</td>
      <td><a href="mailto:${escapeHtml(booking.email)}">${escapeHtml(booking.email)}</a><br>${escapeHtml(booking.phone)}</td>
      <td><span class="booking-status">${escapeHtml(booking.status)}</span></td>
      <td>${booking.status === "confirmed" ? `<button class="small-button" type="button" data-cancel-booking="${escapeHtml(booking.id)}">Cancel</button>` : ""}</td>
    </tr>`).join("")}</tbody></table>`;
}

function renderManagementOverview(bookings = []) {
    if (!$("#admin-dashboard")) return;
    const today = localDateString();
    const upcoming = bookings.filter((booking) => booking.status === "confirmed" && booking.date >= today);
    const setText = (selector, value) => {
      const element = $(selector);
      if (element) element.textContent = value;
    };
    setText("#admin-stat-today", String(bookings.filter((booking) => booking.date === today && booking.status === "confirmed").length));
    setText("#admin-stat-upcoming", String(upcoming.length));
    setText("#admin-stat-treatments", String(site ? site.services.length : 0));
    setText("#admin-summary-location", site ? site.contact.location : "—");
    setText("#admin-summary-hours", site ? `${site.hours.open} – ${site.hours.close} · ${site.hours.days.length} days a week` : "—");

    const preview = $("#admin-gallery-preview");
    if (preview) {
      preview.innerHTML = site && site.gallery.length
        ? site.gallery.slice(0, 2).map((image) => `<figure><img src="${escapeHtml(image.image)}" alt="${escapeHtml(image.alt)}"><figcaption>${escapeHtml(image.caption)}</figcaption></figure>`).join("")
        : "<p class=\"admin-hint\">Add images to your gallery to see them here.</p>";
    }
}

async function refreshBookings() {
  const target = $("#admin-bookings");
    if (!target) return;
  target.innerHTML = "<p>Refreshing appointments…</p>";
  try {
    const result = await requestJson("/api/admin/bookings");
    renderBookings(result.bookings);
  } catch (error) {
      renderManagementOverview();
    target.innerHTML = `<p>${escapeHtml(error.message)}</p>`;
  }
}

function setDialogState(isOpen) {
  document.body.classList.toggle("dialog-open", isOpen);
}

async function checkAdminSession() {
  try {
    const result = await requestJson("/api/admin/session");
    adminSignedIn = result.authenticated;
    if (adminSignedIn) {
      $("#admin-login").hidden = true;
      $("#admin-dashboard").hidden = false;
      renderAdminForm();
      renderManagementOverview();
      await refreshBookings();
    }
  } catch (error) {
    adminSignedIn = false;
    const feedback = $("#login-message");
    if (feedback) {
      feedback.textContent = error.message;
      feedback.classList.add("is-error");
    }
  }
}

function appendNewService() {
  captureAdminDraft();
  site.services.push({
    id: `service-${crypto.randomUUID()}`,
    name: "New treatment",
    category: "Wellness",
    price: 0,
    duration: 60,
    description: "Add a short description of this treatment.",
    image: "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?auto=format&fit=crop&w=1000&q=85",
    imageAlt: "A spa treatment"
  });
  renderAdminForm();
  const last = $("#admin-fields fieldset:nth-of-type(3) details:last-child");
  if (last) {
    last.open = true;
    last.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function appendNewPromotion() {
  captureAdminDraft();
  site.promotions.push({ id: `offer-${crypto.randomUUID()}`, title: "New offer", description: "Add the details of this special offer.", price: "" });
  renderAdminForm();
  const last = $("#promotion-fields details:last-child");
  if (last) {
    last.open = true;
    last.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function captureAdminDraft() {
  const form = $("#admin-form");
  if (!form || !site) return;
  const formData = new FormData(form);
  site = {
    ...site,
    about: String(formData.get("about") || site.about),
    pricesAreIndicative: !formData.has("confirmPrices"),
    contact: {
      location: String(formData.get("location") || ""),
      phone: String(formData.get("phone") || ""),
      whatsapp: String(formData.get("whatsapp") || ""),
      instagram: String(formData.get("instagram") || ""),
      facebook: String(formData.get("facebook") || ""),
      tiktok: String(formData.get("tiktok") || "")
    },
    hours: {
      open: String(formData.get("open") || site.hours.open),
      close: String(formData.get("close") || site.hours.close),
      days: formData.getAll("day").map(Number)
    },
    services: site.services.map((service, index) => serviceFromFields(formData, index, service)),
    promotions: site.promotions.map((_, index) => promotionFromFields(formData, index)).filter((offer) => !offer.remove).map(({ remove, ...offer }) => offer),
    gallery: site.gallery.map((image, index) => galleryFromFields(formData, index, image))
  };
}

async function initialize() {
  const year = $("#current-year");
  if (year) year.textContent = String(new Date().getFullYear());
  const bookingDate = $("#booking-date");
  if (bookingDate) bookingDate.min = localDateString();
  const nav = $("#primary-nav");
  const menuToggle = $(".menu-toggle");
  if (menuToggle && nav) {
    menuToggle.addEventListener("click", () => {
      const isOpen = menuToggle.getAttribute("aria-expanded") === "true";
      menuToggle.setAttribute("aria-expanded", String(!isOpen));
      menuToggle.setAttribute("aria-label", isOpen ? "Open navigation" : "Close navigation");
      nav.classList.toggle("is-open", !isOpen);
    });
    nav.addEventListener("click", (event) => {
      const link = event.target.closest("a");
      if (link) {
        nav.classList.remove("is-open");
        menuToggle.setAttribute("aria-expanded", "false");
        menuToggle.setAttribute("aria-label", "Open navigation");
      }
    });
  }

  try {
    const result = await requestJson("/api/site");
    site = result.site;
    renderSite();
    const selectedService = new URLSearchParams(window.location.search).get("service");
    const serviceSelect = $("#booking-service");
    if (selectedService && serviceSelect && site.services.some((service) => service.id === selectedService)) {
      serviceSelect.value = selectedService;
      loadAvailability();
    }
  } catch (error) {
    const serviceGrid = $("#service-grid");
    if (serviceGrid) serviceGrid.innerHTML = `<p class="loading-note">${escapeHtml(error.message)}</p>`;
    const offerList = $("#offer-list");
    if (offerList) offerList.innerHTML = `<p class="offer-empty">Please refresh to try again.</p>`;
  }

  const serviceGrid = $("#service-grid");
  if (serviceGrid) serviceGrid.addEventListener("click", (event) => {
    const link = event.target.closest("[data-book-service]");
    if (!link) return;
    window.location.href = `/booking?service=${encodeURIComponent(link.dataset.bookService)}`;
  });
  const serviceSelect = $("#booking-service");
  if (serviceSelect) serviceSelect.addEventListener("change", loadAvailability);
  if (bookingDate) bookingDate.addEventListener("change", () => {
    const feedback = $("#booking-feedback");
    if (feedback) {
      feedback.textContent = "";
      feedback.classList.remove("is-error");
    }
    loadAvailability();
  });

  const bookingForm = $("#booking-form");
  if (bookingForm) bookingForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const feedback = $("#booking-feedback");
    const button = $(".submit-booking");
    feedback.textContent = "";
    feedback.classList.remove("is-error");
    button.disabled = true;
    button.textContent = "Saving your time…";
    const formData = new FormData(form);
    try {
      const booking = Object.fromEntries(formData.entries());
      const result = await requestJson("/api/bookings", { method: "POST", body: JSON.stringify(booking) });
      const emailMessages = {
        sent: `A confirmation has been sent to ${result.booking.email}.`,
        not_configured: "Your appointment is saved. Email confirmation is not configured yet; please keep your booking reference.",
        failed: "Your appointment is saved. Email delivery did not go through; please keep your booking reference."
      };
      $("#confirmation-copy").textContent = `${result.booking.serviceName}, ${result.booking.date} at ${formatTime(result.booking.time)}. ${emailMessages[result.notification]}`;
      $("#confirmation-code").textContent = `REFERENCE  ${result.booking.id}`;
      $("#confirmation-dialog").showModal();
      setDialogState(true);
      form.reset();
      $("#booking-time").innerHTML = `<option value="">Choose a treatment and date first</option>`;
      $("#booking-time").disabled = true;
    } catch (error) {
      feedback.textContent = error.message;
      feedback.classList.add("is-error");
    } finally {
      button.disabled = false;
      button.innerHTML = `Reserve my time <span aria-hidden="true">↗</span>`;
    }
  });

  if ($("#admin-login-form")) {
    $("#admin-login-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const feedback = $("#login-message");
      feedback.textContent = "";
      feedback.classList.remove("is-error");
      try {
        const password = new FormData(form).get("password");
        await requestJson("/api/admin/login", { method: "POST", body: JSON.stringify({ password }) });
        adminSignedIn = true;
        form.reset();
        $("#admin-login").hidden = true;
        $("#admin-dashboard").hidden = false;
        renderAdminForm();
        renderManagementOverview();
        await refreshBookings();
      } catch (error) {
        feedback.textContent = error.message;
        feedback.classList.add("is-error");
      }
    });
    $("#admin-form").addEventListener("click", (event) => {
      if (event.target.id === "add-service") appendNewService();
      if (event.target.id === "add-promotion") appendNewPromotion();
    });
    $("#admin-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const message = $("#save-message");
      message.textContent = "";
      message.classList.remove("is-error");
      const formData = new FormData(event.currentTarget);
      const updatedServices = site.services.map((service, index) => serviceFromFields(formData, index, service));
      const updatedPromotions = site.promotions.map((_, index) => promotionFromFields(formData, index)).filter((offer) => !offer.remove).map(({ remove, ...offer }) => offer);
      const updatedGallery = site.gallery.map((image, index) => galleryFromFields(formData, index, image));
      const payload = {
        about: String(formData.get("about") || "").trim(),
        contact: {
          location: String(formData.get("location") || "").trim(),
          phone: String(formData.get("phone") || "").trim(),
          whatsapp: String(formData.get("whatsapp") || "").trim(),
          instagram: String(formData.get("instagram") || "").trim(),
          facebook: String(formData.get("facebook") || "").trim(),
          tiktok: String(formData.get("tiktok") || "").trim()
        },
        hours: {
          open: String(formData.get("open") || ""),
          close: String(formData.get("close") || ""),
          days: formData.getAll("day").map(Number)
        },
        services: updatedServices,
        promotions: updatedPromotions,
        gallery: updatedGallery,
        pricesAreIndicative: !formData.has("confirmPrices")
      };
      const saveButton = event.currentTarget.querySelector('button[type="submit"]');
      saveButton.disabled = true;
      try {
        const result = await requestJson("/api/admin/site", { method: "PUT", body: JSON.stringify(payload) });
        site = result.site;
        renderSite();
        renderAdminForm();
        renderManagementOverview();
        $("#save-message").textContent = "Your changes are saved and live.";
      } catch (error) {
        message.textContent = error.message;
        message.classList.add("is-error");
      } finally {
        saveButton.disabled = false;
      }
    });
    $("#refresh-bookings").addEventListener("click", refreshBookings);
    $("#admin-bookings").addEventListener("click", async (event) => {
      const button = event.target.closest("[data-cancel-booking]");
      if (!button) return;
      if (!window.confirm("Cancel this appointment and release its time?")) return;
      button.disabled = true;
      try {
        await requestJson(`/api/admin/bookings/${encodeURIComponent(button.dataset.cancelBooking)}/cancel`, { method: "POST", body: "{}" });
        await refreshBookings();
      } catch (error) {
        button.disabled = false;
        window.alert(error.message);
      }
    });
    $("#admin-logout").addEventListener("click", async () => {
      try {
        await requestJson("/api/admin/logout", { method: "POST", body: "{}" });
      } finally {
        adminSignedIn = false;
        $("#admin-dashboard").hidden = true;
        $("#admin-login").hidden = false;
        $("#admin-bookings").innerHTML = "<p>Sign in to view appointments.</p>";
      }
    });
    await checkAdminSession();
  }

  if ($("#confirmation-dialog")) {
    $("#confirmation-close").addEventListener("click", () => $("#confirmation-dialog").close());
    $("#confirmation-done").addEventListener("click", () => $("#confirmation-dialog").close());
    $("#confirmation-dialog").addEventListener("click", (event) => {
      if (event.target === $("#confirmation-dialog")) $("#confirmation-dialog").close();
    });
    $("#confirmation-dialog").addEventListener("close", () => setDialogState(false));
  }
}

document.addEventListener("DOMContentLoaded", initialize);
