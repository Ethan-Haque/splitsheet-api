ALTER TABLE "trips" ADD COLUMN "budget_cents" integer;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "category_budgets" jsonb;--> statement-breakpoint
ALTER TABLE "trips" ADD CONSTRAINT "trips_budget_cents_positive" CHECK ("trips"."budget_cents" IS NULL OR "trips"."budget_cents" > 0);