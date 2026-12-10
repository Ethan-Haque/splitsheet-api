-- Hand-written: drizzle-kit recreates the enum but casts 'member' rows straight
-- into a type that no longer has that value. Existing members become editors,
-- which keeps every current member's edit rights.
ALTER TABLE "trip_members" ALTER COLUMN "role" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "trip_members" ALTER COLUMN "role" SET DATA TYPE text;--> statement-breakpoint
UPDATE "trip_members" SET "role" = 'editor' WHERE "role" = 'member';--> statement-breakpoint
DROP TYPE "public"."member_role";--> statement-breakpoint
CREATE TYPE "public"."member_role" AS ENUM('viewer', 'editor', 'owner');--> statement-breakpoint
ALTER TABLE "trip_members" ALTER COLUMN "role" SET DATA TYPE "public"."member_role" USING "role"::"public"."member_role";--> statement-breakpoint
ALTER TABLE "trip_members" ALTER COLUMN "role" SET DEFAULT 'editor';--> statement-breakpoint
ALTER TABLE "trip_invites" ADD COLUMN "role" "public"."member_role" DEFAULT 'editor' NOT NULL;--> statement-breakpoint
ALTER TABLE "trip_invites" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "changes" jsonb;--> statement-breakpoint
-- bigserial by hand so existing entries number in created_at order rather
-- than physical row order.
ALTER TABLE "activity_log" ADD COLUMN "seq" bigint;--> statement-breakpoint
UPDATE "activity_log" AS a SET "seq" = o.n FROM (
  SELECT "id", row_number() OVER (ORDER BY "created_at", "id") AS n FROM "activity_log"
) AS o WHERE a."id" = o."id";--> statement-breakpoint
CREATE SEQUENCE "activity_log_seq_seq" OWNED BY "activity_log"."seq";--> statement-breakpoint
SELECT setval('"activity_log_seq_seq"', COALESCE((SELECT max("seq") FROM "activity_log"), 0) + 1, false);--> statement-breakpoint
ALTER TABLE "activity_log" ALTER COLUMN "seq" SET DEFAULT nextval('"activity_log_seq_seq"');--> statement-breakpoint
ALTER TABLE "activity_log" ALTER COLUMN "seq" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "activity_log_trip_seq_idx" ON "activity_log" USING btree ("trip_id","seq");
