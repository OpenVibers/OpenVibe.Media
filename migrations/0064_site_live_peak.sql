-- phase: expand
-- Keep the live peak at the site where the stream was delivered. The item/day
-- rollup keeps one site, so historical peaks cannot be assigned to every site.
ALTER TABLE content_view_site_days ADD COLUMN live_peak bigint;
