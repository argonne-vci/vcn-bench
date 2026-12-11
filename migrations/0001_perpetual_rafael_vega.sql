CREATE TABLE "scenarios" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"yaml_content" text NOT NULL,
	"tags" text[],
	"is_template" boolean DEFAULT false NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "load_type" text DEFAULT 'EVSE/EV';--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "protocol" text DEFAULT 'OCPP 1.6J';--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "ev_model_config" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "metrics_json" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "scenario_id" uuid;--> statement-breakpoint
ALTER TABLE "scenarios" ADD CONSTRAINT "scenarios_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scenarios" ADD CONSTRAINT "scenarios_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_scenario_id_scenarios_id_fk" FOREIGN KEY ("scenario_id") REFERENCES "public"."scenarios"("id") ON DELETE no action ON UPDATE no action;