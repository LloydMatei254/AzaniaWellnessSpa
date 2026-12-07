"use strict";

const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } = require("node:crypto");

const ROOT = __dirname;
const DEFAULT_DATA_DIRECTORY = process.env.AZANIA_DATA_DIRECTORY || path.join(ROOT, "data");
const INITIAL_SITE_PATH = path.join(ROOT, "data", "site.json");
const MAX_BODY_BYTES = 64 * 1024;
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isValidDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year && candidate.getUTCMonth() === month - 1 && candidate.getUTCDate() === day;
}

function todayLocal() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function minutesFromTime(time) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function getAvailableSlots(site, bookings, date, service, now = new Date()) {
  if (!isValidDate(date) || date < todayLocalFrom(now)) return [];
  const [year, month, day] = date.split("-").map(Number);
  const weekday = new Date(year, month - 1, day, 12).getDay();
  if (!site.hours.days.includes(weekday)) return [];
  const opening = minutesFromTime(site.hours.open);
  const closing = minutesFromTime(site.hours.close);
  if (opening === null || closing === null || closing <= opening) return [];
  const isToday = date === todayLocalFrom(now);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  const busy = bookings
    .filter((booking) => booking.date === date && booking.status === "confirmed")
    .map((booking) => {
      const start = minutesFromTime(booking.time);
      return { start, end: start + booking.duration };
    });
  const slots = [];
  for (let start = opening; start + service.duration <= closing; start += 30) {
    if (isToday && start <= currentMinutes) continue;
    const overlaps = busy.some((booking) => start < booking.end && start + service.duration > booking.start);
    if (!overlaps) slots.push(`${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`);
  }
  return slots;
}

function todayLocalFrom(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function safeHttpsUrl(value, label) {
  if (typeof value !== "string" || value.length > 500) throw new HttpError(400, `${label} must be a valid HTTPS URL.`);
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error("invalid");
    return url.href;
  } catch {
    throw new HttpError(400, `${label} must be a valid HTTPS URL.`);
  }
}

function requiredText(value, label, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new HttpError(400, `${label} is required and must be no more than ${maxLength} characters.`);
  }
  return value.trim();
}

function optionalText(value, label, maxLength) {
  if (typeof value !== "string" || value.length > maxLength) throw new HttpError(400, `${label} must be no more than ${maxLength} characters.`);
  return value.trim();
}

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}

