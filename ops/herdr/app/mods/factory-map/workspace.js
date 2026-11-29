export const PROJECTS = Object.freeze({
  darkfactory: 'Darkfactory',
  optimization: 'Optimization',
  autoresearcher: 'Autoresearcher',
  'music-restoration': 'Music Restoration',
  'bsu-cabinet-skill': 'BSU Cabinet',
  'moml-course': 'MOML Course',
});

export const validTask = id => /^(?:[1-9]\d{0,14}|ci-[a-f0-9]{56}-[12])$/.test(String(id ?? ''));

export const lodForZoom = (zoom, portfolio = false) =>
  portfolio || (Number.isFinite(zoom) && zoom < 0.65)
    ? 'level0_portfolio'
    : Number.isFinite(zoom) && zoom >= 1.15
      ? 'level2_artifacts'
      : 'level1_pipeline';

export function buildBreadcrumbs(project, taskId) {
  const crumbs = [{ id: 'portfolio', label: 'Portfolio' }];
  if (Object.hasOwn(PROJECTS, project)) {
    crumbs.push({ id: 'project', label: PROJECTS[project] });
    if (validTask(taskId)) crumbs.push({ id: 'task', label: `#${taskId}` });
  }
  return crumbs;
}
