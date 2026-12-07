-- Contract v1.5.0 (2026-12-07): user profile avatar metadata (NOT E2EE; stored in gateway volume).
ALTER TABLE "User" ADD COLUMN "avatarObjectKey" VARCHAR(128);
ALTER TABLE "User" ADD COLUMN "avatarMime" VARCHAR(32);
