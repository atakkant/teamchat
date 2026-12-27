-- While one request posts the message an incident is due, others wait for it instead of posting the
-- same one. If it fails it gives the claim up at once; if it dies, the claim runs out.
ALTER TABLE incidents ADD COLUMN claimed_until INTEGER;
