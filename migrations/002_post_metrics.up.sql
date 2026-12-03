-- Métricas dos posts publicados: três retratos por post (1, 7 e 30 dias depois de publicado), sem coleta contínua.
-- status: pending (esperando a hora ou uma nova tentativa), ok (números lidos), unavailable (post apagado na rede),
-- needs_scope (canal sem a permissão de métricas) ou missed (não deu para ler até 2 dias depois da hora).
CREATE TABLE post_metrics (
  post_id             UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  "window"            TEXT NOT NULL CHECK ("window" IN ('1d', '7d', '30d')),
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ok', 'unavailable', 'needs_scope', 'missed')),
  due_at              TIMESTAMPTZ NOT NULL,            -- publicado + janela
  next_attempt_at     TIMESTAMPTZ NOT NULL,
  attempts            INT NOT NULL DEFAULT 0,
  last_error          TEXT,
  views               INT,
  reach               INT,
  likes               INT,
  comments            INT,
  saved               INT,
  shares              INT,
  total_interactions  INT,
  collected_at        TIMESTAMPTZ,
  PRIMARY KEY (post_id, "window")
);
CREATE INDEX post_metrics_due_idx ON post_metrics (next_attempt_at) WHERE status = 'pending';

-- Posts do Instagram já publicados (menos story) ganham os retratos que ainda cabem no prazo (janela + 2 dias).
INSERT INTO post_metrics (post_id, tenant_id, "window", due_at, next_attempt_at)
SELECT p.id, p.tenant_id, w.win, p.published_at + w.span, p.published_at + w.span
  FROM posts p
  JOIN channels c ON c.id = p.channel_id
 CROSS JOIN (VALUES ('1d', interval '1 day'), ('7d', interval '7 days'), ('30d', interval '30 days')) AS w(win, span)
 WHERE p.status = 'published' AND p.remote_id IS NOT NULL AND p.published_at IS NOT NULL
   AND c.network = 'instagram' AND coalesce(p.settings->>'post_type', '') <> 'story'
   AND p.published_at + w.span + interval '2 days' > now();
