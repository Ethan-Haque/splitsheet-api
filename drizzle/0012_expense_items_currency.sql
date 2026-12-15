ALTER TABLE "expenses" ADD COLUMN "items" jsonb;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "original_amount_cents" integer;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "original_currency" char(3);--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "fx_rate" numeric(18, 8);--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_original_all_or_none" CHECK (("expenses"."original_amount_cents" IS NULL AND "expenses"."original_currency" IS NULL AND "expenses"."fx_rate" IS NULL) OR ("expenses"."original_amount_cents" > 0 AND "expenses"."original_currency" IS NOT NULL AND "expenses"."fx_rate" > 0));