function createApplication(options = {}) {
  const dataDirectory = options.dataDirectory || DEFAULT_DATA_DIRECTORY;
  const sitePath = path.join(dataDirectory, "site.json");
  const bookingsPath = path.join(dataDirectory, "bookings.json");
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (Boolean(supabaseUrl) !== Boolean(supabaseServiceRoleKey)) {
    throw new Error("Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  if (process.env.VERCEL && !supabaseUrl) {
    throw new Error("Vercel deployments require SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  const supabase = supabaseUrl ? {
    url: supabaseUrl.replace(/\/+$/, ""),
    serviceRoleKey: supabaseServiceRoleKey
  } : null;
  const sessions = new Map();
  const loginAttempts = new Map();
  const bookingAttempts = new Map();
  let bookingQueue = Promise.resolve();
  let readyPromise;

  async function requestSupabase(endpoint, options = {}) {
    const headers = {
      apikey: supabase.serviceRoleKey,
      Authorization: `Bearer ${supabase.serviceRoleKey}`,
      Accept: "application/json",
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...options.headers
    };
    const response = await fetch(`${supabase.url}/rest/v1/${endpoint}`, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(8000)
    });
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`Supabase returned an unreadable response (${response.status}).`);
      }
    }
    if (!response.ok) {
      const error = new Error(payload && payload.message ? payload.message : `Supabase request failed (${response.status}).`);
      error.code = payload && payload.code;
      throw error;
    }
    return payload;
  }

  async function requestSupabaseFunction(name, parameters) {
    return requestSupabase(`rpc/${name}`, { method: "POST", body: parameters });
  }

  function withBookingLock(task) {
    const result = bookingQueue.then(task, task);
    bookingQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async function ensureData() {
    if (!readyPromise) {
      readyPromise = (async () => {
        await fs.mkdir(dataDirectory, { recursive: true });
        try {
          await fs.access(sitePath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          await fs.copyFile(INITIAL_SITE_PATH, sitePath);
        }
        try {
          await fs.access(bookingsPath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          await fs.writeFile(bookingsPath, "[]\n", { flag: "wx", mode: 0o600 });
        }
      })();
    }
    return readyPromise;
  }

  async function readJson(filePath) {
    await ensureData();
    const contents = await fs.readFile(filePath, "utf8");
    return JSON.parse(contents);
  }

  async function readSite() {
    if (!supabase) return readJson(sitePath);
    const rows = await requestSupabase("site_content?select=content&id=eq.1");
    if (rows.length) return rows[0].content;

    const initialSite = JSON.parse(await fs.readFile(INITIAL_SITE_PATH, "utf8"));
    await requestSupabase("site_content?on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: { id: 1, content: initialSite }
    });
    const seededRows = await requestSupabase("site_content?select=content&id=eq.1");
    if (!seededRows.length) throw new Error("Could not initialize the spa's site content in Supabase.");
    return seededRows[0].content;
  }

  async function writeSite(site) {
    if (!supabase) return writeJson(sitePath, site);
    await requestSupabase("site_content?on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: { id: 1, content: site }
    });
  }

  function bookingFromRow(row) {
    return {
      id: row.id.toUpperCase(),
      serviceId: row.service_id,
      serviceName: row.service_name,
      duration: row.duration,
      date: row.appointment_date,
      time: row.appointment_time.slice(0, 5),
      name: row.name,
      phone: row.phone,
      email: row.email,
      note: row.note,
      status: row.status,
      createdAt: row.created_at,
      location: row.location
    };
  }

  async function readBookings() {
    if (!supabase) return readJson(bookingsPath);
    const rows = await requestSupabase("bookings?select=*&order=appointment_date.asc,appointment_time.asc");
    return rows.map(bookingFromRow);
  }

  async function createStoredBooking(booking) {
    if (!supabase) throw new Error("Supabase storage is not configured.");
    try {
      await requestSupabaseFunction("reserve_azania_booking", {
        p_id: booking.id.toLowerCase(),
        p_service_id: booking.serviceId,
        p_service_name: booking.serviceName,
        p_duration: booking.duration,
        p_appointment_date: booking.date,
        p_appointment_time: booking.time,
        p_name: booking.name,
        p_phone: booking.phone,
        p_email: booking.email,
        p_note: booking.note,
        p_location: booking.location,
        p_created_at: booking.createdAt
      });
    } catch (error) {
      if (error.code === "23P01") throw new HttpError(409, "That time is no longer available. Please choose another.");
      throw error;
    }
  }

  async function cancelBooking(id) {
    if (supabase) {
      const rows = await requestSupabase(`bookings?id=eq.${encodeURIComponent(id.toLowerCase())}&select=*`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: { status: "cancelled" }
      });
      if (!rows.length) throw new HttpError(404, "That appointment could not be found.");
      return bookingFromRow(rows[0]);
    }

    return withBookingLock(async () => {
      const bookings = await readBookings();
      const found = bookings.find((item) => item.id === id);
      if (!found) throw new HttpError(404, "That appointment could not be found.");
      if (found.status === "confirmed") {
        found.status = "cancelled";
        await writeJson(bookingsPath, bookings);
      }
      return found;
    });
  }

  async function writeJson(filePath, value) {
    const temporaryPath = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    try {
      await fs.rename(temporaryPath, filePath);
    } catch (error) {
      try {
        await fs.unlink(temporaryPath);
      } catch (cleanupError) {
        console.error("Could not remove a temporary data file:", cleanupError.message);
      }
      throw error;
    }
  }

  function setSecurityHeaders(response) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; frame-src https://www.google.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    if (process.env.NODE_ENV === "production") response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  function sendJson(response, status, value, extraHeaders = {}) {
    const body = JSON.stringify(value);
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(body),
      ...extraHeaders
    });
    response.end(body);
  }

  async function readRequestBody(request) {
    if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      throw new HttpError(415, "Send this request as JSON.");
    }
    const declaredLength = Number(request.headers["content-length"] || 0);
    if (declaredLength > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
    let parsedBody;
    try {
      parsedBody = request.body;
    } catch {
      throw new HttpError(400, "Request body must contain valid JSON.");
    }
    if (parsedBody !== undefined) {
      if (parsedBody === null) return null;
      if (typeof parsedBody === "object" && !Buffer.isBuffer(parsedBody)) {
        if (Buffer.byteLength(JSON.stringify(parsedBody)) > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
        return parsedBody;
      }
      const bodyText = Buffer.isBuffer(parsedBody) ? parsedBody.toString("utf8") : String(parsedBody);
      if (Buffer.byteLength(bodyText) > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
      try {
        return JSON.parse(bodyText);
      } catch {
        throw new HttpError(400, "Request body must contain valid JSON.");
      }
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HttpError(400, "Request body must contain valid JSON.");
    }
  }

  function requireSameOrigin(request) {
    const origin = request.headers.origin;
    if (!origin) return;
    try {
      if (new URL(origin).host !== request.headers.host) throw new Error("origin mismatch");
    } catch {
      throw new HttpError(403, "This request must come from the Azania website.");
    }
  }

  async function createAdminSession(sessionId, expiresAt) {
    if (!supabase) {
      sessions.set(sessionId, { expiresAt });
      return;
    }
    await requestSupabase(`admin_sessions?expires_at=lt.${encodeURIComponent(new Date().toISOString())}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    });
    await requestSupabase("admin_sessions", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: { session_id: sessionId, expires_at: new Date(expiresAt).toISOString() }
    });
  }

  async function getAdminSession(request) {
    const token = parseCookies(request.headers.cookie).get("azania_admin");
    if (!token) return null;
    const [encodedPayload, signature, extra] = token.split(".");
    if (!encodedPayload || !signature || extra) return null;
    let payload;
    try {
      payload = Buffer.from(encodedPayload, "base64url").toString("utf8");
    } catch {
      return null;
    }
    const secret = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_PASSWORD;
    if (!secret) return null;
    const expected = createHmac("sha256", secret).update(payload).digest("base64url");
    const actualBytes = Buffer.from(signature);
    const expectedBytes = Buffer.from(expected);
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) return null;
    const payloadMatch = /^(\d{13}):([a-f0-9]{64})$/.exec(payload);
    if (!payloadMatch) return null;
    const expiresAt = Number(payloadMatch[1]);
    if (expiresAt <= Date.now()) return null;
    const sessionId = createHash("sha256").update(payloadMatch[2]).digest("hex");
    if (supabase) {
      const rows = await requestSupabase(`admin_sessions?session_id=eq.${sessionId}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=session_id`);
      if (!rows.length) return null;
    } else {
      const session = sessions.get(sessionId);
      if (!session || session.expiresAt !== expiresAt) return null;
    }
    return { sessionId, expiresAt };
  }

  async function revokeAdminSession(sessionId) {
    if (!supabase) {
      sessions.delete(sessionId);
      return;
    }
    await requestSupabase(`admin_sessions?session_id=eq.${sessionId}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    });
  }

  async function requireAdmin(request) {
    requireSameOrigin(request);
    const session = await getAdminSession(request);
    if (!session) throw new HttpError(401, "Please sign in again to continue.");
    return session;
  }

  async function rateLimit(map, key, limit, windowMs) {
    if (supabase) {
      const bucketKey = createHmac("sha256", supabase.serviceRoleKey).update(key).digest("hex");
      const allowed = await requestSupabaseFunction("consume_azania_rate_limit", {
        p_key: bucketKey,
        p_limit: limit,
        p_window_ms: windowMs
      });
      if (allowed !== true) throw new HttpError(429, "Too many attempts. Please wait a little while and try again.");
      return;
    }
    const now = Date.now();
    const entry = map.get(key);
    if (!entry || entry.expiresAt <= now) {
      map.set(key, { count: 1, expiresAt: now + windowMs });
      return;
    }
    entry.count += 1;
    if (entry.count > limit) throw new HttpError(429, "Too many attempts. Please wait a little while and try again.");
  }

  async function clearRateLimit(map, key) {
    if (supabase) {
      const bucketKey = createHmac("sha256", supabase.serviceRoleKey).update(key).digest("hex");
      await requestSupabaseFunction("reset_azania_rate_limit", { p_key: bucketKey });
      return;
    }
    map.delete(key);
  }

  function clientAddress(request) {
    const forwardedFor = request.headers["x-forwarded-for"];
    if (typeof forwardedFor === "string" && forwardedFor.trim()) return forwardedFor.split(",")[0].trim();
    return request.socket.remoteAddress || "unknown";
  }

  function createAdminSessionToken(expiresAt) {
    const secret = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_PASSWORD;
    const nonce = randomBytes(32).toString("hex");
    const payload = `${expiresAt}:${nonce}`;
    const encodedPayload = Buffer.from(payload).toString("base64url");
    const signature = createHmac("sha256", secret).update(payload).digest("base64url");
    return {
      token: `${encodedPayload}.${signature}`,
      sessionId: createHash("sha256").update(nonce).digest("hex")
    };
  }
  function validateSiteUpdate(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Website details are missing.");
    const hours = input.hours;
    if (!hours || typeof hours !== "object" || !Array.isArray(hours.days)) throw new HttpError(400, "Choose opening hours and days.");
    const opening = minutesFromTime(hours.open);
    const closing = minutesFromTime(hours.close);
    if (opening === null || closing === null || closing <= opening) throw new HttpError(400, "Closing time must be later than opening time.");
    if (hours.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6) || new Set(hours.days).size !== hours.days.length) {
      throw new HttpError(400, "Please select valid opening days.");
    }
    if (!hours.days.length) throw new HttpError(400, "Choose at least one opening day.");
    if (!Array.isArray(input.services) || !input.services.length || input.services.length > 50) throw new HttpError(400, "Add at least one treatment (maximum 50).");
    if (!Array.isArray(input.promotions) || input.promotions.length > 20) throw new HttpError(400, "There can be no more than 20 offers.");
    if (!Array.isArray(input.gallery) || !input.gallery.length || input.gallery.length > 12) throw new HttpError(400, "Add between one and 12 gallery images.");

    const serviceIds = new Set();
    const services = input.services.map((service) => {
      if (!service || typeof service !== "object" || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(service.id) || serviceIds.has(service.id)) throw new HttpError(400, "Treatment identifiers must be unique and use letters, numbers and hyphens.");
      serviceIds.add(service.id);
      const price = Number(service.price);
      const duration = Number(service.duration);
      if (!Number.isInteger(price) || price < 0 || price > 1000000) throw new HttpError(400, "Treatment prices must be whole KES amounts between 0 and 1,000,000.");
      if (!Number.isInteger(duration) || duration < 15 || duration > 360 || duration % 15 !== 0) throw new HttpError(400, "Treatment durations must be 15-minute increments from 15 to 360 minutes.");
      return {
        id: service.id,
        name: requiredText(service.name, "Treatment name", 80),
        category: requiredText(service.category, "Treatment category", 45),
        price,
        duration,
        description: requiredText(service.description, "Treatment description", 350),
        image: safeHttpsUrl(service.image, "Treatment image"),
        imageAlt: optionalText(service.imageAlt || service.name, "Image description", 160)
      };
    });

    const promotions = input.promotions.map((offer) => {
    if (!offer || typeof offer !== "object") throw new HttpError(400, "Each offer needs its own details.");
    return {
      id: randomUUID(),
      title: requiredText(offer.title, "Offer title", 80),
      description: requiredText(offer.description, "Offer description", 300),
      price: optionalText(offer.price || "", "Offer price", 80)
    };
    });
    const galleryIds = new Set();
    const gallery = input.gallery.map((image, index) => {
    if (!image || typeof image !== "object") throw new HttpError(400, "Each gallery image needs its own details.");
      const id = typeof image.id === "string" && /^[a-z0-9][a-z0-9-]{0,59}$/.test(image.id) ? image.id : `gallery-${index + 1}`;
      if (galleryIds.has(id)) throw new HttpError(400, "Gallery image identifiers must be unique.");
      galleryIds.add(id);
      return {
        id,
        caption: requiredText(image.caption, "Gallery caption", 80),
        alt: requiredText(image.alt, "Gallery image description", 160),
        image: safeHttpsUrl(image.image, "Gallery image")
      };
    });
    const contact = input.contact;
    if (!contact || typeof contact !== "object") throw new HttpError(400, "Contact details are missing.");
    const phone = optionalText(contact.phone || "", "Phone number", 25);
    const whatsapp = optionalText(contact.whatsapp || "", "WhatsApp number", 25);
    if (phone && !/^[\d+().\-\s]+$/.test(phone)) throw new HttpError(400, "Phone number contains unsupported characters.");
    if (whatsapp && !/^[\d+().\-\s]+$/.test(whatsapp)) throw new HttpError(400, "WhatsApp number contains unsupported characters.");
    return {
      pricesAreIndicative: input.pricesAreIndicative === true,
      about: requiredText(input.about, "About text", 1200),
      contact: {
        location: requiredText(contact.location, "Address", 180),
        phone,
        whatsapp,
        instagram: contact.instagram ? safeHttpsUrl(contact.instagram, "Instagram profile") : "",
        facebook: contact.facebook ? safeHttpsUrl(contact.facebook, "Facebook profile") : "",
        tiktok: contact.tiktok ? safeHttpsUrl(contact.tiktok, "TikTok profile") : ""
      },
      hours: { open: hours.open, close: hours.close, days: [...new Set(hours.days)].sort((a, b) => a - b) },
      services,
      promotions,
      gallery
    };
  }

  async function sendEmailConfirmation(booking) {
    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.FROM_EMAIL;
    if (!apiKey || !from) return "not_configured";
    const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[character]);
    const message = {
      from: `Azania Wellness Spa <${from}>`,
      to: [booking.email],
      subject: "Your Azania Wellness Spa appointment",
      html: `<p>Dear ${escape(booking.name)},</p><p>Your appointment is saved.</p><p><strong>${escape(booking.serviceName)}</strong><br>${escape(booking.date)} at ${escape(booking.time)}</p><p>Booking reference: <strong>${escape(booking.id)}</strong></p><p>Azania Wellness Spa<br>${escape(booking.location)}</p>`
    };
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) {
        console.error(`Email confirmation provider returned HTTP ${response.status}.`);
        return "failed";
      }
      return "sent";
    } catch (error) {
      console.error("Email confirmation could not be delivered:", error.message);
      return "failed";
    }
  }

  async function serveStatic(pathname, response) {
    const files = {
      "/": ["onboarding.html", "text/html; charset=utf-8"],
      "/onboarding": ["onboarding.html", "text/html; charset=utf-8"],
      "/signup": ["signup.html", "text/html; charset=utf-8"],
      "/login": ["login.html", "text/html; charset=utf-8"],
      "/website": ["index.html", "text/html; charset=utf-8"],
      "/home": ["index.html", "text/html; charset=utf-8"],
      "/management": ["management.html", "text/html; charset=utf-8"],
      "/index.html": ["index.html", "text/html; charset=utf-8"],
      "/onboarding.js": ["onboarding.js", "text/javascript; charset=utf-8"],
      "/our-story": ["our-story.html", "text/html; charset=utf-8"],
      "/treatments": ["treatments.html", "text/html; charset=utf-8"],
      "/the-space": ["the-space.html", "text/html; charset=utf-8"],
      "/offers": ["offers.html", "text/html; charset=utf-8"],
      "/find-us": ["find-us.html", "text/html; charset=utf-8"],
      "/booking": ["booking.html", "text/html; charset=utf-8"],
      "/styles.css": ["styles.css", "text/css; charset=utf-8"],
      "/app.js": ["app.js", "text/javascript; charset=utf-8"]
    };
    const file = files[pathname];
    if (!file) return false;
    const content = await fs.readFile(path.join(ROOT, file[0]));
    response.writeHead(200, {
      "Content-Type": file[1],
      "Cache-Control": file[1].startsWith("text/html") || pathname === "/app.js" || pathname === "/onboarding.js" || pathname === "/styles.css" ? "no-cache" : "public, max-age=3600",
      "Content-Length": content.length
    });
    response.end(content);
    return true;
  }

  async function handleRequest(request, response) {
    setSecurityHeaders(response);
    const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    const pathname = requestUrl.pathname;

    if (request.method === "GET" && pathname === "/api/site") {
      const site = await readSite();
      return sendJson(response, 200, { site });
    }

    if (request.method === "GET" && pathname === "/api/availability") {
      const [site, bookings] = await Promise.all([readSite(), readBookings()]);
      const service = site.services.find((item) => item.id === requestUrl.searchParams.get("serviceId"));
      if (!service) throw new HttpError(400, "Choose a valid treatment.");
      const date = requestUrl.searchParams.get("date");
      if (!isValidDate(date)) throw new HttpError(400, "Choose a valid date.");
      const slots = getAvailableSlots(site, bookings, date, service);
      let message = "";
      if (date < todayLocal()) message = "That day has already passed.";
      else if (!site.hours.days.includes(new Date(`${date}T12:00:00`).getDay())) message = "The spa is closed on this day.";
      else if (!slots.length) message = "No times available on this day.";
      return sendJson(response, 200, { slots, message });
    }

    if (request.method === "GET" && pathname === "/api/admin/session") {
      return sendJson(response, 200, { authenticated: Boolean(await getAdminSession(request)) });
    }

    if (request.method === "POST" && pathname === "/api/admin/login") {
      requireSameOrigin(request);
      const password = process.env.ADMIN_PASSWORD;
      if (!password || password.length < 16) throw new HttpError(503, "Management login is not configured. Set a 16-character or longer ADMIN_PASSWORD on the server.");
      const address = clientAddress(request);
      const rateLimitKey = `login:${address}`;
      await rateLimit(loginAttempts, rateLimitKey, MAX_LOGIN_ATTEMPTS, LOGIN_WINDOW_MS);
      const input = await readRequestBody(request);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Enter your management password.");
      const suppliedHash = createHash("sha256").update(String(input.password || "")).digest();
      const expectedHash = createHash("sha256").update(password).digest();
      if (!timingSafeEqual(suppliedHash, expectedHash)) throw new HttpError(401, "That password didn’t match. Please try again.");
      await clearRateLimit(loginAttempts, rateLimitKey);
      const expiresAt = Date.now() + SESSION_LIFETIME_MS;
      const session = createAdminSessionToken(expiresAt);
      await createAdminSession(session.sessionId, expiresAt);
      const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
      return sendJson(response, 200, { authenticated: true }, {
        "Set-Cookie": `azania_admin=${session.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}${secure}`
      });
    }

    if (request.method === "POST" && pathname === "/api/admin/logout") {
      const session = await requireAdmin(request);
      await revokeAdminSession(session.sessionId);
      return sendJson(response, 200, { authenticated: false }, {
        "Set-Cookie": "azania_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
      });
    }

    if (request.method === "GET" && pathname === "/api/admin/bookings") {
      await requireAdmin(request);
      const bookings = await readBookings();
      bookings.sort((a, b) => `${b.date}T${b.time}`.localeCompare(`${a.date}T${a.time}`));
      return sendJson(response, 200, { bookings: bookings.slice(0, 200) });
    }

    if (request.method === "PUT" && pathname === "/api/admin/site") {
      await requireAdmin(request);
      const input = await readRequestBody(request);
      const site = validateSiteUpdate(input);
      await writeSite(site);
      return sendJson(response, 200, { site });
    }

    const cancelMatch = /^\/api\/admin\/bookings\/([0-9a-f-]{36})\/cancel$/i.exec(pathname);
    if (request.method === "POST" && cancelMatch) {
      await requireAdmin(request);
      const booking = await cancelBooking(cancelMatch[1]);
      return sendJson(response, 200, { booking });
    }

    if (request.method === "POST" && pathname === "/api/bookings") {
      const address = clientAddress(request);
      await rateLimit(bookingAttempts, `booking:${address}`, 8, 60 * 60 * 1000);
      const input = await readRequestBody(request);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Enter your appointment details.");
      const site = await readSite();
      const service = site.services.find((item) => item.id === input.serviceId);
      if (!service) throw new HttpError(400, "Please choose a valid treatment.");
      const name = requiredText(input.name, "Your name", 80);
      const phone = requiredText(input.phone, "Your phone number", 25);
      if (!/^[\d+().\-\s]+$/.test(phone)) throw new HttpError(400, "Enter a valid phone number.");
      const email = requiredText(input.email, "Your email", 254);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address for your confirmation.");
      const date = input.date;
      const time = input.time;
      if (!isValidDate(date) || date < todayLocal()) throw new HttpError(400, "Choose a date that hasn’t passed.");
      if (minutesFromTime(time) === null) throw new HttpError(400, "Choose an available appointment time.");
      const note = optionalText(input.note || "", "Appointment note", 500);
      const createBooking = async () => {
        const bookings = await readBookings();
        const slots = getAvailableSlots(site, bookings, date, service);
        if (!slots.includes(time)) throw new HttpError(409, "That time is no longer available. Please choose another.");
        const saved = {
          id: randomUUID().toUpperCase(),
          serviceId: service.id,
          serviceName: service.name,
          duration: service.duration,
          date,
          time,
          name,
          phone,
          email,
          note,
          status: "confirmed",
          createdAt: new Date().toISOString(),
          location: site.contact.location
        };
        if (supabase) {
          await createStoredBooking(saved);
        } else {
          bookings.push(saved);
          await writeJson(bookingsPath, bookings);
        }
        return saved;
      };
      const booking = supabase ? await createBooking() : await withBookingLock(createBooking);
      const notification = await sendEmailConfirmation(booking);
      return sendJson(response, 201, { booking, notification });
    }

    if (request.method === "GET" && await serveStatic(pathname, response)) return;
    throw new HttpError(404, "This page could not be found.");
  }

  const server = http.createServer(async (request, response) => {
    try {
      await handleRequest(request, response);
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      console.error("Request failed:", error);
      sendJson(response, 500, { error: "Something went wrong on our end. Please try again." });
    }
  });
  return server;
}

if (require.main === module) {
  const server = createApplication();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, "0.0.0.0", () => {
    console.log(`Azania Wellness Spa is listening on port ${port}.`);
    if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 16) {
      console.warn("Management login is disabled until ADMIN_PASSWORD is set to at least 16 characters.");
    }
    if (!process.env.RESEND_API_KEY || !process.env.FROM_EMAIL) {
      console.warn("Email confirmations are disabled until RESEND_API_KEY and FROM_EMAIL are configured.");
    }
  });
}

module.exports = { createApplication, getAvailableSlots, isValidDate, minutesFromTime };
