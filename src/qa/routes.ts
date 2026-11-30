/** Q&A の画面（DECISIONS 2026-11-30）：/questions・/questions/new・/questions/mine・/questions/:id・/questions/:id/edit。 */
export const isQaRoute = (pathname: string) =>
  /^\/questions(?:\/(?:new|mine|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\/edit)?))?$/.test(
    pathname,
  );
