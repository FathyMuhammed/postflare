-- YouTube uploads with publishAt stay private until then: published_at = the public time (the workflow does this from
-- now on through PublishResult.liveAt). Fixes earlier scheduled uploads, whose published_at was the upload time, so
-- analytics ranges no longer count them before they go public. Metric checkpoints restart an hour after that time.
UPDATE posts SET
  published_at = CASE json_type(settings, '$.publishAt')
    WHEN 'text' THEN CAST(strftime('%s', json_extract(settings, '$.publishAt')) AS INTEGER) * 1000
    ELSE CAST(json_extract(settings, '$.publishAt') AS INTEGER) END,
  metrics_next_at = 3600000 + CASE json_type(settings, '$.publishAt')
    WHEN 'text' THEN CAST(strftime('%s', json_extract(settings, '$.publishAt')) AS INTEGER) * 1000
    ELSE CAST(json_extract(settings, '$.publishAt') AS INTEGER) END,
  metrics_fails = 0
WHERE status = 'published'
  AND published_at IS NOT NULL
  AND account_id IN (SELECT id FROM accounts WHERE provider = 'youtube')
  AND json_type(settings, '$.publishAt') IN ('text', 'integer', 'real')
  AND (CASE json_type(settings, '$.publishAt')
    WHEN 'text' THEN CAST(strftime('%s', json_extract(settings, '$.publishAt')) AS INTEGER) * 1000
    ELSE CAST(json_extract(settings, '$.publishAt') AS INTEGER) END) > published_at + 60000;
