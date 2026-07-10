CREATE TYPE "public"."split_mode" AS ENUM('equal', 'shares', 'exact');--> statement-breakpoint
ALTER TABLE "expense_participants" ADD COLUMN "share_units" integer;--> statement-breakpoint
ALTER TABLE "expense_participants" ADD COLUMN "amount_cents" integer;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "split_mode" "split_mode" DEFAULT 'equal' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_participants" ADD CONSTRAINT "expense_participants_share_units_positive" CHECK ("expense_participants"."share_units" IS NULL OR "expense_participants"."share_units" > 0);--> statement-breakpoint
ALTER TABLE "expense_participants" ADD CONSTRAINT "expense_participants_amount_positive" CHECK ("expense_participants"."amount_cents" IS NULL OR "expense_participants"."amount_cents" > 0);