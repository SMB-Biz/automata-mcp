-- Metadata only. A claimed send is never issued again after an ambiguous failure.
CREATE TABLE action_receipts (
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, request_id)
);
