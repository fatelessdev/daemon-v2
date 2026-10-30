-- Paid, durable session-derived output. Unlike the cache, this file never resets.
-- Every _at value is epoch milliseconds. No FK: sessions are in another file.
CREATE TABLE session_annotations (
  session_id TEXT NOT NULL,
  annotator TEXT NOT NULL,
  subject TEXT NOT NULL,
  annotator_version TEXT NOT NULL,
  revision TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL,
  org_id TEXT,
  owner TEXT,
  payload BLOB,
  provenance BLOB NOT NULL,
  payload_bytes INTEGER NOT NULL,
  produced_at INTEGER NOT NULL,
  deleted_at INTEGER,
  orphaned_at INTEGER,
  cloud_settled_at INTEGER,
  PRIMARY KEY (session_id, annotator, subject)
);
-- Survives row deletion so a delayed acknowledgement cannot settle a recreated key.
CREATE TABLE session_annotation_write_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL
);
INSERT INTO session_annotation_write_clock (id, generation) VALUES (1, 0);
CREATE INDEX session_annotations_unsettled
  ON session_annotations (org_id, owner, produced_at)
  WHERE cloud_settled_at IS NULL;
CREATE INDEX session_annotations_owner_session
  ON session_annotations (org_id, owner, session_id);
CREATE INDEX session_annotations_annotator
  ON session_annotations (org_id, owner, annotator, produced_at);
CREATE INDEX session_annotations_orphaned
  ON session_annotations (orphaned_at)
  WHERE orphaned_at IS NOT NULL;
