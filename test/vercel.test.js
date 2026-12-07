"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

test("Vercel handler accepts its parsed JSON request bodies", async () => {
  const vercelConfig = require("../vercel.json");
  assert.deepEqual(
    vercelConfig.rewrites.find((rewrite) => rewrite.source === "/api/:route*"),
    { source: "/api/:route*", destination: "/api/index?route=:route*" }
  );
  assert.deepEqual(
    vercelConfig.rewrites.find((rewrite) => rewrite.source === "/management"),
    { source: "/management", destination: "/management.html" }
  );
  const previousEnvironment = {
    adminPassword: process.env.ADMIN_PASSWORD,
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    vercel: process.env.VERCEL
  };
  process.env.ADMIN_PASSWORD = "azania-vercel-handler-test-password";
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.VERCEL;
  const handler = require("../api");
  const server = http.createServer(async (request, response) => {
    if (request.headers["content-type"] === "application/json") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      request.body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    handler(request, response);
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${origin}/api/index?route=admin%2Flogin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const session = await fetch(`${origin}/api/index?route=admin%2Fsession`, { headers: { Cookie: cookie } });
    assert.deepEqual(await session.json(), { authenticated: true });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousEnvironment.adminPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousEnvironment.adminPassword;
    if (previousEnvironment.supabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousEnvironment.supabaseUrl;
    if (previousEnvironment.supabaseKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousEnvironment.supabaseKey;
    if (previousEnvironment.vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousEnvironment.vercel;
  }
});
