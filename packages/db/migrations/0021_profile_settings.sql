CREATE TABLE "profile_settings" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid,
	"visible_since" timestamp with time zone,
	CONSTRAINT "profile_settings_profile_id_unique" UNIQUE("profile_id"),
	CONSTRAINT "profile_visibility" CHECK (("profile_settings"."profile_id" IS NULL) = ("profile_settings"."visible_since" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "profile_settings" ADD CONSTRAINT "profile_settings_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;