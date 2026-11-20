CREATE TABLE "translations" (
	"store_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"field" text NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "translations_store_id_locale_resource_type_resource_id_field_pk" PRIMARY KEY("store_id","locale","resource_type","resource_id","field")
);
--> statement-breakpoint
ALTER TABLE "translations" ADD CONSTRAINT "translations_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;