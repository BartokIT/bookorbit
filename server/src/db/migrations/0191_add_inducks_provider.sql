CREATE TABLE "inducks_character_names" (
	"character_code" varchar(80) NOT NULL,
	"language_code" varchar(16) NOT NULL,
	"character_name" text NOT NULL,
	CONSTRAINT "inducks_character_names_character_code_language_code_pk" PRIMARY KEY("character_code","language_code")
);
--> statement-breakpoint
CREATE TABLE "inducks_issues" (
	"issue_code" varchar(50) PRIMARY KEY NOT NULL,
	"publication_code" varchar(32) NOT NULL,
	"issue_number" varchar(32) NOT NULL,
	"issue_number_norm" varchar(32) NOT NULL,
	"title" text,
	"pages" integer,
	"published_date" varchar(16),
	"publishers" text[] DEFAULT '{}'::text[] NOT NULL,
	"cover_url" text,
	"stories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"writers" text[] DEFAULT '{}'::text[] NOT NULL,
	"pencillers" text[] DEFAULT '{}'::text[] NOT NULL,
	"inkers" text[] DEFAULT '{}'::text[] NOT NULL,
	"colorists" text[] DEFAULT '{}'::text[] NOT NULL,
	"letterers" text[] DEFAULT '{}'::text[] NOT NULL,
	"cover_artists" text[] DEFAULT '{}'::text[] NOT NULL,
	"character_codes" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inducks_publications" (
	"publication_code" varchar(32) PRIMARY KEY NOT NULL,
	"country_code" varchar(8),
	"language_code" varchar(16),
	"title" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"search_text" text NOT NULL,
	"issue_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inducks_sync_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"status" varchar(16) DEFAULT 'idle' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"source_etag" varchar(255),
	"source_last_modified" varchar(128),
	"publication_count" integer DEFAULT 0 NOT NULL,
	"issue_count" integer DEFAULT 0 NOT NULL,
	"character_count" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "inducks_id" varchar(50);--> statement-breakpoint
CREATE INDEX "inducks_issues_pub_num_idx" ON "inducks_issues" USING btree ("publication_code","issue_number_norm");--> statement-breakpoint
CREATE INDEX "inducks_issues_pub_idx" ON "inducks_issues" USING btree ("publication_code");--> statement-breakpoint
CREATE INDEX "inducks_publications_country_idx" ON "inducks_publications" USING btree ("country_code");--> statement-breakpoint
CREATE INDEX "inducks_publications_search_trgm_idx" ON "inducks_publications" USING gin ("search_text" gin_trgm_ops);