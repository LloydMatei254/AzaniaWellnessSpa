"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { createApplication } = require("../server");

function respond(response, status, value) {
  if (value === undefined) {
    response.writeHead(status);
    response.end();
    return;
  }
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  response.end(body);
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
}

function nextOpenDate(openDays) {
  const date = new Date();
  for (let offset = 1; offset <= 7; offset += 1) {
    const candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 12);
    if (openDays.includes(candidate.getDay())) {
      return `${candidate.getFullYear()}-${String(candidate.getMonth() + 1).padStart(2, "0")}-${String(candidate.getDate()).padStart(2, "0")}`;
    }
  }
  throw new Error("No opening day found for the test.");
}

test("Supabase persistence supports site seeding, booking, and cross-instance admin sessions", async () => {
  const previousEnvironment = {
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    adminPassword: process.env.ADMIN_PASSWORD,
    resendKey: process.env.RESEND_API_KEY,
    fromEmail: process.env.FROM_EMAIL,
    vercel: process.env.VERCEL
  };
  const state = { site: null, bookings: [], sessions: new Map(), rejectNextBooking: false };
  const database = http.createServer(async (request, response) => {
    try {
      assert.equal(request.headers.apikey, "test-service-role-key");
      assert.equal(request.headers.authorization, "Bearer test-service-role-key");
      const url = new URL(request.url, "http://localhost");
      const body = await readBody(request);

      if (url.pathname === "/rest/v1/site_content" && request.method === "GET") {
        return respond(response, 200, state.site ? [{ content: state.site }] : []);
      }
      if (url.pathname === "/rest/v1/site_content" && request.method === "POST") {
        state.site = body.content;
        return respond(response, 201, undefined);
      }
      if (url.pathname === "/rest/v1/bookings" && request.method === "GET") {
        return respond(response, 200, state.bookings);
      }
      if (url.pathname === "/rest/v1/bookings" && request.method === "PATCH") {
        const id = url.searchParams.get("id").slice(3);
        const booking = state.bookings.find((item) => item.id === id);
        if (booking) booking.status = body.status;
        return respond(response, 200, booking ? [booking] : []);
      }
      if (url.pathname === "/rest/v1/admin_sessions" && request.method === "POST") {
        state.sessions.set(body.session_id, body.expires_at);
        return respond(response, 201, undefined);
      }
      if (url.pathname === "/rest/v1/admin_sessions" && request.method === "GET") {
        const sessionId = url.searchParams.get("session_id").slice(3);
        const expiresAt = state.sessions.get(sessionId);
        return respond(response, 200, expiresAt && new Date(expiresAt) > new Date() ? [{ session_id: sessionId }] : []);
      }
      if (url.pathname === "/rest/v1/admin_sessions" && request.method === "DELETE") {
        const sessionId = url.searchParams.get("session_id");
        if (sessionId) state.sessions.delete(sessionId.slice(3));
        return respond(response, 204, undefined);
      }
      if (url.pathname === "/rest/v1/rpc/consume_azania_rate_limit") return respond(response, 200, true);
      if (url.pathname === "/rest/v1/rpc/reset_azania_rate_limit") return respond(response, 204, undefined);
      if (url.pathname === "/rest/v1/rpc/reserve_azania_booking") {
        if (state.rejectNextBooking) {
          state.rejectNextBooking = false;
          return respond(response, 409, { code: "23P01", message: "appointment_slot_taken" });
        }
        const booking = {
          id: body.p_id,
          service_id: body.p_service_id,
          service_name: body.p_service_name,
          duration: body.p_duration,
          appointment_date: body.p_appointment_date,
          appointment_time: `${body.p_appointment_time}:00`,
          name: body.p_name,
          phone: body.p_phone,
          email: body.p_email,
          note: body.p_note,
          status: "confirmed",
          created_at: body.p_created_at,
          location: body.p_location
        };
        state.bookings.push(booking);
        return respond(response, 204, undefined);
      }
      return respond(response, 404, { message: `Unhandled mock path: ${url.pathname}` });
    } catch (error) {
      return respond(response, 500, { message: error.message });
    }
  });
  const applications = [];

  async function startApplication() {
    const application = createApplication();
    applications.push(application);
    await new Promise((resolve, reject) => {
      application.once("error", reject);
      application.listen(0, "127.0.0.1", resolve);
    });
    return `http://127.0.0.1:${application.address().port}`;
  }

  try {
    await new Promise((resolve, reject) => {
      database.once("error", reject);
      database.listen(0, "127.0.0.1", resolve);
    });
    process.env.SUPABASE_URL = `http://127.0.0.1:${database.address().port}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.ADMIN_PASSWORD = "azania-supabase-test-password";
    process.env.RESEND_API_KEY = "";
    process.env.FROM_EMAIL = "";
    delete process.env.VERCEL;

    const firstOrigin = await startApplication();
    const siteResponse = await fetch(`${firstOrigin}/api/site`);
    assert.equal(siteResponse.status, 200);
    const { site } = await siteResponse.json();
    assert.equal(site.contact.location, "97 Mimosa, Runda, Nairobi");
    assert.equal(state.site.services.length, site.services.length);

    const date = nextOpenDate(site.hours.days);
    const availability = await fetch(`${firstOrigin}/api/availability?serviceId=${site.services[0].id}&date=${date}`);
    const { slots } = await availability.json();
    assert.ok(slots.length > 0);

    const bookingResponse = await fetch(`${firstOrigin}/api/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        serviceId: site.services[0].id,
        date,
        time: slots[0],
        name: "Supabase Test",
        phone: "+254 700 000 000",
        email: "supabase-test@example.com",
        note: ""
      })
    });
    assert.equal(bookingResponse.status, 201);
    assert.equal(state.bookings.length, 1);
    assert.equal(state.bookings[0].appointment_date, date);

    state.rejectNextBooking = true;
    const concurrentBooking = await fetch(`${firstOrigin}/api/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        serviceId: site.services[0].id,
        date,
        time: slots[1],
        name: "Concurrent Test",
        phone: "+254 700 000 001",
        email: "concurrent-test@example.com",
        note: ""
      })
    });
    assert.equal(concurrentBooking.status, 409);

    const login = await fetch(`${firstOrigin}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal(state.sessions.size, 1);

    const secondOrigin = await startApplication();
    const session = await fetch(`${secondOrigin}/api/admin/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await session.json(), { authenticated: true });

    const appointments = await fetch(`${secondOrigin}/api/admin/bookings`, { headers: { Cookie: cookie } });
    assert.equal((await appointments.json()).bookings.length, 1);

    const updatedSite = { ...site, about: "Updated from the management panel." };
    const updateResponse = await fetch(`${secondOrigin}/api/admin/site`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(updatedSite)
    });
    assert.equal(updateResponse.status, 200);
    assert.equal(state.site.about, "Updated from the management panel.");

    const cancelResponse = await fetch(`${secondOrigin}/api/admin/bookings/${state.bookings[0].id}/cancel`, {
      method: "POST",
      headers: { Cookie: cookie }
    });
    assert.equal(cancelResponse.status, 200);
    assert.equal(state.bookings[0].status, "cancelled");

    const logout = await fetch(`${secondOrigin}/api/admin/logout`, {
      method: "POST",
      headers: { Cookie: cookie }
    });
    assert.equal(logout.status, 200);
    assert.equal(state.sessions.size, 0);
  } finally {
    for (const application of applications) {
      application.closeAllConnections();
      await new Promise((resolve) => application.close(resolve));
    }
    database.closeAllConnections();
    await new Promise((resolve) => database.close(resolve));
    if (previousEnvironment.supabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousEnvironment.supabaseUrl;
    if (previousEnvironment.supabaseKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousEnvironment.supabaseKey;
    if (previousEnvironment.adminPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousEnvironment.adminPassword;
    if (previousEnvironment.resendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousEnvironment.resendKey;
    if (previousEnvironment.fromEmail === undefined) delete process.env.FROM_EMAIL;
    else process.env.FROM_EMAIL = previousEnvironment.fromEmail;
    if (previousEnvironment.vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousEnvironment.vercel;
  }
});
