CREATE TYPE "public"."backup_status" AS ENUM('running', 'completed', 'failed');--> statement-breakpoint
CREATE TABLE "backups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"store_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"status" "backup_status" DEFAULT 'running' NOT NULL,
	"storage_provider" text NOT NULL,
	"prefix" text NOT NULL,
	"db_bytes" bigint,
	"media_count" integer,
	"media_copied" integer,
	"fingerprint" text,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backups_store_idx" ON "backups" USING btree ("store_id","created_at" DESC NULLS LAST);