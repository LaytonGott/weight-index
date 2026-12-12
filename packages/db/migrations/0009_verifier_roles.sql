-- Dedicated cluster. Fail on an existing role rather than inheriting its grants.
CREATE ROLE weight_index_app NOLOGIN;
--> statement-breakpoint
CREATE ROLE weight_index_verifier NOLOGIN;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO weight_index_app, weight_index_verifier;
--> statement-breakpoint
REVOKE ALL ON public.verification_challenges, public.file_checksums FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON public.model_snapshots, public.model_files, public.file_checksums
  TO weight_index_app, weight_index_verifier;
--> statement-breakpoint
GRANT INSERT ON public.verification_challenges, public.file_checksums TO weight_index_verifier;
--> statement-breakpoint
GRANT SELECT ON public.models, public.verified_backup_counts TO weight_index_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (capacity_bytes) ON public.nodes TO weight_index_app;
--> statement-breakpoint
-- SELECT FOR UPDATE during expiration needs UPDATE on at least one column.
GRANT SELECT, INSERT, DELETE, UPDATE (registration) ON public.write_receipts TO weight_index_app;
