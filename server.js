"use strict";

const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomBytes, randomUUID, createHash, timingSafeEqual } = require("node:crypto");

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
  const sessions = new Map();
  const loginAttempts = new Map();
  const bookingAttempts = new Map();
  let bookingQueue = Promise.resolve();
  let readyPromise;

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

  function getAdminSession(request) {
    const token = parseCookies(request.headers.cookie).get("azania_admin");
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    return { token, ...session };
  }

  function requireAdmin(request) {
    requireSameOrigin(request);
    const session = getAdminSession(request);
    if (!session) throw new HttpError(401, "Please sign in again to continue.");
    return session;
  }

  function rateLimit(map, key, limit, windowMs) {
    const now = Date.now();
    const entry = map.get(key);
    if (!entry || entry.expiresAt <= now) {
      map.set(key, { count: 1, expiresAt: now + windowMs });
      return;
    }
    entry.count += 1;
    if (entry.count > limit) throw new HttpError(429, "Too many attempts. Please wait a little while and try again.");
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
      const site = await readJson(sitePath);
      return sendJson(response, 200, { site });
    }

    if (request.method === "GET" && pathname === "/api/availability") {
      const [site, bookings] = await Promise.all([readJson(sitePath), readJson(bookingsPath)]);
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
      return sendJson(response, 200, { authenticated: Boolean(getAdminSession(request)) });
    }

    if (request.method === "POST" && pathname === "/api/admin/login") {
      requireSameOrigin(request);
      const password = process.env.ADMIN_PASSWORD;
      if (!password || password.length < 16) throw new HttpError(503, "Management login is not configured. Set a 16-character or longer ADMIN_PASSWORD on the server.");
      const address = request.socket.remoteAddress || "unknown";
      rateLimit(loginAttempts, address, MAX_LOGIN_ATTEMPTS, LOGIN_WINDOW_MS);
      const input = await readRequestBody(request);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Enter your management password.");
      const suppliedHash = createHash("sha256").update(String(input.password || "")).digest();
      const expectedHash = createHash("sha256").update(password).digest();
      if (!timingSafeEqual(suppliedHash, expectedHash)) throw new HttpError(401, "That password didn’t match. Please try again.");
      loginAttempts.delete(address);
      const token = randomBytes(32).toString("hex");
      sessions.set(token, { expiresAt: Date.now() + SESSION_LIFETIME_MS });
      const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
      return sendJson(response, 200, { authenticated: true }, {
        "Set-Cookie": `azania_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}${secure}`
      });
    }

    if (request.method === "POST" && pathname === "/api/admin/logout") {
      const session = requireAdmin(request);
      sessions.delete(session.token);
      return sendJson(response, 200, { authenticated: false }, {
        "Set-Cookie": "azania_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
      });
    }

    if (request.method === "GET" && pathname === "/api/admin/bookings") {
      requireAdmin(request);
      const bookings = await readJson(bookingsPath);
      bookings.sort((a, b) => `${b.date}T${b.time}`.localeCompare(`${a.date}T${a.time}`));
      return sendJson(response, 200, { bookings: bookings.slice(0, 200) });
    }

    if (request.method === "PUT" && pathname === "/api/admin/site") {
      requireAdmin(request);
      const input = await readRequestBody(request);
      const site = validateSiteUpdate(input);
      await writeJson(sitePath, site);
      return sendJson(response, 200, { site });
    }

    const cancelMatch = /^\/api\/admin\/bookings\/([0-9a-f-]{36})\/cancel$/i.exec(pathname);
    if (request.method === "POST" && cancelMatch) {
      requireAdmin(request);
      const booking = await withBookingLock(async () => {
        const bookings = await readJson(bookingsPath);
        const found = bookings.find((item) => item.id === cancelMatch[1]);
        if (!found) throw new HttpError(404, "That appointment could not be found.");
        if (found.status === "confirmed") {
          found.status = "cancelled";
          await writeJson(bookingsPath, bookings);
        }
        return found;
      });
      return sendJson(response, 200, { booking });
    }

    if (request.method === "POST" && pathname === "/api/bookings") {
      const address = request.socket.remoteAddress || "unknown";
      rateLimit(bookingAttempts, address, 8, 60 * 60 * 1000);
      const input = await readRequestBody(request);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Enter your appointment details.");
      const site = await readJson(sitePath);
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
      const booking = await withBookingLock(async () => {
        const bookings = await readJson(bookingsPath);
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
        bookings.push(saved);
        await writeJson(bookingsPath, bookings);
        return saved;
      });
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
