CREATE TABLE IF NOT EXISTS "knowledge_corpora" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "digest" text NOT NULL UNIQUE,
  "revision" text NOT NULL,
  "state" text NOT NULL CHECK ("state" IN ('staged', 'active', 'retired')),
  "articles" integer NOT NULL,
  "transcripts" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "activated_at" timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS "knowledge_corpora_one_active_idx" ON "knowledge_corpora" ("state") WHERE state = 'active';

CREATE TABLE IF NOT EXISTS "knowledge_documents" (
  "corpus_id" uuid NOT NULL REFERENCES "knowledge_corpora" ("id") ON DELETE CASCADE,
  "source_id" text NOT NULL,
  "kind" text NOT NULL CHECK ("kind" IN ('article', 'transcript')),
  "path" text NOT NULL,
  "title" text NOT NULL,
  "url" text NOT NULL,
  "channel" text,
  "tags" jsonb NOT NULL DEFAULT '[]',
  "references" jsonb NOT NULL DEFAULT '[]',
  "body" text NOT NULL,
  "sha256" text NOT NULL,
  CONSTRAINT "knowledge_documents_corpus_source_idx" UNIQUE ("corpus_id", "source_id"),
  CONSTRAINT "knowledge_documents_channel_check" CHECK (("kind" = 'transcript') = ("channel" IS NOT NULL))
);
