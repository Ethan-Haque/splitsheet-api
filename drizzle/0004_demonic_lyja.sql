CREATE TABLE "activity_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_name" text NOT NULL,
	"actor_color" smallint,
	"type" text NOT NULL,
	"ref_id" uuid,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_log_trip_created_idx" ON "activity_log" USING btree ("trip_id","created_at");--> statement-breakpoint
-- Backfill: existing rows become 'added' entries so the feed isn't empty on
-- day one. Actor approximated as the payer/from-member. Idempotent: the
-- migration runner applies each file once.
INSERT INTO "activity_log" ("trip_id", "actor_user_id", "actor_name", "actor_color", "type", "ref_id", "payload", "created_at")
SELECT e."trip_id", m."user_id", m."name", m."color", 'expense.added', e."id",
       jsonb_build_object('description', e."description", 'amountCents', e."amount_cents"),
       e."created_at"
FROM "expenses" e JOIN "trip_members" m ON m."id" = e."paid_by";--> statement-breakpoint
INSERT INTO "activity_log" ("trip_id", "actor_user_id", "actor_name", "actor_color", "type", "ref_id", "payload", "created_at")
SELECT c."trip_id", f."user_id", f."name", f."color", 'charge.added', c."id",
       jsonb_build_object('description', c."description", 'amountCents', c."amount_cents",
                          'fromName', f."name", 'targetName', t."name"),
       c."created_at"
FROM "charges" c
JOIN "trip_members" f ON f."id" = c."from_member"
JOIN "trip_members" t ON t."id" = c."to_member";--> statement-breakpoint
INSERT INTO "activity_log" ("trip_id", "actor_user_id", "actor_name", "actor_color", "type", "ref_id", "payload", "created_at")
SELECT s."trip_id", f."user_id", f."name", f."color", 'settlement.added', s."id",
       jsonb_build_object('amountCents', s."amount_cents",
                          'fromName', f."name", 'targetName', t."name")
         || CASE WHEN s."note" <> '' THEN jsonb_build_object('description', s."note") ELSE '{}'::jsonb END,
       s."created_at"
FROM "settlements" s
JOIN "trip_members" f ON f."id" = s."from_member"
JOIN "trip_members" t ON t."id" = s."to_member";
