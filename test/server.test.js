"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createApplication, getAvailableSlots, isValidDate, minutesFromTime } = require("../server");

function nextWeekday(weekday, from = new Date()) {
  const date = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 12);
  let daysAhead = (weekday - date.getDay() + 7) % 7;
  if (daysAhead === 0) daysAhead = 7;
  date.setDate(date.getDate() + daysAhead);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

test("date and appointment slot validation handles invalid dates and overlapping treatments", () => {
  assert.equal(isValidDate("2028-02-29"), true);
  assert.equal(isValidDate("2027-02-29"), false);
  assert.equal(isValidDate("tomorrow"), false);
  assert.equal(minutesFromTime("09:30"), 570);
  assert.equal(minutesFromTime("25:00"), null);

  const date = nextWeekday(2);
  const site = { hours: { open: "09:00", close: "12:00", days: [2] } };
  const service = { duration: 60 };
  assert.deepEqual(getAvailableSlots(site, [], date, service), ["09:00", "09:30", "10:00", "10:30", "11:00"]);
  const existingBooking = [{ date, time: "09:00", duration: 90, status: "confirmed" }];
  assert.deepEqual(getAvailableSlots(site, existingBooking, date, service), ["10:30", "11:00"]);
  assert.deepEqual(getAvailableSlots(site, [], nextWeekday(1), service), []);

  const today = new Date(2028, 3, 4, 9, 40);
  const todayDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const todaySite = { hours: { open: "09:00", close: "12:00", days: [today.getDay()] } };
  assert.deepEqual(getAvailableSlots(todaySite, [], todayDate, service, today), ["10:00", "10:30", "11:00"]);
});

