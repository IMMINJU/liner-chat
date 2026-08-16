CREATE TABLE "api_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"route" text NOT NULL,
	"ip_hash" text NOT NULL,
	"seed_key" text,
	"outcome" text,
	"curation_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "api_requests_created_idx" ON "api_requests" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "api_requests_ip_created_idx" ON "api_requests" USING btree ("ip_hash","created_at");