"use strict";

const { createApplication } = require("../server");

const application = createApplication();

module.exports = (request, response) => {
  const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const route = requestUrl.searchParams.get("route");
  if (route) {
    const query = new URLSearchParams(requestUrl.searchParams);
    query.delete("route");
    const queryString = query.toString();
    request.url = `/api/${route}${queryString ? `?${queryString}` : ""}`;
  }

  return new Promise((resolve) => {
    response.once("finish", resolve);
    response.once("close", resolve);
    application.emit("request", request, response);
  });
};
