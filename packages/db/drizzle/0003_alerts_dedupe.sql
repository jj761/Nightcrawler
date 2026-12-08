DROP INDEX "alerts_fingerprint_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_fingerprint_starts_status_uq" ON "alerts" USING btree ("fingerprint","starts_at","status");