test("booking API saves appointments, prevents double-booking, and releases cancelled times", async () => {
  const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "azania-spa-test-"));
  const previousEnvironment = {
    adminPassword: process.env.ADMIN_PASSWORD,
    resendKey: process.env.RESEND_API_KEY,
    fromEmail: process.env.FROM_EMAIL
  };
  process.env.ADMIN_PASSWORD = "azania-test-password-at-least-16";
  process.env.RESEND_API_KEY = "";
  process.env.FROM_EMAIL = "";
  const server = createApplication({ dataDirectory });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const siteResponse = await fetch(`${origin}/api/site`);
    assert.equal(siteResponse.status, 200);
    const { site } = await siteResponse.json();
    assert.equal(site.contact.location, "97 Mimosa, Runda, Nairobi");
    for (const [route, title] of [
      ["/", "Welcome to Azania | Wellness Spa, Runda"],
      ["/onboarding", "Welcome to Azania | Wellness Spa, Runda"],
      ["/signup", "Create an Account | Azania Wellness Spa"],
      ["/login", "Log In | Azania Wellness Spa"],
      ["/website", "Azania Wellness Spa | A quieter kind of luxury"],
      ["/our-story", "Our Story | Azania Wellness Spa"],
      ["/treatments", "Treatments | Azania Wellness Spa"],
      ["/the-space", "The Space | Azania Wellness Spa"],
      ["/offers", "Offers &amp; Packages | Azania Wellness Spa"],
      ["/find-us", "Find Us &amp; Contact | Azania Wellness Spa"],
      ["/booking?service=massage-therapy", "Book a Visit | Azania Wellness Spa"]
    ]) {
      const pageResponse = await fetch(`${origin}${route}`);
      assert.equal(pageResponse.status, 200, `${route} should load`);
      assert.match(await pageResponse.text(), new RegExp(`<title>${title}</title>`));
    }
    const homeResponse = await fetch(origin);
    assert.match(homeResponse.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    const onboardingScript = await fetch(`${origin}/onboarding.js`);
    assert.equal(onboardingScript.status, 200);
    const date = nextWeekday(site.hours.days[0]);
    const service = site.services[0];
    const availability = await fetch(`${origin}/api/availability?serviceId=${service.id}&date=${date}`);
    const { slots } = await availability.json();
    assert.ok(slots.length > 0);

    const login = await fetch(`${origin}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const unauthenticated = await fetch(`${origin}/api/admin/bookings`);
    assert.equal(unauthenticated.status, 401);
    const appointments = await fetch(`${origin}/api/admin/bookings`, { headers: { Cookie: cookie } });
    assert.equal(appointments.status, 200);

    const bookingRequest = {
      serviceId: service.id,
      date,
      time: slots[0],
      name: "Spa Guest",
      phone: "+254 700 000 000",
      email: "guest@example.com",
      note: ""
    };
    const bookingResponse = await fetch(`${origin}/api/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bookingRequest)
    });
    assert.equal(bookingResponse.status, 201);
    const { booking, notification } = await bookingResponse.json();
    assert.equal(notification, "not_configured");
    assert.match(booking.id, /^[0-9A-F-]{36}$/);

    const duplicateResponse = await fetch(`${origin}/api/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bookingRequest)
    });
    assert.equal(duplicateResponse.status, 409);

    const cancelResponse = await fetch(`${origin}/api/admin/bookings/${booking.id}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: "{}"
    });
    assert.equal(cancelResponse.status, 200);
    const releasedAvailability = await fetch(`${origin}/api/availability?serviceId=${service.id}&date=${date}`);
    assert.ok((await releasedAvailability.json()).slots.includes(slots[0]));

    const invalidSite = JSON.parse(JSON.stringify(site));
    invalidSite.services[0] = null;
    const invalidUpdate = await fetch(`${origin}/api/admin/site`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(invalidSite)
    });
    assert.equal(invalidUpdate.status, 400);

    site.pricesAreIndicative = false;
    site.about = "A refreshed welcome from the Azania team.";
    const updateResponse = await fetch(`${origin}/api/admin/site`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(site)
    });
    assert.equal(updateResponse.status, 200);
    const updated = await (await fetch(`${origin}/api/site`)).json();
    assert.equal(updated.site.about, "A refreshed welcome from the Azania team.");
    assert.equal(updated.site.pricesAreIndicative, false);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousEnvironment.adminPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousEnvironment.adminPassword;
    if (previousEnvironment.resendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousEnvironment.resendKey;
    if (previousEnvironment.fromEmail === undefined) delete process.env.FROM_EMAIL;
    else process.env.FROM_EMAIL = previousEnvironment.fromEmail;
    await fs.rm(dataDirectory, { recursive: true, force: true });
  }
});

test("admin sessions are signed and revoked on logout", async () => {
  const previousPassword = process.env.ADMIN_PASSWORD;
  const previousSessionSecret = process.env.ADMIN_SESSION_SECRET;
  process.env.ADMIN_PASSWORD = "azania-stateless-test-password";
  delete process.env.ADMIN_SESSION_SECRET;
  const server = createApplication();

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${origin}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const session = await fetch(`${origin}/api/admin/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await session.json(), { authenticated: true });

    const tamperedCookie = `${cookie.slice(0, -1)}${cookie.endsWith("a") ? "b" : "a"}`;
    const tamperedSession = await fetch(`${origin}/api/admin/session`, { headers: { Cookie: tamperedCookie } });
    assert.deepEqual(await tamperedSession.json(), { authenticated: false });

    const logout = await fetch(`${origin}/api/admin/logout`, {
      method: "POST",
      headers: { Cookie: cookie }
    });
    assert.equal(logout.status, 200);
    assert.equal(logout.headers.get("set-cookie").includes("Max-Age=0"), true);
    const revokedSession = await fetch(`${origin}/api/admin/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await revokedSession.json(), { authenticated: false });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousPassword;
    if (previousSessionSecret === undefined) delete process.env.ADMIN_SESSION_SECRET;
    else process.env.ADMIN_SESSION_SECRET = previousSessionSecret;
  }
});
