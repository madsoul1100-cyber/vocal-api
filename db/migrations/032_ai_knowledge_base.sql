-- Knowledge base for the AI flow (RAG). Plain Postgres: embeddings are stored as double precision[] and compared in Node.
-- Tech debt: move to pgvector (extension + vector column + ivfflat/hnsw index) once the base outgrows ~5,000 chunks.
CREATE TABLE IF NOT EXISTS kb_documents (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug            text NOT NULL,
  title           text NOT NULL,
  topic           text NOT NULL DEFAULT 'general',
  language        text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'te')),
  -- draft = written by the build team, not yet reviewed by a person who owns the facts
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed')),
  content_hash    text NOT NULL,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  document_id     uuid NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  idx             int  NOT NULL,
  content         text NOT NULL,
  embedding       double precision[],
  embedding_model text,
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  UNIQUE (document_id, idx)
);
CREATE INDEX IF NOT EXISTS kb_chunks_org_idx ON kb_chunks(organization_id);
CREATE INDEX IF NOT EXISTS kb_chunks_tsv_idx ON kb_chunks USING gin(tsv);
