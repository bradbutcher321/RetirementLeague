/**
 * The fantasy week whose games are all over, for the cron jobs that act once
 * a week is final (the weekly Sacko in parlayData.js).
 */
const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });

/** The week whose games are all over, and its data: { year, week, data } or null. */
export async function finishedWeek(env, dashboard, loadWeek) {
  if (!dashboard || !dashboard.week || !dashboard.teams) return null;
  const year = Number(env.ESPN_YEAR);
  const done = (t) => !(t.remaining || 0) && !(t.inPlay || 0);
  const scored = dashboard.teams.some((t) => (t.current || 0) > 0);
  if (dashboard.medianStatusKnown && scored && dashboard.teams.every(done)) return { year, week: dashboard.week, data: dashboard };
  // After ESPN turns the week over (Tuesday), the week before, until Wednesday night.
  const day = ET.format(new Date());
  if (dashboard.week > 1 && (day === "Tue" || day === "Wed") && loadWeek) {
    const data = await loadWeek(dashboard.week - 1).catch(() => null);
    if (data && data.matchups && data.matchups.length) return { year, week: dashboard.week - 1, data };
  }
  return null;
}
