CREATE TABLE IF NOT EXISTS claims (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  fact_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  memory_class TEXT NOT NULL DEFAULT 'retrieval',
  strength TEXT NOT NULL DEFAULT 'soft',
  title TEXT NOT NULL,
  gist TEXT,
  applies_when TEXT,
  must TEXT,
  must_not TEXT,
  instead TEXT,
  because TEXT,
  symptom TEXT,
  failure_match TEXT,
  verify TEXT,
  situation TEXT,
  action TEXT,
  result TEXT,
  lesson TEXT,
  scope_json TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  status TEXT NOT NULL DEFAULT 'active',
  review_status TEXT NOT NULL DEFAULT 'unreviewed',
  authority TEXT NOT NULL DEFAULT 'user',
  confidence REAL,
  evidence_count INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  memory_limit_tokens INTEGER,
  importance REAL,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  owner_json TEXT,
  categories_json TEXT,
  tags_json TEXT,
  relations_json TEXT,
  source_json TEXT,
  observed_at TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  invalidated_at TEXT,
  verified_at TEXT,
  supersedes_json TEXT,
  superseded_by TEXT,
  forgotten_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS claims_one_active
  ON claims(fact_key, scope_key)
  WHERE status = 'active' AND forgotten_at IS NULL;

CREATE INDEX IF NOT EXISTS claims_fact_scope
  ON claims(fact_key, scope_key);

CREATE INDEX IF NOT EXISTS claims_scope_status
  ON claims(status, forgotten_at, scope_key);

CREATE INDEX IF NOT EXISTS claims_observed
  ON claims(observed_at);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL,
  claim_version INTEGER NOT NULL,
  event_id TEXT,
  type TEXT,
  source_json TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  excerpt TEXT,
  hash TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (claim_id, claim_version) REFERENCES claims(id, version) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS evidence_claim
  ON evidence(claim_id, claim_version);

CREATE TABLE IF NOT EXISTS observe_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  session_id TEXT,
  turn INTEGER,
  seq INTEGER,
  observed_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  processed_at TEXT,
  result_json TEXT
);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL,
  session_id TEXT,
  turn INTEGER,
  step INTEGER,
  outcome TEXT NOT NULL,
  note TEXT,
  at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS feedback_claim
  ON feedback(claim_id, at);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT,
  action TEXT NOT NULL,
  claim_id TEXT,
  claim_version INTEGER,
  at TEXT NOT NULL,
  note TEXT,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS audit_claim
  ON audit_log(claim_id, at);

CREATE TABLE IF NOT EXISTS forgotten_claims (
  id INTEGER PRIMARY KEY,
  claim_id TEXT,
  fact_key TEXT,
  scope_key TEXT,
  mode TEXT NOT NULL,
  forgotten_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS forgotten_fact
  ON forgotten_claims(fact_key, scope_key);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retrieval_log (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  session_id TEXT,
  turn INTEGER,
  step INTEGER,
  claim_ids_json TEXT NOT NULL,
  returned_count INTEGER NOT NULL,
  core_count INTEGER NOT NULL,
  hard_count INTEGER NOT NULL,
  soft_count INTEGER NOT NULL,
  guard_count INTEGER NOT NULL,
  query_tokens INTEGER,
  elapsed_ms INTEGER,
  truncated INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS retrieval_log_at ON retrieval_log(at);
CREATE INDEX IF NOT EXISTS retrieval_log_session ON retrieval_log(session_id, at);

CREATE TABLE IF NOT EXISTS claim_vectors (
  claim_id TEXT NOT NULL,
  claim_version INTEGER NOT NULL,
  model TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (claim_id, claim_version, model),
  FOREIGN KEY (claim_id, claim_version) REFERENCES claims(id, version) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS claim_vectors_model
  ON claim_vectors(model);

CREATE VIRTUAL TABLE IF NOT EXISTS claim_fts USING fts5(
  title,
  gist,
  applies_when,
  must,
  must_not,
  symptom,
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS claims_fts_insert AFTER INSERT ON claims BEGIN
  INSERT INTO claim_fts(rowid, title, gist, applies_when, must, must_not, symptom)
  VALUES (
    new.rowid,
    new.title,
    new.gist,
    new.applies_when,
    new.must,
    new.must_not,
    new.symptom
  );
END;

CREATE TRIGGER IF NOT EXISTS claims_fts_delete AFTER DELETE ON claims BEGIN
  DELETE FROM claim_fts WHERE rowid = old.rowid;
END;
