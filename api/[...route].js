"use strict";

const { createApplication } = require("../server");

const application = createApplication();

module.exports = (request, response) => {
  return new Promise((resolve) => {
    response.once("finish", resolve);
    response.once("close", resolve);
    application.emit("request", request, response);
  });
};
