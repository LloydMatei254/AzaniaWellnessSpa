"use strict";

document.addEventListener("DOMContentLoaded", () => {
  const scenes = Array.from(document.querySelectorAll(".intro-scene"));
  const backdrops = Array.from(document.querySelectorAll(".intro-backdrop"));
  const steps = Array.from(document.querySelectorAll(".intro-progress-step"));
  const nextButton = document.querySelector("#intro-next");
  const progressLabel = document.querySelector("#intro-progress-label");
  let activeScene = 0;

  function showScene(index) {
    if (!scenes.length || index < 0 || index >= scenes.length) return;
    activeScene = index;
    scenes.forEach((scene, sceneIndex) => {
      scene.hidden = sceneIndex !== index;
      scene.classList.toggle("is-active", sceneIndex === index);
    });
    backdrops.forEach((backdrop, backdropIndex) => {
      backdrop.classList.toggle("is-current", backdropIndex === index);
    });
    steps.forEach((step, stepIndex) => {
      const current = stepIndex === index;
      step.classList.toggle("is-current", current);
      if (current) step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    });
    if (progressLabel) progressLabel.textContent = `0${index + 1} / 0${scenes.length}`;
    if (nextButton) nextButton.hidden = index === scenes.length - 1;
  }

  if (scenes.length) {
    showScene(0);
    if (nextButton) nextButton.addEventListener("click", () => showScene(activeScene + 1));
    steps.forEach((step) => {
      step.addEventListener("click", () => showScene(Number(step.dataset.sceneTarget)));
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight" && activeScene < scenes.length - 1) showScene(activeScene + 1);
      if (event.key === "ArrowLeft" && activeScene > 0) showScene(activeScene - 1);
    });
  }

  document.querySelectorAll("[data-account-form]").forEach((form) => {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const feedback = form.querySelector(".account-feedback");
      feedback.textContent = "This is a visual preview. No account was created and your details were not saved. Continue as a guest to explore the spa.";
      feedback.classList.add("is-preview-message");
    });
  });
});
