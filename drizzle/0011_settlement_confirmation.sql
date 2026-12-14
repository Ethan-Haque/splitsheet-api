CREATE TYPE "public"."settlement_status" AS ENUM('pending', 'confirmed', 'disputed');--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "status" "settlement_status" DEFAULT 'confirmed' NOT NULL;--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "recorded_by" uuid;--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN "confirmed_at" timestamp with time zone;