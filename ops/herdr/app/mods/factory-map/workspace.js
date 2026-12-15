// Backward-compatible exports for the Factory Map mod and ops helpers.
// All pure df3 helpers live in ./df3-model.js.

import { PROJECTS, validTask } from "./df3-model.js";

export * from "./df3-model.js";

export const lodForZoom = (zoom, portfolio = false) =>
  portfolio || (Number.isFinite(zoom) && zoom < 0.65)
    ? "level0_portfolio"
    : Number.isFinite(zoom) && zoom >= 1.15
      ? "level2_artifacts"
      : "level1_pipeline";

export function buildBreadcrumbs(project, taskId) {
  const crumbs = [{ id: "portfolio", label: "Portfolio" }];
  if (Object.hasOwn(PROJECTS, project)) {
    const entry = PROJECTS[project];
    crumbs.push({ id: "project", label: typeof entry === "string" ? entry : entry.name });
    if (validTask(taskId) || /^(?:[1-9]\d{0,14}|ci-[a-f0-9]{56}-[12])$/.test(String(taskId ?? ""))) {
      crumbs.push({ id: "task", label: `#${taskId}` });
    }
  }
  return crumbs;
}
