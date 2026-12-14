-- Claim links used to stay live after their ghost was claimed or removed, and
-- then let anyone in as a new member with the claim's editor role. The app now
-- revokes them at that moment; this revokes the ones already left behind.

-- Ghost already claimed by an account.
UPDATE "trip_invites" SET "revoked_at" = now()
WHERE "revoked_at" IS NULL
  AND "claim_member_id" IN (SELECT "id" FROM "trip_members" WHERE "user_id" IS NOT NULL);
--> statement-breakpoint
-- Ghost removed: the FK nulled claim_member_id. Only claim links were ever
-- emailed, so an emailed link with no claim target is one of these. Unemailed
-- ones can't be told from plain links and stay listed for the owner to revoke.
UPDATE "trip_invites" SET "revoked_at" = now()
WHERE "revoked_at" IS NULL
  AND "claim_member_id" IS NULL
  AND "email" IS NOT NULL;
