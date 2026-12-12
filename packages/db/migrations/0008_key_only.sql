-- Preserve history without letting a recycled handle inherit authority.
UPDATE nodes SET status = 'retired' WHERE auth_method = 'github';
--> statement-breakpoint
CREATE TRIGGER require_signing_key BEFORE INSERT OR UPDATE ON nodes
FOR EACH ROW WHEN (NEW.auth_method <> 'ed25519')
EXECUTE FUNCTION reject_history_change();
